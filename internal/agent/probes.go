package agent

// Пробы выхода (спецификация relay-via-exit, R10): нода проверяет вход своего
// релея. Агент берёт у мастера список проб (GET /v1/probes), раз в период
// runtime-отчёта выполняет их и кладёт результаты в отчёт (поле probes):
//   - relay_entry - TCP и TLS-рукопожатие к точке входа релея с нужным SNI: путь
//     клиента «релей -> туннель -> нода» жив, даже если канал управления ходит иначе;
//   - telegram - TCP-connect к адресам DC Telegram с самой ноды.
//
// Пробы выполняются, только если мастер ответил kind = exit: релей (kind = relay)
// ничего не проверяет. Старый мастер (404/405) - проб нет, поле probes не шлётся.

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/AndreyOsipuk/telemux/internal/store"
)

// DefaultTelegramDCs - адреса DC Telegram для пробы telegram (переопределяются
// TELEMUX_AGENT_TELEGRAM_DCS).
var DefaultTelegramDCs = []string{
	"149.154.175.50:443",
	"149.154.167.51:443",
	"149.154.175.100:443",
	"91.108.56.130:443",
	"91.108.4.1:443",
}

const (
	// entryProbeTimeout - одна попытка пробы входа (TCP + TLS).
	entryProbeTimeout = 5 * time.Second
	// entryProbeAttempts - попыток до «провал».
	entryProbeAttempts = 2
	// entryProbeTimeoutAttempts - попыток, если TCP не открылся по таймауту: это потеря
	// пакетов на участке нода -> релей, а не поломка входа. 08.12.2026 ps8 -> VK терял ~60%
	// SYN-ACK (ТСПУ на обратном пути к IP ps8), две попытки по 5 с часто проваливались обе, и
	// «вход pr1 не проходит с ноды ps8» мигал каждые несколько минут. 4 x 5 с < probesBudget.
	entryProbeTimeoutAttempts = 4
	// telegramProbeTimeout - TCP-connect к одному DC.
	telegramProbeTimeout = 4 * time.Second
	// probesParallel - сколько проб идёт одновременно.
	probesParallel = 32
	// probesBudget - общий бюджет одного прохода проб: runtime-отчёт не ждёт дольше.
	probesBudget = 25 * time.Second
	// probesFetchTimeout - сколько ждать ответ мастера на GET /v1/probes.
	probesFetchTimeout = 10 * time.Second
	// probesUnsupportedPause - пауза после 404/405 от всех адресов мастера.
	probesUnsupportedPause = 30 * time.Minute
)

// ExitProber выполняет пробы выхода. Нулевые поля - значения по умолчанию.
type ExitProber struct {
	Timeout  time.Duration // одна попытка пробы входа; по умолчанию 5 с
	Attempts int           // попыток до провала; по умолчанию 2
	// TimeoutAttempts - попыток, когда TCP не открылся по таймауту (потеря пакетов в
	// пути); по умолчанию 4. Отказ порта и ошибки TLS - по-прежнему Attempts.
	TimeoutAttempts int
	// TelegramDCs - адреса host:port для пробы Telegram; nil - DefaultTelegramDCs,
	// пустой срез - проба Telegram выключена.
	TelegramDCs     []string
	TelegramTimeout time.Duration // по умолчанию 4 с
	Parallel        int           // по умолчанию 32
	Budget          time.Duration // по умолчанию 25 с
	// Dial - открытие TCP (тесты подменяют); nil - net.Dialer.
	Dial func(ctx context.Context, network, addr string) (net.Conn, error)
	Now  func() time.Time
	Log  *slog.Logger

	mu               sync.Mutex
	known            bool // мастер хоть раз отдал список
	kind             string
	cache            []store.ExitProbe
	unsupportedUntil time.Time
}

func (p *ExitProber) defaults() {
	if p.Timeout <= 0 {
		p.Timeout = entryProbeTimeout
	}
	if p.Attempts <= 0 {
		p.Attempts = entryProbeAttempts
	}
	if p.TimeoutAttempts <= 0 {
		p.TimeoutAttempts = entryProbeTimeoutAttempts
	}
	if p.TelegramDCs == nil {
		p.TelegramDCs = DefaultTelegramDCs
	}
	if p.TelegramTimeout <= 0 {
		p.TelegramTimeout = telegramProbeTimeout
	}
	if p.Parallel <= 0 {
		p.Parallel = probesParallel
	}
	if p.Budget <= 0 {
		p.Budget = probesBudget
	}
	if p.Dial == nil {
		d := &net.Dialer{}
		p.Dial = d.DialContext
	}
	if p.Now == nil {
		p.Now = time.Now
	}
	if p.Log == nil {
		p.Log = slog.Default()
	}
}

// ParseTelegramDCs разбирает TELEMUX_AGENT_TELEGRAM_DCS: пусто - адреса по
// умолчанию (nil), none - проба Telegram выключена (пустой срез), иначе
// host:port через запятую.
func ParseTelegramDCs(v string) ([]string, error) {
	v = strings.TrimSpace(v)
	switch v {
	case "":
		return nil, nil
	case "none":
		return []string{}, nil
	}
	var out []string
	for _, a := range strings.Split(v, ",") {
		a = strings.TrimSpace(a)
		if a == "" {
			continue
		}
		host, port, err := net.SplitHostPort(a)
		if n, perr := strconv.Atoi(port); err != nil || host == "" || perr != nil || n < 1 || n > 65535 {
			return nil, fmt.Errorf("адрес DC Telegram %q: нужен вид host:port", a)
		}
		out = append(out, a)
	}
	if len(out) == 0 {
		return []string{}, nil
	}
	return out, nil
}

// collectProbes - пробы для runtime-отчёта: список у мастера и выполнение. nil -
// пробы выключены, мастер их не раздаёт (старый) или машина не выход.
func (a *Agent) collectProbes(ctx context.Context) []store.ProbeResult {
	p := a.cfg.Probes
	if p == nil {
		return nil
	}
	p.mu.Lock()
	p.defaults()
	p.mu.Unlock()
	kind, list, ok := a.fetchProbes(ctx)
	if !ok || kind != "exit" {
		return nil
	}
	return p.Run(ctx, list)
}

// fetchProbes - пробы машины у первого мастера, который ответил. Сбой сети или
// 5xx - последний полученный список (если был). Все адреса ответили 404/405 -
// старый мастер: проб нет, следующая попытка через probesUnsupportedPause.
func (a *Agent) fetchProbes(ctx context.Context) (string, []store.ExitProbe, bool) {
	p := a.cfg.Probes
	p.mu.Lock()
	if p.Now().Before(p.unsupportedUntil) {
		p.mu.Unlock()
		return "", nil, false
	}
	p.mu.Unlock()

	ctx, cancel := context.WithTimeout(ctx, probesFetchTimeout)
	defer cancel()
	q := url.Values{"target": {a.cfg.Target}}
	masters := a.controlMasters()
	unsupported := 0
	var errs []error
	for _, m := range masters {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, m.base+"/v1/probes?"+q.Encode(), nil)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		req.Header.Set("Authorization", "Bearer "+a.cfg.Token)
		resp, err := m.client.Do(req)
		if err != nil {
			errs = append(errs, fmt.Errorf("%s: %w", m.base, err))
			continue
		}
		var body struct {
			Target string            `json:"target"`
			Kind   string            `json:"kind"`
			Probes []store.ExitProbe `json:"probes"`
		}
		decErr := error(nil)
		// Старый мастер отдаёт на неизвестный /v1/... страницу панели (200 text/html):
		// это тоже «ручки нет».
		html := resp.StatusCode == http.StatusOK && !strings.Contains(resp.Header.Get("Content-Type"), "json")
		if resp.StatusCode == http.StatusOK && !html {
			decErr = json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&body)
		} else {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
		}
		resp.Body.Close()
		switch {
		case html:
			unsupported++
			errs = append(errs, fmt.Errorf("%s: 200 без JSON (старый мастер)", m.base))
		case resp.StatusCode == http.StatusOK && decErr == nil:
			if len(body.Probes) > store.MaxExitProbes {
				body.Probes = body.Probes[:store.MaxExitProbes]
			}
			p.mu.Lock()
			p.known, p.kind, p.cache = true, body.Kind, body.Probes
			p.mu.Unlock()
			return body.Kind, body.Probes, true
		case resp.StatusCode == http.StatusOK:
			errs = append(errs, fmt.Errorf("%s: ответ не читается: %w", m.base, decErr))
		case resp.StatusCode == http.StatusNotFound, resp.StatusCode == http.StatusMethodNotAllowed:
			unsupported++
			errs = append(errs, fmt.Errorf("%s: %d", m.base, resp.StatusCode))
		default:
			errs = append(errs, fmt.Errorf("%s: %d", m.base, resp.StatusCode))
		}
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(masters) > 0 && unsupported == len(masters) {
		p.unsupportedUntil = p.Now().Add(probesUnsupportedPause)
		p.known, p.kind, p.cache = false, "", nil
		a.cfg.Log.Warn("агент: мастер не раздаёт пробы (404/405) - старая версия, пробы выключены до следующей попытки",
			"pause", probesUnsupportedPause)
		return "", nil, false
	}
	a.cfg.Log.Warn("агент: список проб не получен, беру прошлый", "known", p.known, "err", errors.Join(errs...))
	return p.kind, p.cache, p.known
}

// Run выполняет пробы входа и пробу Telegram параллельно, не дольше Budget.
// Порядок результатов - как в list, проба Telegram - последней.
func (p *ExitProber) Run(ctx context.Context, list []store.ExitProbe) []store.ProbeResult {
	p.mu.Lock()
	p.defaults()
	p.mu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, p.Budget)
	defer cancel()
	out := make([]store.ProbeResult, len(list), len(list)+1)
	sem := make(chan struct{}, p.Parallel)
	var wg sync.WaitGroup
	for i, e := range list {
		wg.Add(1)
		go func() {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
				out[i] = p.entry(ctx, e)
			case <-ctx.Done():
				out[i] = entryResult(e)
				out[i].Error, out[i].At = fmt.Sprintf("проба не запущена: истёк общий бюджет проб %s", p.Budget), p.Now().UTC()
			}
		}()
	}
	var tg *store.ProbeResult
	if len(p.TelegramDCs) > 0 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r := p.telegram(ctx)
			tg = &r
		}()
	}
	wg.Wait()
	if tg != nil {
		out = append(out, *tg)
	}
	return out
}

func entryResult(e store.ExitProbe) store.ProbeResult {
	return store.ProbeResult{ID: e.ID, Name: e.Name, Kind: store.ProbeKindRelayEntry,
		Target: net.JoinHostPort(e.Host, strconv.Itoa(e.Port)), SNI: e.SNI, RelayCode: e.RelayCode, ServerNo: e.ServerNo}
}

// entry - проба входа: до Attempts попыток TCP + TLS-рукопожатия с SNI, до
// TimeoutAttempts - пока провалы только таймауты открытия TCP.
func (p *ExitProber) entry(ctx context.Context, e store.ExitProbe) store.ProbeResult {
	res := entryResult(e)
	var err error
	var ms int64
	limit := p.Attempts
	for i := 0; i < limit; i++ {
		start := p.Now()
		err = p.handshake(ctx, e.Host, res.Target, e.SNI)
		ms = p.Now().Sub(start).Milliseconds()
		if err == nil || ctx.Err() != nil {
			break
		}
		if isDialTimeout(err) {
			limit = max(limit, p.TimeoutAttempts)
		}
	}
	res.OK, res.Ms, res.At = err == nil, max(ms, 0), p.Now().UTC()
	if err != nil {
		res.Error = clip(err.Error())
	}
	return res
}

// handshake - TCP к addr и TLS-рукопожатие с SNI. Сертификат не проверяется:
// важен сам факт рукопожатия через релей, сертификат входа может быть маскировочным.
func (p *ExitProber) handshake(ctx context.Context, host, addr, sni string) error {
	ctx, cancel := context.WithTimeout(ctx, p.Timeout)
	defer cancel()
	conn, err := p.Dial(ctx, "tcp", addr)
	if err != nil {
		return dialErr(host, err)
	}
	defer conn.Close()
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	}
	tc := tls.Client(conn, &tls.Config{ServerName: sni, InsecureSkipVerify: true, MinVersion: tls.VersionTLS12}) //nolint:gosec // R10.2: проверяется путь, не сертификат
	if err := tc.HandshakeContext(ctx); err != nil {
		return fmt.Errorf("TLS: %w", err)
	}
	return nil
}

// dialTimeoutError - TCP не открылся за отведённое время (SYN или SYN-ACK потерялись).
type dialTimeoutError struct{ err error }

func (e dialTimeoutError) Error() string { return "TCP: " + e.err.Error() }
func (e dialTimeoutError) Unwrap() error { return e.err }

// isDialTimeout - провал попытки из-за таймаута открытия TCP (а не отказа порта или TLS).
func isDialTimeout(err error) bool {
	var t dialTimeoutError
	return errors.As(err, &t)
}

// dialErr - понятная ошибка открытия TCP: резолв имени отдельно от соединения.
func dialErr(host string, err error) error {
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		return fmt.Errorf("резолв %s: %v", host, dnsErr.Err)
	}
	var ne net.Error
	if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &ne) && ne.Timeout()) {
		return dialTimeoutError{err}
	}
	return fmt.Errorf("TCP: %w", err)
}

// telegram - проба Telegram: TCP-connect ко всем DC параллельно, успех - хотя бы
// один ответил (один DC на обслуживании - не повод для тревоги о ноде). Ни один не
// ответил - вторая попытка. При успехе error перечисляет недоступные DC.
func (p *ExitProber) telegram(ctx context.Context) store.ProbeResult {
	res := store.ProbeResult{ID: store.ProbeIDTelegram, Name: "telegram", Kind: store.ProbeKindTelegram,
		Target: clipTo(strings.Join(p.TelegramDCs, ","), 300)}
	var failed []string
	var best int64 = -1
	for attempt := 0; attempt < 2; attempt++ {
		failed, best = p.dialDCs(ctx)
		if best >= 0 || ctx.Err() != nil {
			break
		}
	}
	res.At = p.Now().UTC()
	switch {
	case best >= 0:
		res.OK, res.Ms = true, best
		if len(failed) > 0 {
			res.Error = clip(fmt.Sprintf("недоступны %d из %d DC: %s", len(failed), len(p.TelegramDCs), strings.Join(failed, "; ")))
		}
	default:
		res.Error = clip("ни один DC Telegram не доступен: " + strings.Join(failed, "; "))
	}
	return res
}

// dialDCs - TCP-connect ко всем DC; failed - «адрес: ошибка», best - самый быстрый
// успешный connect в мс (-1 - ни одного).
func (p *ExitProber) dialDCs(ctx context.Context) ([]string, int64) {
	type out struct {
		addr string
		ms   int64
		err  error
	}
	ch := make(chan out, len(p.TelegramDCs))
	for _, addr := range p.TelegramDCs {
		go func() {
			c, cancel := context.WithTimeout(ctx, p.TelegramTimeout)
			defer cancel()
			start := p.Now()
			conn, err := p.Dial(c, "tcp", addr)
			if err == nil {
				conn.Close()
			}
			ch <- out{addr, p.Now().Sub(start).Milliseconds(), err}
		}()
	}
	var failed []string
	best := int64(-1)
	for range p.TelegramDCs {
		r := <-ch
		if r.err != nil {
			failed = append(failed, r.addr+": "+r.err.Error())
			continue
		}
		if ms := max(r.ms, 0); best < 0 || ms < best {
			best = ms
		}
	}
	sort.Strings(failed)
	return failed, best
}

func clipTo(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}
