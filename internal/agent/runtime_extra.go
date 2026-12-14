package agent

// Дополнительные процессы прокси на машине: WEB, входы через релей и вторые mtg живут
// отдельными юнитами mtproxy-*. Пока агент читал только основной telemt и mtg, такие
// подключения не видели ни панель, ни бот (14.12.2026: из 20 человек показывалось 7).
// Список берётся у systemd, а не из настроек: новый процесс начинает считаться сам.

import (
	"context"
	"fmt"
	"net"
	"path"
	"strings"
	"sync"
	"time"

	"github.com/AndreyOsipuk/telemux/internal/store"
)

const (
	extraUnitsPattern = "mtproxy-*.service"
	// extraTimeout - сколько ждать один процесс: API локальный, отвечает за миллисекунды.
	extraTimeout = 4 * time.Second
	// extraDiscovery - имя источника, когда сам список процессов получить не удалось.
	extraDiscovery = "mtproxy-*"
)

// extraProc - работающий юнит mtproxy-* с telemt или mtg внутри.
type extraProc struct {
	name   string // юнит без .service
	config string
	telemt bool // иначе mtg
}

type extraResult struct {
	source  store.RuntimeSource
	users   []store.RuntimeUser
	traffic *store.RuntimeTraffic
}

// parseExtraUnits разбирает `systemctl show` нескольких юнитов (блоки через пустую строку).
// Остановленные и упавшие юниты пропускаются: людей на них нет.
func parseExtraUnits(out string) []extraProc {
	var procs []extraProc
	for _, block := range strings.Split(out, "\n\n") {
		var p extraProc
		state, ok := "", false
		for _, line := range strings.Split(block, "\n") {
			k, v, _ := strings.Cut(strings.TrimSpace(line), "=")
			switch k {
			case "Id":
				p.name = strings.TrimSuffix(v, ".service")
			case "ActiveState":
				state = v
			case "ExecStart":
				_, argv, found := strings.Cut(v, "argv[]=")
				if !found {
					continue
				}
				argv, _, _ = strings.Cut(argv, " ; ")
				args := strings.Fields(argv)
				if len(args) < 2 {
					continue
				}
				bin := path.Base(args[0])
				p.telemt = bin == "telemt"
				p.config = args[len(args)-1]
				ok = (p.telemt || bin == "mtg" || strings.HasPrefix(bin, "mtg-multi")) && strings.HasSuffix(p.config, ".toml")
			}
		}
		if ok && p.name != "" && (state == "active" || state == "activating" || state == "reloading") {
			procs = append(procs, p)
		}
	}
	return procs
}

// tomlString - строковое значение key в разделе section (пустой - верхний уровень).
func tomlString(cfg, section, key string) string {
	current := ""
	for _, line := range strings.Split(cfg, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "[") {
			name, _, _ := strings.Cut(line, "#")
			name = strings.TrimSpace(name)
			current = strings.TrimSpace(strings.Trim(name, "[]"))
			if strings.HasPrefix(name, "[[") {
				current = "[[" + current + "]]" // массив таблиц - не тот раздел, что ищем
			}
			continue
		}
		k, v, found := strings.Cut(line, "=")
		if !found || current != section || strings.TrimSpace(k) != key {
			continue
		}
		v = strings.TrimSpace(v)
		if len(v) < 2 || (v[0] != '"' && v[0] != '\'') {
			return ""
		}
		val, _, closed := strings.Cut(v[1:], v[:1])
		if !closed {
			return ""
		}
		return val
	}
	return ""
}

// hasSection - есть ли в конфиге раздел [name].
func hasSection(cfg, name string) bool {
	for _, line := range strings.Split(cfg, "\n") {
		line, _, _ = strings.Cut(line, "#")
		if strings.TrimSpace(line) == "["+name+"]" {
			return true
		}
	}
	return false
}

// localURL - http-адрес слушателя этой машины; не loopback и не «все адреса» - пусто.
func localURL(listen string) string {
	host, port, err := net.SplitHostPort(listen)
	if err != nil || port == "" {
		return ""
	}
	switch ip := net.ParseIP(host); {
	case ip == nil:
		return ""
	case ip.IsUnspecified():
		host = "127.0.0.1"
	case !ip.IsLoopback():
		return ""
	}
	return "http://" + net.JoinHostPort(host, port)
}

// collectExtra дочитывает процессы mtproxy-* и складывает их с основными.
func (c *RuntimeCollector) collectExtra(ctx context.Context, rep *store.RuntimeReport) {
	if rep.Telemt == nil && rep.Mtg == nil {
		return
	}
	if t := rep.Telemt; t != nil {
		t.Sources = []store.RuntimeSource{sourceOf(c.TelemtUnit, t.APIOK, t.Error, t.ConnectionsTotal, t.Users)}
	}
	if m := rep.Mtg; m != nil {
		m.Sources = []store.RuntimeSource{sourceOf("mtg-multi", m.APIOK, m.Error, m.ConnectionsTotal, m.Users)}
	}
	add := func(telemt bool, r extraResult) {
		// Продукта процесса на машине агент не ведёт - кладём к тому, который есть:
		// потерять людей хуже, чем показать их в соседней колонке.
		if t := rep.Telemt; t != nil && (telemt || rep.Mtg == nil) {
			t.Sources = append(t.Sources, r.source)
			t.ConnectionsTotal += r.source.Connections
			t.Users = mergeUsers(t.Users, r.users)
		} else {
			m := rep.Mtg
			m.Sources = append(m.Sources, r.source)
			m.ConnectionsTotal += r.source.Connections
			m.Users = mergeUsers(m.Users, r.users)
		}
		if r.traffic != nil {
			rep.ExtraTraffic = append(rep.ExtraTraffic, *r.traffic)
		}
	}
	if s := rep.MtgSecondary; s != nil {
		// Уже прочитан и ведёт свой трафик (mtg_secondary) - здесь только люди.
		add(false, extraResult{source: sourceOf("mtg_secondary", s.APIOK, s.Error, s.ConnectionsTotal, s.Users), users: s.Users})
	}
	uctx, cancel := context.WithTimeout(ctx, extraTimeout)
	defer cancel()
	out, err := c.Runner.Run(uctx, "systemctl", "show", "--property=Id,ActiveState,ExecStart", "--", extraUnitsPattern)
	if err != nil {
		c.Log.Warn("агент: список процессов mtproxy-* не получен, подключения неполные", "err", err)
		add(rep.Telemt != nil, extraResult{source: sourceOf(extraDiscovery, false, err.Error(), 0, nil)})
		return
	}
	procs := parseExtraUnits(string(out))
	results := make([]*extraResult, len(procs))
	var wg sync.WaitGroup
	for i, p := range procs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i] = c.readExtra(ctx, p)
		}()
	}
	wg.Wait()
	for i, r := range results {
		if r == nil {
			continue
		}
		if !r.source.APIOK {
			c.Log.Warn("агент: процесс прокси не ответил, подключения неполные", "unit", r.source.Name, "err", r.source.Error)
		}
		add(procs[i].telemt, *r)
	}
}

// readExtra читает один процесс; nil - он уже прочитан как mtg_secondary.
func (c *RuntimeCollector) readExtra(ctx context.Context, p extraProc) *extraResult {
	ctx, cancel := context.WithTimeout(ctx, extraTimeout)
	defer cancel()
	fail := func(err error) *extraResult {
		return &extraResult{source: sourceOf(p.name, false, err.Error(), 0, nil)}
	}
	raw, err := c.ReadFile(p.config)
	if err != nil {
		return fail(fmt.Errorf("конфиг: %w", err))
	}
	cfg := string(raw)
	web := hasSection(cfg, "web")
	fail = func(err error) *extraResult {
		r := &extraResult{source: sourceOf(p.name, false, err.Error(), 0, nil)}
		r.source.Web = web
		return r
	}
	done := func(total int64, users []store.RuntimeUser, generation string) *extraResult {
		r := &extraResult{source: sourceOf(p.name, true, "", total, users), users: users,
			traffic: trafficOf(p.name, generation, users)}
		r.source.Web = web
		return r
	}
	if !p.telemt {
		base := localURL(tomlString(cfg, "", "api-bind-to"))
		if base == "" {
			return fail(fmt.Errorf("в %s нет локального api-bind-to", p.config))
		}
		url := base + "/stats"
		if url == c.MtgSecondaryStatsURL {
			return nil
		}
		var stats mtgStats
		if err := c.getJSON(ctx, url, &stats); err != nil {
			return fail(err)
		}
		generation := ""
		if !stats.StartedAt.IsZero() {
			generation = stats.StartedAt.UTC().Format(time.RFC3339Nano)
		}
		return done(max(stats.TotalConnections, 0), stats.runtimeUsers(), generation)
	}
	api := localURL(tomlString(cfg, "server.api", "listen"))
	if api == "" {
		return fail(fmt.Errorf("в %s нет локального [server.api] listen", p.config))
	}
	sub := &RuntimeCollector{TelemtAPI: api, TelemtUnit: p.name, Runner: c.Runner, HTTP: c.HTTP, Log: c.Log}
	if m := localURL(tomlString(cfg, "server", "metrics_listen")); m != "" {
		sub.TelemtMetricsURL = m + "/metrics"
	}
	// Поколение - до чтения счётчиков: рестарт посреди опроса не должен смешать два процесса.
	generation, trafficErr := sub.telemtGeneration(ctx)
	total, byKey, configured, err := sub.telemtConnections(ctx)
	if err != nil {
		return fail(err)
	}
	if trafficErr == nil && sub.TelemtMetricsURL != "" {
		generation, trafficErr = sub.collectTelemtTraffic(ctx, generation, configured, byKey)
	}
	if trafficErr != nil {
		c.Log.Warn("агент: счётчики трафика дополнительного telemt не собраны", "unit", p.name, "err", trafficErr)
		generation = ""
	}
	return done(total, sortedUsers(byKey), generation)
}

func sourceOf(name string, ok bool, errText string, total int64, users []store.RuntimeUser) store.RuntimeSource {
	s := store.RuntimeSource{Name: name, APIOK: ok, Error: clip(errText), Connections: total}
	for _, u := range users {
		if u.Connections > 0 {
			s.Users++
		}
	}
	return s
}

// trafficOf - счётчики free_<id> процесса; нет поколения или счётчиков - nil.
func trafficOf(name, generation string, users []store.RuntimeUser) *store.RuntimeTraffic {
	if generation == "" {
		return nil
	}
	t := &store.RuntimeTraffic{Source: name, Generation: generation}
	for _, u := range users {
		if u.TrafficSample {
			t.Users = append(t.Users, store.RuntimeUser{Key: u.Key, TrafficSample: true,
				BytesIn: u.BytesIn, BytesOut: u.BytesOut, ActiveIPs: []string{}})
		}
	}
	if len(t.Users) == 0 {
		return nil
	}
	return t
}

// mergeUsers складывает подключения: человек в двух процессах - одна строка. Байты
// строки со счётчиком квоты (TrafficSample) не трогаем - это счётчик основного процесса.
func mergeUsers(base, extra []store.RuntimeUser) []store.RuntimeUser {
	byKey := make(map[string]*store.RuntimeUser, len(base)+len(extra))
	for _, u := range base {
		byKey[u.Key] = &u
	}
	for _, u := range extra {
		if u.Connections <= 0 && len(u.ActiveIPs) == 0 {
			continue
		}
		cur := byKey[u.Key]
		if cur == nil {
			cur = &store.RuntimeUser{Key: u.Key}
			byKey[u.Key] = cur
		}
		cur.Connections += u.Connections
		if !cur.TrafficSample && !u.TrafficSample {
			cur.BytesIn += u.BytesIn
			cur.BytesOut += u.BytesOut
		}
		if u.LastSeen != nil && (cur.LastSeen == nil || u.LastSeen.After(*cur.LastSeen)) {
			cur.LastSeen = u.LastSeen
		}
		ips := append([]string{}, cur.ActiveIPs...)
		seen := make(map[string]bool, len(ips))
		for _, ip := range ips {
			seen[ip] = true
		}
		for _, ip := range u.ActiveIPs {
			if !seen[ip] {
				seen[ip] = true
				ips = append(ips, ip)
			}
		}
		cur.ActiveIPs = capIPs(ips)
	}
	return sortedUsers(byKey)
}
