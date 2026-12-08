package agent

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/AndreyOsipuk/telemux/internal/store"
)

// tlsEntry - локальный TLS-листенер (вход релея); sni - SNI последнего рукопожатия.
func tlsEntry(t *testing.T) (addr string, sni func() string) {
	t.Helper()
	var mu sync.Mutex
	var last string
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	srv.TLS = &tls.Config{GetConfigForClient: func(h *tls.ClientHelloInfo) (*tls.Config, error) {
		mu.Lock()
		last = h.ServerName
		mu.Unlock()
		return nil, nil
	}}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	return srv.Listener.Addr().String(), func() string {
		mu.Lock()
		defer mu.Unlock()
		return last
	}
}

// closedAddr - адрес, на котором никто не слушает.
func closedAddr(t *testing.T) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := l.Addr().String()
	l.Close()
	return addr
}

// plainTCP - листенер без TLS: принимает и сразу закрывает соединение.
func plainTCP(t *testing.T) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			c.Close()
		}
	}()
	return l.Addr().String()
}

func probeFor(t *testing.T, addr, sni string) store.ExitProbe {
	t.Helper()
	host, port, _ := net.SplitHostPort(addr)
	n, _ := strconv.Atoi(port)
	return store.ExitProbe{ID: "ep1", Name: "pr2-ee", Kind: store.ProbeKindRelayEntry, RelayCode: "pr2", ServerNo: 2,
		Protocol: "ee", Host: host, Port: n, SNI: sni}
}

// countingDial считает открытия TCP.
func countingDial(n *atomic.Int32) func(ctx context.Context, network, addr string) (net.Conn, error) {
	d := &net.Dialer{}
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		n.Add(1)
		return d.DialContext(ctx, network, addr)
	}
}

// R10.2: рукопожатие с локальным TLS-листенером - успех, SNI - из пробы,
// самоподписанный сертификат не мешает.
func TestProbes_R10_2_EntryHandshakeOK(t *testing.T) {
	addr, sni := tlsEntry(t)
	p := &ExitProber{TelegramDCs: []string{}}
	got := p.Run(context.Background(), []store.ExitProbe{probeFor(t, addr, "mask.example.com")})
	if len(got) != 1 {
		t.Fatalf("ждали одну пробу без Telegram: %+v", got)
	}
	r := got[0]
	if !r.OK || r.Error != "" || r.Kind != store.ProbeKindRelayEntry || r.Target != addr || r.SNI != "mask.example.com" ||
		r.RelayCode != "pr2" || r.ServerNo != 2 || r.ID != "ep1" || r.At.IsZero() || r.Ms < 0 {
		t.Fatalf("проба: %+v", r)
	}
	if sni() != "mask.example.com" {
		t.Fatalf("SNI рукопожатия: %q", sni())
	}
}

// R10.2: закрытый порт - провал после двух попыток, ошибка TCP.
func TestProbes_R10_2_ClosedPortFailsAfterTwoAttempts(t *testing.T) {
	var dials atomic.Int32
	p := &ExitProber{TelegramDCs: []string{}, Dial: countingDial(&dials), Timeout: time.Second}
	r := p.Run(context.Background(), []store.ExitProbe{probeFor(t, closedAddr(t), "x.example.com")})[0]
	if r.OK || !strings.HasPrefix(r.Error, "TCP:") {
		t.Fatalf("ждали провал TCP: %+v", r)
	}
	if dials.Load() != 2 {
		t.Fatalf("ждали 2 попытки, было %d", dials.Load())
	}
}

// timeoutDial: первые fail открытий TCP - таймаут (потерян SYN-ACK), дальше - настоящий dial.
func timeoutDial(n *atomic.Int32, fail int32) func(ctx context.Context, network, addr string) (net.Conn, error) {
	d := &net.Dialer{}
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		if n.Add(1) <= fail {
			return nil, &net.OpError{Op: "dial", Net: network, Err: os.ErrDeadlineExceeded}
		}
		return d.DialContext(ctx, network, addr)
	}
}

// 08.12.2026: путь ps8 -> VK терял ~60% SYN-ACK, обе попытки по таймауту проваливались,
// вход релея «мигал». Таймаут открытия TCP - повтор до TimeoutAttempts (по умолчанию 4).
func TestProbes_DialTimeoutRetriedUpToFour(t *testing.T) {
	addr, _ := tlsEntry(t)
	var dials atomic.Int32
	p := &ExitProber{TelegramDCs: []string{}, Dial: timeoutDial(&dials, 3)}
	r := p.Run(context.Background(), []store.ExitProbe{probeFor(t, addr, "x.example.com")})[0]
	if !r.OK || dials.Load() != 4 {
		t.Fatalf("ждали успех с 4-й попытки после трёх таймаутов: %+v, попыток %d", r, dials.Load())
	}
}

// Таймаут на всех попытках - провал после TimeoutAttempts с ошибкой TCP.
func TestProbes_DialTimeoutFailsAfterFour(t *testing.T) {
	var dials atomic.Int32
	p := &ExitProber{TelegramDCs: []string{}, Dial: timeoutDial(&dials, 100)}
	r := p.Run(context.Background(), []store.ExitProbe{probeFor(t, closedAddr(t), "x.example.com")})[0]
	if r.OK || !strings.HasPrefix(r.Error, "TCP:") || !strings.Contains(r.Error, "timeout") {
		t.Fatalf("ждали провал TCP по таймауту: %+v", r)
	}
	if dials.Load() != 4 {
		t.Fatalf("ждали 4 попытки, было %d", dials.Load())
	}
}

// R10.2: порт отвечает, но не TLS - провал рукопожатия.
func TestProbes_R10_2_NotTLSFails(t *testing.T) {
	p := &ExitProber{TelegramDCs: []string{}, Timeout: time.Second}
	r := p.Run(context.Background(), []store.ExitProbe{probeFor(t, plainTCP(t), "x.example.com")})[0]
	if r.OK || !strings.HasPrefix(r.Error, "TLS:") {
		t.Fatalf("ждали провал TLS: %+v", r)
	}
}

// R10.2: ошибка резолва - провал с понятной ошибкой.
func TestProbes_R10_2_DNSErrorReadable(t *testing.T) {
	p := &ExitProber{TelegramDCs: []string{}, Dial: func(context.Context, string, string) (net.Conn, error) {
		return nil, &net.OpError{Op: "dial", Err: &net.DNSError{Err: "no such host", Name: "entry.example.com", IsNotFound: true}}
	}}
	e := store.ExitProbe{ID: "ep9", Name: "pr2-web", Kind: store.ProbeKindRelayEntry, RelayCode: "pr2", Host: "entry.example.com", Port: 443, SNI: "entry.example.com"}
	r := p.Run(context.Background(), []store.ExitProbe{e})[0]
	if r.OK || r.Error != "резолв entry.example.com: no such host" || r.Target != "entry.example.com:443" {
		t.Fatalf("ошибка резолва: %+v", r)
	}
}

// R10.2: Telegram - успех, если доступен хотя бы один DC; недоступные перечислены.
func TestProbes_R10_2_TelegramAnyDC(t *testing.T) {
	up, down := plainTCP(t), closedAddr(t)
	p := &ExitProber{TelegramDCs: []string{down, up}}
	got := p.Run(context.Background(), nil)
	if len(got) != 1 || got[0].Kind != store.ProbeKindTelegram || got[0].ID != store.ProbeIDTelegram {
		t.Fatalf("ждали одну пробу Telegram: %+v", got)
	}
	if !got[0].OK || !strings.Contains(got[0].Error, "недоступны 1 из 2 DC: "+down) {
		t.Fatalf("один DC доступен: %+v", got[0])
	}
	var dials atomic.Int32
	p = &ExitProber{TelegramDCs: []string{closedAddr(t), closedAddr(t)}, Dial: countingDial(&dials)}
	r := p.Run(context.Background(), nil)[0]
	if r.OK || !strings.HasPrefix(r.Error, "ни один DC Telegram не доступен") || dials.Load() != 4 {
		t.Fatalf("все DC недоступны - провал после второй попытки: %+v dials=%d", r, dials.Load())
	}
}

func TestParseTelegramDCs(t *testing.T) {
	if v, err := ParseTelegramDCs(""); err != nil || v != nil {
		t.Fatalf("пусто - по умолчанию: %v %v", v, err)
	}
	if v, err := ParseTelegramDCs("none"); err != nil || v == nil || len(v) != 0 {
		t.Fatalf("none - выключено: %v %v", v, err)
	}
	if v, err := ParseTelegramDCs("1.2.3.4:443, 5.6.7.8:80"); err != nil || len(v) != 2 || v[1] != "5.6.7.8:80" {
		t.Fatalf("список: %v %v", v, err)
	}
	for _, bad := range []string{"1.2.3.4", "1.2.3.4:0", ":443", "host:port"} {
		if _, err := ParseTelegramDCs(bad); err == nil {
			t.Fatalf("%q - ошибка", bad)
		}
	}
}

// probesMaster - мастер с GET /v1/probes (kind, пробы или код ответа) и POST /v1/runtime.
type probesMaster struct {
	mu        sync.Mutex
	status    int
	html      bool
	kind      string
	probes    []store.ExitProbe
	gets      int
	reports   []map[string]json.RawMessage
	lastQuery string
}

func (m *probesMaster) handler(w http.ResponseWriter, r *http.Request) {
	m.mu.Lock()
	defer m.mu.Unlock()
	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/v1/probes":
		m.gets++
		m.lastQuery = r.URL.RawQuery
		if m.html {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write([]byte("<!doctype html>"))
			return
		}
		if m.status != 0 {
			w.WriteHeader(m.status)
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_ = json.NewEncoder(w).Encode(map[string]any{"target": "ps2", "kind": m.kind, "probes": m.probes})
	case r.Method == http.MethodPost && r.URL.Path == "/v1/runtime":
		var rep map[string]json.RawMessage
		_ = json.NewDecoder(r.Body).Decode(&rep)
		m.reports = append(m.reports, rep)
		w.WriteHeader(http.StatusNoContent)
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

func probesAgent(t *testing.T, m *probesMaster, dcs []string) *Agent {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(m.handler))
	t.Cleanup(srv.Close)
	c, _, _, _ := newCollector(t, "http://127.0.0.1:1", "http://127.0.0.1:1")
	c.Telemt, c.Mtg = false, false
	a, err := New(Config{MasterURLs: []string{srv.URL}, Token: "tok", Target: "ps2", Mode: ModeCompare,
		Runtime: c, RuntimeEvery: time.Minute, Probes: &ExitProber{TelegramDCs: dcs}, Log: discardLog()})
	if err != nil {
		t.Fatal(err)
	}
	return a
}

// R10.2: выход получает пробы у мастера и шлёт результаты в runtime-отчёте.
func TestSendRuntime_R10_2_ExitProbesInReport(t *testing.T) {
	addr, _ := tlsEntry(t)
	m := &probesMaster{kind: "exit", probes: []store.ExitProbe{probeFor(t, addr, "mask.example.com")}}
	a := probesAgent(t, m, []string{plainTCP(t)})
	if err := a.SendRuntime(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(m.reports) != 1 || m.lastQuery != "target=ps2" {
		t.Fatalf("отчёты: %d, запрос проб: %q", len(m.reports), m.lastQuery)
	}
	var probes []store.ProbeResult
	if err := json.Unmarshal(m.reports[0]["probes"], &probes); err != nil {
		t.Fatalf("поле probes: %v (%s)", err, m.reports[0]["probes"])
	}
	if len(probes) != 2 || probes[0].ID != "ep1" || !probes[0].OK || probes[1].Kind != store.ProbeKindTelegram || !probes[1].OK {
		t.Fatalf("пробы в отчёте: %+v", probes)
	}
}

// R10.2: релей (kind = relay) ничего не проверяет - поля probes нет.
func TestSendRuntime_R10_2_RelayNoProbes(t *testing.T) {
	m := &probesMaster{kind: "relay", probes: []store.ExitProbe{}}
	a := probesAgent(t, m, []string{plainTCP(t)})
	if err := a.SendRuntime(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, ok := m.reports[0]["probes"]; ok || m.gets != 1 {
		t.Fatalf("у релея поля probes нет: %s, запросов проб %d", m.reports[0]["probes"], m.gets)
	}
}

// R10.7: старый мастер (404 или страница панели 200 text/html на неизвестный
// /v1/...) - проб нет, отчёт уходит, повторный запрос - не раньше паузы.
func TestSendRuntime_R10_7_OldMasterNoProbes(t *testing.T) {
	t.Run("404", func(t *testing.T) { oldMasterNoProbes(t, &probesMaster{status: http.StatusNotFound}) })
	t.Run("html", func(t *testing.T) { oldMasterNoProbes(t, &probesMaster{html: true}) })
}

func oldMasterNoProbes(t *testing.T, m *probesMaster) {
	a := probesAgent(t, m, nil)
	for range 2 {
		if err := a.SendRuntime(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if len(m.reports) != 2 || m.gets != 1 {
		t.Fatalf("отчётов %d, запросов проб %d (ждали 2 и 1)", len(m.reports), m.gets)
	}
	if _, ok := m.reports[1]["probes"]; ok {
		t.Fatal("без проб у мастера поля probes нет")
	}
}

// R10.2: мастер временно отвечает сбоем - выполняется прошлый список.
func TestSendRuntime_R10_2_MasterErrorUsesLastList(t *testing.T) {
	addr, _ := tlsEntry(t)
	m := &probesMaster{kind: "exit", probes: []store.ExitProbe{probeFor(t, addr, "mask.example.com")}}
	a := probesAgent(t, m, []string{})
	if err := a.SendRuntime(context.Background()); err != nil {
		t.Fatal(err)
	}
	m.mu.Lock()
	m.status = http.StatusServiceUnavailable
	m.mu.Unlock()
	if err := a.SendRuntime(context.Background()); err != nil {
		t.Fatal(err)
	}
	var probes []store.ProbeResult
	_ = json.Unmarshal(m.reports[1]["probes"], &probes)
	if len(probes) != 1 || probes[0].ID != "ep1" {
		t.Fatalf("ждали прошлый список: %+v", probes)
	}
}
