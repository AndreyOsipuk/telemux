package store

// Нода проверяет вход своего релея (спецификация relay-via-exit, R10): мастер
// раздаёт выходу пробы точек входа через релей (GET /v1/probes), агент выхода
// выполняет их и шлёт результаты в runtime-отчёте (поле probes), мастер хранит
// результаты (agent_runtime.probes), считает провалы подряд (probe_state) и
// поднимает тревоги path_down/path_up и telegram_down/telegram_up.
// Таблицы - migrations/0018_exit_probes.sql.

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// Виды проб (ProbeResult.kind).
const (
	// ProbeKindRelayEntry - TCP и TLS-рукопожатие к точке входа релея с SNI.
	ProbeKindRelayEntry = "relay_entry"
	// ProbeKindTelegram - TCP-connect к адресам DC Telegram с самой ноды.
	ProbeKindTelegram = "telegram"
)

// ProbeIDTelegram - id пробы Telegram в отчёте (одна на ноду).
const ProbeIDTelegram = "telegram"

// ProbeFailsToAlert - сколько отчётов подряд с провалом пробы дают тревогу (R10.6).
const ProbeFailsToAlert = 2

// MaxExitProbes - сколько проб входа мастер раздаёт одному выходу; в отчёте
// допускается на одну больше (проба Telegram).
const MaxExitProbes = 200

// Виды событий проб (machine_events.kind).
const (
	EventPathDown     = "path_down"
	EventPathUp       = "path_up"
	EventTelegramDown = "telegram_down"
	EventTelegramUp   = "telegram_up"
)

// ExitProbe - проба входа релея, которую мастер раздаёт выходу (GET /v1/probes).
type ExitProbe struct {
	ID        string `json:"id"`   // ep<id точки входа>: ключ состояния детектора
	Name      string `json:"name"` // для людей: <релей>-<протокол>[-s<сервер>]
	Kind      string `json:"kind"` // relay_entry
	RelayCode string `json:"relay_code"`
	ServerNo  int    `json:"server_no"`
	Protocol  string `json:"protocol"` // ee | web
	Host      string `json:"host"`
	Port      int    `json:"port"`
	SNI       string `json:"sni"`
}

// ProbeResult - результат пробы в runtime-отчёте выхода (поле probes) и в API машин.
type ProbeResult struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	Kind      string    `json:"kind"`
	Target    string    `json:"target"` // host:port
	SNI       string    `json:"sni,omitempty"`
	RelayCode string    `json:"relay_code,omitempty"`
	ServerNo  int       `json:"server_no,omitempty"`
	OK        bool      `json:"ok"`
	Error     string    `json:"error"`
	Ms        int64     `json:"ms"`
	At        time.Time `json:"at"`
}

// EntryCheck - сводка у релея в паре: как его входы видит нода exit (R10.5).
type EntryCheck struct {
	Exit   string     `json:"exit"`
	OK     int        `json:"ok"`
	Total  int        `json:"total"`
	Failed []string   `json:"failed"` // имена непрошедших проб
	At     *time.Time `json:"at"`     // runtime-отчёт выхода с этими пробами
	Stale  bool       `json:"stale"`  // отчёт старше SilentAfter - сводке не верить
}

// CheckExitProbesSchema - применена ли миграция 0018 (agent_runtime.probes и
// probe_state): без неё список машин, пары и детектор отвечали бы 42703.
func (s *Store) CheckExitProbesSchema(ctx context.Context) error {
	const migration = "migrations/0018_exit_probes.sql"
	if err := s.checkTables(ctx, []string{"probe_state"}, migration); err != nil {
		return err
	}
	var ok bool
	if err := s.pool.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM information_schema.columns
		                 WHERE table_schema = current_schema() AND table_name = 'agent_runtime'
		                   AND column_name = 'probes')`).Scan(&ok); err != nil {
		return fmt.Errorf("проверка схемы: %w", err)
	}
	if !ok {
		return fmt.Errorf("в схеме базы нет колонки agent_runtime.probes: примените %s до запуска мастера", migration)
	}
	return nil
}

// ExitProbes - вид машины code и пробы входа, которые проверяет её агент (R10.1):
// включённые точки входа через релей (via_relay) протоколов ee (SNI = tls_domain) и
// web (SNI = host, порт 443) у серверов, где node_code = code, в рабочем состоянии
// (active, test; maintenance и disabled не проверяются), с включённым релеем.
// dd - не TLS, не проверяется. Не выход - вид и пустой список. Не больше
// MaxExitProbes. Нет машины - ErrUnknownTarget.
func (s *Store) ExitProbes(ctx context.Context, code string) (string, []ExitProbe, error) {
	var kind string
	err := s.pool.QueryRow(ctx, `SELECT kind FROM targets WHERE code = $1`, code).Scan(&kind)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil, ErrUnknownTarget
	}
	if err != nil {
		return "", nil, fmt.Errorf("машина %q: %w", code, err)
	}
	out := []ExitProbe{}
	if kind != "exit" {
		return kind, out, nil
	}
	rows, err := s.pool.Query(ctx,
		`SELECT e.id, s.no, s.relay_code, e.protocol, e.host, e.port, e.tls_domain
		   FROM server_endpoints e
		   JOIN servers s ON s.no = e.server_no
		   JOIN targets r ON r.code = s.relay_code AND r.enabled
		  WHERE s.node_code = $1 AND s.state IN ('active', 'test')
		    AND e.enabled AND e.via_relay AND e.protocol IN ('ee', 'web')
		  ORDER BY s.no, e.sort_order, e.id
		  LIMIT $2`, code, MaxExitProbes)
	if err != nil {
		return kind, nil, fmt.Errorf("пробы машины %q: %w", code, err)
	}
	defer rows.Close()
	var ids []int64
	for rows.Next() {
		var p ExitProbe
		var id int64
		var tlsDomain string
		if err := rows.Scan(&id, &p.ServerNo, &p.RelayCode, &p.Protocol, &p.Host, &p.Port, &tlsDomain); err != nil {
			return kind, nil, fmt.Errorf("scan пробы: %w", err)
		}
		p.ID, p.Kind = "ep"+strconv.FormatInt(id, 10), ProbeKindRelayEntry
		switch p.Protocol {
		case "ee":
			p.SNI = tlsDomain
		case "web":
			// Порт web не хранится осмысленно: вход всегда на 443 (как проверка связи).
			p.SNI, p.Port = p.Host, 443
		}
		out, ids = append(out, p), append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return kind, nil, fmt.Errorf("пробы машины %q: %w", code, err)
	}
	nameProbes(out, ids)
	return kind, out, nil
}

// nameProbes даёт пробам имена для людей: <релей>-<протокол>; совпавшим -
// с номером сервера, а если и так совпали - с id точки входа.
func nameProbes(list []ExitProbe, ids []int64) {
	count := func(name func(ExitProbe) string) map[string]int {
		n := map[string]int{}
		for _, p := range list {
			n[name(p)]++
		}
		return n
	}
	base := func(p ExitProbe) string { return p.RelayCode + "-" + p.Protocol }
	withServer := func(p ExitProbe) string { return base(p) + "-s" + strconv.Itoa(p.ServerNo) }
	nb, ns := count(base), count(withServer)
	for i := range list {
		switch {
		case nb[base(list[i])] == 1:
			list[i].Name = base(list[i])
		case ns[withServer(list[i])] == 1:
			list[i].Name = withServer(list[i])
		default:
			list[i].Name = withServer(list[i]) + "-e" + strconv.FormatInt(ids[i], 10)
		}
	}
}

// recordProbes учитывает пробы runtime-отчёта выхода в probe_state (в транзакции
// RecordRuntime): прошла - счётчик провалов 0, провал - +1. Повтор того же отчёта
// (reportAt не новее учтённого) счётчик не двигает. Пробы, которых нет в отчёте,
// забываются. probes == nil (старый агент, мастер не раздал пробы) - не трогаем.
func recordProbes(ctx context.Context, tx pgx.Tx, exit string, reportAt time.Time, probes []ProbeResult) error {
	if probes == nil {
		return nil
	}
	n := len(probes)
	ids, kinds, relays, names, errs := make([]string, n), make([]string, n), make([]string, n), make([]string, n), make([]string, n)
	oks := make([]bool, n)
	for i, p := range probes {
		ids[i], kinds[i], relays[i], names[i], oks[i], errs[i] = p.ID, p.Kind, p.RelayCode, p.Name, p.OK, p.Error
	}
	if _, err := tx.Exec(ctx, `DELETE FROM probe_state WHERE exit = $1 AND NOT (probe = ANY($2::text[]))`, exit, ids); err != nil {
		return fmt.Errorf("probe_state %s: %w", exit, err)
	}
	if n == 0 {
		return nil
	}
	if _, err := tx.Exec(ctx,
		`INSERT INTO probe_state AS p (exit, probe, kind, relay, name, fails, last_error, report_at, seen_at)
		 SELECT $1, u.id, u.kind, u.relay, u.name, CASE WHEN u.ok THEN 0 ELSE 1 END, u.err, $2, now()
		   FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::boolean[], $8::text[])
		        AS u(id, kind, relay, name, ok, err)
		 ON CONFLICT (exit, probe) DO UPDATE
		   SET kind = EXCLUDED.kind, relay = EXCLUDED.relay, name = EXCLUDED.name,
		       fails = CASE WHEN EXCLUDED.fails = 0 THEN 0 ELSE p.fails + 1 END,
		       last_error = EXCLUDED.last_error, report_at = EXCLUDED.report_at, seen_at = EXCLUDED.seen_at
		  WHERE p.report_at < EXCLUDED.report_at`,
		exit, reportAt, ids, kinds, relays, names, oks, errs); err != nil {
		return fmt.Errorf("probe_state %s: %w", exit, err)
	}
	return nil
}

// probeEvent - событие пробы до записи.
type probeEvent struct {
	exit, probe, machine, kind, eventExit, detail string
	alerted                                       bool
}

// detectProbeEvents - проход детектора по пробам выходов (R10.6) в транзакции tx:
//   - path_down (machine - релей, exit - выход) - проба входа провалилась в
//     ProbeFailsToAlert отчётах подряд; path_up - прошла после path_down;
//   - telegram_down (machine - выход) - то же для пробы Telegram; telegram_up.
//
// Первый отчёт с пробой тревоги не даёт (нужно два провала подряд), «снова
// проходит» - только после тревоги. Учитываются только свежие строки (отчёт не
// старше SilentAfter: молчащий выход - это down машины, а не path_down),
// включённые выходы и релеи вне планового окна; пока релей down (R3.3), его
// входы молчат и хранят состояние (одно падение - одно событие down).
func (s *Store) detectProbeEvents(ctx context.Context, tx pgx.Tx, g relayGraph, down []string) ([]MachineEvent, error) {
	isDown := make(map[string]bool, len(down))
	for _, c := range down {
		isDown[c] = true
	}
	rows, err := tx.Query(ctx,
		`SELECT p.exit, p.probe, p.kind, p.relay, p.name, p.fails, p.last_error, p.alerted
		   FROM probe_state p
		   JOIN targets x ON x.code = p.exit AND x.enabled AND x.kind = 'exit'
		   LEFT JOIN targets r ON r.code = p.relay
		  WHERE p.seen_at >= now() - make_interval(secs => $1)
		    AND (p.kind = 'telegram' OR (r.enabled AND r.kind = 'relay'))
		    AND ((p.fails >= $2 AND NOT p.alerted) OR (p.fails = 0 AND p.alerted))
		  ORDER BY p.exit, p.probe`, SilentAfter.Seconds(), ProbeFailsToAlert)
	if err != nil {
		return nil, fmt.Errorf("probe_state: %w", err)
	}
	var events []probeEvent
	for rows.Next() {
		var e probeEvent
		var kind, relay, name, lastErr string
		var fails int
		var wasAlerted bool
		if err := rows.Scan(&e.exit, &e.probe, &kind, &relay, &name, &fails, &lastErr, &wasAlerted); err != nil {
			rows.Close()
			return nil, fmt.Errorf("scan probe_state: %w", err)
		}
		if g.planned[e.exit] || (kind == ProbeKindRelayEntry && (g.planned[relay] || isDown[relay])) {
			continue
		}
		e.alerted = !wasAlerted
		reason := ""
		if lastErr != "" {
			reason = ": " + clipDetail(lastErr)
		}
		switch {
		case kind == ProbeKindTelegram && !wasAlerted:
			e.machine, e.kind = e.exit, EventTelegramDown
			e.detail = fmt.Sprintf("нода %s не видит Telegram, отчётов с провалом подряд: %d%s", e.exit, fails, reason)
		case kind == ProbeKindTelegram:
			e.machine, e.kind = e.exit, EventTelegramUp
			e.detail = "нода " + e.exit + " снова видит Telegram"
		case !wasAlerted:
			e.machine, e.eventExit, e.kind = relay, e.exit, EventPathDown
			e.detail = fmt.Sprintf("вход %s релея %s не проходит с ноды %s, отчётов с провалом подряд: %d%s", name, relay, e.exit, fails, reason)
		default:
			e.machine, e.eventExit, e.kind = relay, e.exit, EventPathUp
			e.detail = "вход " + name + " релея " + relay + " снова проходит с ноды " + e.exit
		}
		events = append(events, e)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("probe_state: %w", err)
	}
	if len(events) == 0 {
		return nil, nil
	}
	n := len(events)
	exits, probes, alerted := make([]string, n), make([]string, n), make([]bool, n)
	machines, evExits, kinds, details := make([]string, n), make([]string, n), make([]string, n), make([]string, n)
	for i, e := range events {
		exits[i], probes[i], alerted[i] = e.exit, e.probe, e.alerted
		machines[i], evExits[i], kinds[i], details[i] = e.machine, e.eventExit, e.kind, e.detail
	}
	if _, err := tx.Exec(ctx,
		`UPDATE probe_state p SET alerted = u.alerted
		   FROM unnest($1::text[], $2::text[], $3::boolean[]) AS u(exit, probe, alerted)
		  WHERE p.exit = u.exit AND p.probe = u.probe`, exits, probes, alerted); err != nil {
		return nil, fmt.Errorf("probe_state: %w", err)
	}
	evRows, err := tx.Query(ctx,
		`INSERT INTO machine_events (machine, kind, detail, exit)
		 SELECT machine, kind, detail, NULLIF(exit, '')
		   FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) WITH ORDINALITY AS e(machine, kind, detail, exit, n)
		  ORDER BY n
		 RETURNING `+eventCols, machines, kinds, details, evExits)
	if err != nil {
		return nil, fmt.Errorf("события проб: %w", err)
	}
	return scanEvents(evRows)
}

// clipDetail - не больше 300 символов причины в тексте события (по рунам).
func clipDetail(s string) string {
	r := []rune(s)
	if len(r) > 300 {
		return string(r[:300]) + "..."
	}
	return s
}

// entryChecks - сводки проверки входов релеев relays нодами (R10.5): по каждому
// релею - выходы, у которых в последнем runtime-отчёте есть пробы его входов.
// Читает только выходы, в пробах которых встречается хоть один из релеев.
func (s *Store) entryChecks(ctx context.Context, relays []string, now time.Time) (map[string][]EntryCheck, error) {
	out := map[string][]EntryCheck{}
	if len(relays) == 0 {
		return out, nil
	}
	rows, err := s.pool.Query(ctx,
		`SELECT r.target, r.seen_at, r.probes
		   FROM agent_runtime r
		   JOIN targets t ON t.code = r.target AND t.kind = 'exit'
		  WHERE jsonb_typeof(r.probes) = 'array'
		    AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.probes) p
		                 WHERE jsonb_typeof(p) = 'object' AND p->>'relay_code' = ANY($1))
		  ORDER BY r.target`, relays)
	if err != nil {
		return nil, fmt.Errorf("пробы выходов: %w", err)
	}
	defer rows.Close()
	want := make(map[string]bool, len(relays))
	for _, r := range relays {
		want[r] = true
	}
	for rows.Next() {
		var exit string
		var seen time.Time
		var probes []ProbeResult
		if err := rows.Scan(&exit, &seen, &probes); err != nil {
			return nil, fmt.Errorf("scan пробы выходов: %w", err)
		}
		byRelay := map[string]*EntryCheck{}
		var order []string
		for _, p := range probes {
			if p.Kind != ProbeKindRelayEntry || !want[p.RelayCode] {
				continue
			}
			c := byRelay[p.RelayCode]
			if c == nil {
				at := seen.UTC()
				c = &EntryCheck{Exit: exit, Failed: []string{}, At: &at, Stale: now.Sub(seen) > SilentAfter}
				byRelay[p.RelayCode] = c
				order = append(order, p.RelayCode)
			}
			c.Total++
			if p.OK {
				c.OK++
			} else {
				c.Failed = append(c.Failed, p.Name)
			}
		}
		for _, relay := range order {
			out[relay] = append(out[relay], *byRelay[relay])
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("пробы выходов: %w", err)
	}
	return out, nil
}

// ProbesSummary - короткая сводка проб машины для CLI: «пробы 3/3 ok» или
// «пробы 2/3, не проходят: pr7-ee; telegram ✗». Пробы нет - пустая строка.
func ProbesSummary(probes []ProbeResult) string {
	var total, ok int
	var failed []string
	tgFailed, tgSeen := false, false
	for _, p := range probes {
		if p.Kind == ProbeKindTelegram {
			tgSeen, tgFailed = true, !p.OK
			continue
		}
		total++
		if p.OK {
			ok++
		} else {
			failed = append(failed, p.Name)
		}
	}
	var parts []string
	switch {
	case total > 0 && ok == total:
		parts = append(parts, fmt.Sprintf("пробы %d/%d ok", ok, total))
	case total > 0:
		parts = append(parts, fmt.Sprintf("пробы %d/%d, не проходят: %s", ok, total, strings.Join(failed, ", ")))
	}
	if tgSeen {
		if tgFailed {
			parts = append(parts, "telegram ✗")
		} else {
			parts = append(parts, "telegram ok")
		}
	}
	return strings.Join(parts, "; ")
}
