package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/getkin/kin-openapi/openapi3filter"

	"github.com/AndreyOsipuk/telemux/internal/store"
	syncpkg "github.com/AndreyOsipuk/telemux/internal/sync"
)

// probeAgents - fakeAgents с пробами выходов (store.Store реализует ExitProbes).
type probeAgents struct {
	*fakeAgents
	kinds  map[string]string
	probes map[string][]store.ExitProbe
	err    error
}

func (p *probeAgents) ExitProbes(_ context.Context, code string) (string, []store.ExitProbe, error) {
	if p.err != nil {
		return "", nil, p.err
	}
	kind, ok := p.kinds[code]
	if !ok {
		return "", nil, store.ErrUnknownTarget
	}
	return kind, p.probes[code], nil
}

func probesServer(inRecovery bool) (*Server, *probeAgents) {
	fu := newFakeUsers(0)
	fr := &fakeRevisions{users: fu, status: map[int64][]store.TargetStatus{}}
	fa := &fakeAgents{rev: fr, tokens: map[string]string{pr2Token: "pr2", "token-ps2": "ps2"}, disabled: map[string]bool{}}
	pa := &probeAgents{fakeAgents: fa, kinds: map[string]string{"pr2": "relay", "ps2": "exit"},
		probes: map[string][]store.ExitProbe{"ps2": {{ID: "ep7", Name: "pr2-ee", Kind: store.ProbeKindRelayEntry,
			RelayCode: "pr2", ServerNo: 2, Protocol: "ee", Host: "entry.example.com", Port: 443, SNI: "mask.example.com"}}}}
	s := New(Deps{
		Store: fakeStore{inRecovery: inRecovery}, Users: fu, Revisions: fr, Agents: pa, Node: &fakeNode{},
		Version: "v1", SyncOpts: syncpkg.Options{Mode: syncpkg.Shadow},
		BotToken: botToken, DefaultMaxConns: 50, DesiredPollInterval: 20 * time.Millisecond,
	})
	return s, pa
}

// R10.1: выход получает свои пробы, релей - kind relay и пустой список; работает
// и на реплике (только чтение).
func TestProbes_R10_1_ListForExit(t *testing.T) {
	for _, replica := range []bool{false, true} {
		s, _ := probesServer(replica)
		rec := do(s, "GET", "/v1/probes?target=ps2", "token-ps2", "")
		if rec.Code != http.StatusOK || !strings.Contains(rec.Header().Get("Content-Type"), "json") {
			t.Fatalf("реплика=%v: ждали 200 JSON, получили %d: %s", replica, rec.Code, rec.Body.String())
		}
		var body probesBody
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if body.Target != "ps2" || body.Kind != "exit" || len(body.Probes) != 1 || body.Probes[0].SNI != "mask.example.com" {
			t.Fatalf("пробы выхода: %+v", body)
		}
	}
	s, _ := probesServer(false)
	rec := do(s, "GET", "/v1/probes?target=pr2", pr2Token, "")
	if rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != `{"target":"pr2","kind":"relay","probes":[]}` {
		t.Fatalf("релей: %d %s", rec.Code, rec.Body.String())
	}
}

// R10.1: токен и target - как у /v1/desired; выключенная машина - пустой список.
func TestProbes_R10_1_AuthTargetDisabled(t *testing.T) {
	s, pa := probesServer(false)
	if rec := do(s, "GET", "/v1/probes?target=ps2", "", ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("без токена - 401, получили %d", rec.Code)
	}
	if rec := do(s, "GET", "/v1/probes?target=ps2", pr2Token, ""); rec.Code != http.StatusForbidden {
		t.Fatalf("чужая машина - 403, получили %d", rec.Code)
	}
	pa.disabled["ps2"] = true
	rec := do(s, "GET", "/v1/probes?target=ps2", "token-ps2", "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"probes":[]`) {
		t.Fatalf("выключенная машина - пустой список: %d %s", rec.Code, rec.Body.String())
	}
	pa.err = errors.New("база легла")
	if rec := do(s, "GET", "/v1/probes?target=ps2", "token-ps2", ""); rec.Code < 500 {
		t.Fatalf("сбой базы - 5xx, получили %d", rec.Code)
	}
}

// R10.7: хранилище без проб (или старый мастер) - честный 404 JSON, а не страница
// панели: агент так узнаёт, что проверять нечего.
func TestProbes_R10_7_NoListerNotFound(t *testing.T) {
	s, _, _ := agentServer(false)
	rec := do(s, "GET", "/v1/probes?target=pr2", pr2Token, "")
	if rec.Code != http.StatusNotFound || strings.Contains(rec.Header().Get("Content-Type"), "html") {
		t.Fatalf("ждали 404 не HTML, получили %d %q", rec.Code, rec.Header().Get("Content-Type"))
	}
}

func probesReport(probes string) string {
	return `{"target":"ps2","host":{"cpu_pct":1},"telemt":null,"mtg":null,"log_errors":null,"probes":` + probes + `}`
}

// R10.3: пробы в runtime-отчёте принимаются и уходят в хранилище; мусор - 400 probes_invalid.
func TestRuntime_R10_3_ProbesValidated(t *testing.T) {
	s, pa := probesServer(false)
	at := time.Now().UTC().Format(time.RFC3339)
	good := fmt.Sprintf(`[{"id":"ep7","name":"pr2-ee","kind":"relay_entry","target":"entry.example.com:443","sni":"mask.example.com",
		"relay_code":"pr2","server_no":2,"ok":false,"error":"TCP: refused","ms":12,"at":%q},
		{"id":"telegram","name":"telegram","kind":"telegram","target":"149.154.175.50:443","ok":true,"error":"","ms":30,"at":%q}]`, at, at)
	if rec := do(s, "POST", "/v1/runtime", "token-ps2", probesReport(good)); rec.Code != http.StatusNoContent {
		t.Fatalf("ждали 204, получили %d: %s", rec.Code, rec.Body.String())
	}
	if len(pa.runtime) != 1 || len(pa.runtime[0].Probes) != 2 || pa.runtime[0].Probes[0].RelayCode != "pr2" {
		t.Fatalf("пробы не сохранены: %+v", pa.runtime)
	}
	future := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	for name, bad := range map[string]string{
		"без id":         fmt.Sprintf(`[{"id":"","kind":"telegram","at":%q}]`, at),
		"повтор":         fmt.Sprintf(`[{"id":"a","kind":"telegram","at":%q},{"id":"a","kind":"telegram","at":%q}]`, at, at),
		"вид":            fmt.Sprintf(`[{"id":"a","kind":"ping","at":%q}]`, at),
		"вход без релея": fmt.Sprintf(`[{"id":"a","kind":"relay_entry","at":%q}]`, at),
		"время":          fmt.Sprintf(`[{"id":"a","kind":"telegram","at":%q}]`, future),
		"без времени":    `[{"id":"a","kind":"telegram"}]`,
		"ms":             fmt.Sprintf(`[{"id":"a","kind":"telegram","ms":-1,"at":%q}]`, at),
		"ошибка":         fmt.Sprintf(`[{"id":"a","kind":"telegram","error":%q,"at":%q}]`, strings.Repeat("x", 1025), at),
	} {
		rec := do(s, "POST", "/v1/runtime", "token-ps2", probesReport(bad))
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "probes_invalid") {
			t.Fatalf("%s: ждали 400 probes_invalid, получили %d: %s", name, rec.Code, rec.Body.String())
		}
	}
	many := make([]string, store.MaxExitProbes+2)
	for i := range many {
		many[i] = fmt.Sprintf(`{"id":"e%d","kind":"telegram","at":%q}`, i, at)
	}
	if rec := do(s, "POST", "/v1/runtime", "token-ps2", probesReport("["+strings.Join(many, ",")+"]")); rec.Code != http.StatusBadRequest {
		t.Fatalf("слишком много проб - 400, получили %d", rec.Code)
	}
	// Отчёт без поля probes (старый агент) принимается как раньше.
	if rec := do(s, "POST", "/v1/runtime", "token-ps2", `{"target":"ps2","host":{"cpu_pct":1}}`); rec.Code != http.StatusNoContent {
		t.Fatalf("старый агент: %d", rec.Code)
	}
}

// R10.5: GET /v1/probes, машины с пробами и пары со сводкой входов - по спеке.
func TestContract_R10_Probes(t *testing.T) {
	_, router := loadSpec(t)
	s, pa := probesServer(false)
	at := time.Now().UTC()
	probes := []store.ProbeResult{
		{ID: "ep7", Name: "pr2-ee", Kind: store.ProbeKindRelayEntry, Target: "entry.example.com:443", SNI: "mask.example.com",
			RelayCode: "pr2", ServerNo: 2, Error: "TCP: refused", Ms: 5, At: at},
		{ID: "telegram", Name: "telegram", Kind: store.ProbeKindTelegram, Target: "149.154.175.50:443", OK: true, Ms: 30, At: at},
	}
	exit := store.Machine{Code: "ps2", Kind: "exit", Enabled: true, Resources: []string{}, Checks: []store.ObservedCheck{},
		Observed: []store.MachineResource{}, Probes: probes}
	relay := store.Machine{Code: "pr2", Kind: "relay", Enabled: true, Resources: []string{}, Checks: []store.ObservedCheck{},
		Observed: []store.MachineResource{}}
	pa.machines = []store.Machine{relay, exit}
	pa.pairs = []store.Pair{{Relay: &store.PairMachine{Machine: relay, Status: "ok", Desired: []store.DesiredRevision{}},
		Exits:       []store.PairMachine{{Machine: exit, Status: "ok", Desired: []store.DesiredRevision{}, RelayStatus: store.RelayStatusOK}},
		Status:      store.PairStatusOK,
		EntryChecks: []store.EntryCheck{{Exit: "ps2", OK: 0, Total: 1, Failed: []string{"pr2-ee"}, At: &at}}}}
	check := func(path, token string, want int) {
		t.Helper()
		req := httptest.NewRequest("GET", path, nil)
		req.Header.Set("Authorization", "Bearer "+token)
		route, params, err := router.FindRoute(req)
		if err != nil {
			t.Fatalf("GET %s нет в спеке: %v", path, err)
		}
		rec := httptest.NewRecorder()
		s.Handler().ServeHTTP(rec, req)
		if rec.Code != want {
			t.Fatalf("GET %s: ждали %d, получили %d: %s", path, want, rec.Code, rec.Body.String())
		}
		in := &openapi3filter.RequestValidationInput{Request: req, PathParams: params, Route: route,
			Options: &openapi3filter.Options{AuthenticationFunc: openapi3filter.NoopAuthenticationFunc}}
		res := rec.Result()
		if err := openapi3filter.ValidateResponse(context.Background(), &openapi3filter.ResponseValidationInput{
			RequestValidationInput: in, Status: res.StatusCode, Header: res.Header,
			Body: io.NopCloser(bytes.NewReader(rec.Body.Bytes())),
		}); err != nil {
			t.Fatalf("GET %s %d не соответствует спеке: %v\nтело: %s", path, rec.Code, err, rec.Body.String())
		}
		if want == http.StatusOK && strings.HasPrefix(path, "/api/v1/") && !strings.Contains(rec.Body.String(), `"probes":[`) {
			t.Fatalf("GET %s: нет поля probes: %s", path, rec.Body.String())
		}
	}
	check("/v1/probes?target=ps2", "token-ps2", http.StatusOK)
	check("/v1/probes?target=pr2", "token-ps2", http.StatusForbidden)
	check("/api/v1/machines", botToken, http.StatusOK)
	check("/api/v1/pairs", botToken, http.StatusOK)
}
