//go:build integration

package store

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"
)

// seedProbeServers - серверы и точки входа для выбора проб выхода ps2 (R10.1).
func seedProbeServers(t *testing.T, st *Store) {
	t.Helper()
	ctx := context.Background()
	if _, err := st.pool.Exec(ctx,
		`INSERT INTO servers (no, name, engine, relay_code, node_code, state) VALUES
		   (2, 's2', 'telemt', 'pr2', 'ps2', 'active'),
		   (3, 's3', 'telemt', 'pr1', 'ps2', 'maintenance'),
		   (4, 's4', 'telemt', 'pr1', 'ps2', 'test'),
		   (5, 's5', 'telemt', 'pr2', 'ps1', 'active'),
		   (6, 's6', 'telemt', 'pr1', 'ps2', 'disabled')`); err != nil {
		t.Fatal(err)
	}
	if _, err := st.pool.Exec(ctx,
		`INSERT INTO server_endpoints (server_no, protocol, host, port, tls_domain, via_relay, enabled, sort_order) VALUES
		   (2, 'ee',  'pr2.example.net', 8443, 'mask.example.com', true,  true,  1),
		   (2, 'web', 'web.example.net', 8080, '',                 true,  true,  2),
		   (2, 'dd',  'pr2.example.net', 9443, '',                 true,  true,  3),
		   (2, 'ee',  'ps2.example.net', 443,  'mask.example.com', false, true,  4),
		   (2, 'ee',  'off.example.net', 443,  'mask.example.com', true,  false, 5),
		   (3, 'ee',  'pr1.example.net', 443,  'm3.example.com',   true,  true,  1),
		   (4, 'ee',  'pr1.example.net', 4443, 'm4.example.com',   true,  true,  1),
		   (5, 'ee',  'pr2.example.net', 5443, 'm5.example.com',   true,  true,  1),
		   (6, 'ee',  'pr1.example.net', 6443, 'm6.example.com',   true,  true,  1)`); err != nil {
		t.Fatal(err)
	}
}

// R10.1: выход ps2 получает ee и web через релей у своих рабочих серверов; dd,
// прямые, выключенные точки, серверы в maintenance/disabled и чужие серверы - нет.
func TestIntegration_Probes_R10_1_Selection(t *testing.T) {
	st := setupOps(t)
	defer st.Close()
	seedProbeServers(t, st)
	ctx := context.Background()
	kind, list, err := st.ExitProbes(ctx, "ps2")
	if err != nil || kind != "exit" {
		t.Fatalf("ExitProbes: %v %q", err, kind)
	}
	type row struct {
		name, relay, proto, host, sni string
		port, no                      int
	}
	var got []row
	for _, p := range list {
		if p.Kind != ProbeKindRelayEntry || !strings.HasPrefix(p.ID, "ep") {
			t.Fatalf("вид и id пробы: %+v", p)
		}
		got = append(got, row{p.Name, p.RelayCode, p.Protocol, p.Host, p.SNI, p.Port, p.ServerNo})
	}
	want := []row{
		{"pr2-ee", "pr2", "ee", "pr2.example.net", "mask.example.com", 8443, 2},
		{"pr2-web", "pr2", "web", "web.example.net", "web.example.net", 443, 2},
		{"pr1-ee", "pr1", "ee", "pr1.example.net", "m4.example.com", 4443, 4},
	}
	if !slices.Equal(got, want) {
		t.Fatalf("пробы:\n got %+v\nwant %+v", got, want)
	}
	// Выключенный релей - его входы не проверяются.
	if _, err := st.pool.Exec(ctx, `UPDATE targets SET enabled = false WHERE code = 'pr1'`); err != nil {
		t.Fatal(err)
	}
	if _, list, _ := st.ExitProbes(ctx, "ps2"); len(list) != 2 {
		t.Fatalf("без выключенного релея pr1 ждали 2 пробы: %+v", list)
	}
	if kind, list, err := st.ExitProbes(ctx, "pr2"); err != nil || kind != "relay" || list == nil || len(list) != 0 {
		t.Fatalf("релей - вид relay и пустой список: %q %v %v", kind, list, err)
	}
	if _, _, err := st.ExitProbes(ctx, "nope"); err != ErrUnknownTarget {
		t.Fatalf("нет машины - ErrUnknownTarget: %v", err)
	}
}

// probeReport - runtime-отчёт выхода с пробой входа pr2-ee и пробой Telegram.
func probeReport(t *testing.T, st *Store, exit string, at time.Time, entryOK, tgOK bool) {
	t.Helper()
	errText := func(ok bool) string {
		if ok {
			return ""
		}
		return "TCP: connection refused"
	}
	rep := RuntimeReport{Target: exit, ObservedAt: &at, Host: &RuntimeHost{CPUPct: 1}, Probes: []ProbeResult{
		{ID: "ep1", Name: "pr2-ee", Kind: ProbeKindRelayEntry, Target: "pr2.example.net:443", SNI: "mask.example.com",
			RelayCode: "pr2", ServerNo: 2, OK: entryOK, Error: errText(entryOK), Ms: 10, At: at},
		{ID: ProbeIDTelegram, Name: "telegram", Kind: ProbeKindTelegram, Target: "149.154.175.50:443", OK: tgOK, Error: errText(tgOK), At: at},
	}}
	if err := st.RecordRuntime(context.Background(), rep); err != nil {
		t.Fatal(err)
	}
}

func probeFails(t *testing.T, st *Store, exit, probe string) int {
	t.Helper()
	var n int
	if err := st.pool.QueryRow(context.Background(),
		`SELECT fails FROM probe_state WHERE exit = $1 AND probe = $2`, exit, probe).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// R10.3: пробы сохраняются в отчёте машины и в счётчике провалов; повтор того же
// отчёта счётчик не двигает; проба, пропавшая из отчёта, забывается.
func TestIntegration_Probes_R10_3_RecordAndRead(t *testing.T) {
	st := setupOps(t)
	defer st.Close()
	ctx := context.Background()
	at := time.Now().UTC().Truncate(time.Second)
	probeReport(t, st, "ps2", at, false, true)
	probeReport(t, st, "ps2", at, false, true) // повтор того же отчёта
	if n := probeFails(t, st, "ps2", "ep1"); n != 1 {
		t.Fatalf("повтор отчёта не должен двигать счётчик: %d", n)
	}
	probeReport(t, st, "ps2", at.Add(time.Minute), false, true)
	if n := probeFails(t, st, "ps2", "ep1"); n != 2 {
		t.Fatalf("второй провал: %d", n)
	}
	if n := probeFails(t, st, "ps2", ProbeIDTelegram); n != 0 {
		t.Fatalf("Telegram проходит: %d", n)
	}
	list, _, err := st.Machines(ctx, MachineFilter{Kind: "exit"}, 10, 0)
	if err != nil {
		t.Fatal(err)
	}
	var ps2 Machine
	for _, m := range list {
		if m.Code == "ps2" {
			ps2 = m
		}
	}
	if len(ps2.Probes) != 2 || ps2.Probes[0].Name != "pr2-ee" || ps2.Probes[0].OK || !ps2.Probes[1].OK {
		t.Fatalf("пробы в машине: %+v", ps2.Probes)
	}
	pairs := pairsByRelay(t, st)
	ec := pairs["pr2"].EntryChecks
	if len(ec) != 1 || ec[0].Exit != "ps2" || ec[0].OK != 0 || ec[0].Total != 1 || !slices.Equal(ec[0].Failed, []string{"pr2-ee"}) || ec[0].Stale {
		t.Fatalf("сводка входов pr2: %+v", ec)
	}
	if len(pairs["pr1"].EntryChecks) != 0 {
		t.Fatalf("входы pr1 никто не проверяет: %+v", pairs["pr1"].EntryChecks)
	}
	// Отчёт без пробы входа - строка забывается; без поля probes - не трогается.
	at2 := at.Add(2 * time.Minute)
	if err := st.RecordRuntime(ctx, RuntimeReport{Target: "ps2", ObservedAt: &at2, Probes: []ProbeResult{
		{ID: ProbeIDTelegram, Name: "telegram", Kind: ProbeKindTelegram, OK: true, At: at2}}}); err != nil {
		t.Fatal(err)
	}
	at3 := at.Add(3 * time.Minute)
	if err := st.RecordRuntime(ctx, RuntimeReport{Target: "ps2", ObservedAt: &at3}); err != nil {
		t.Fatal(err)
	}
	var rows int
	_ = st.pool.QueryRow(ctx, `SELECT count(*) FROM probe_state WHERE exit = 'ps2'`).Scan(&rows)
	if rows != 1 {
		t.Fatalf("ждали одну строку (telegram): %d", rows)
	}
}

// detectProbes - события проб одного прохода детектора.
func detectProbes(t *testing.T, st *Store) []string {
	t.Helper()
	out := []string{}
	for _, e := range detect(t, st) {
		for _, k := range []string{EventPathDown, EventPathUp, EventTelegramDown, EventTelegramUp} {
			if strings.Contains(e, ":"+k) {
				out = append(out, e)
			}
		}
	}
	return out
}

// R10.6: 1 провал - тишина, 2 подряд - path_down и telegram_down, повтор - тишина,
// успех после тревоги - path_up и telegram_up, успех без тревоги - тишина.
func TestIntegration_Probes_R10_6_Detector(t *testing.T) {
	st := setupOps(t)
	defer st.Close()
	pairsAlive(t, st)
	detect(t, st) // первое наблюдение машин и пар
	at := time.Now().UTC().Add(-time.Hour)
	next := func() time.Time { at = at.Add(time.Minute); return at }

	probeReport(t, st, "ps2", next(), true, true)
	if got := detectProbes(t, st); len(got) != 0 {
		t.Fatalf("успех без тревоги - тишина: %v", got)
	}
	probeReport(t, st, "ps2", next(), false, false)
	if got := detectProbes(t, st); len(got) != 0 {
		t.Fatalf("один провал - тишина: %v", got)
	}
	probeReport(t, st, "ps2", next(), false, false)
	got := detectProbes(t, st)
	if !slices.Equal(got, []string{"pr2:path_down:ps2", "ps2:telegram_down"}) {
		t.Fatalf("два провала подряд - path_down и telegram_down: %v", got)
	}
	if got := detectProbes(t, st); len(got) != 0 {
		t.Fatalf("повтор прохода - тишина: %v", got)
	}
	probeReport(t, st, "ps2", next(), false, false)
	if got := detectProbes(t, st); len(got) != 0 {
		t.Fatalf("третий провал - тишина: %v", got)
	}
	probeReport(t, st, "ps2", next(), true, true)
	if got := detectProbes(t, st); !slices.Equal(got, []string{"pr2:path_up:ps2", "ps2:telegram_up"}) {
		t.Fatalf("успех после тревоги - path_up и telegram_up: %v", got)
	}
	probeReport(t, st, "ps2", next(), true, true)
	if got := detectProbes(t, st); len(got) != 0 {
		t.Fatalf("успех без тревоги - тишина: %v", got)
	}
	// Провал, успех, провал - не два подряд: тишина.
	for _, ok := range []bool{false, true, false} {
		probeReport(t, st, "ps2", next(), ok, true)
		if got := detectProbes(t, st); len(got) != 0 {
			t.Fatalf("провалы не подряд - тишина: %v", got)
		}
	}
	// Текст события - по-русски, с кодами и именем входа.
	evs, _, err := st.MachineEvents(context.Background(), 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	var detail string
	for _, e := range evs {
		if e.Kind == EventPathDown {
			detail = e.Detail
		}
	}
	if !strings.Contains(detail, "вход pr2-ee релея pr2 не проходит с ноды ps2") || !strings.Contains(detail, "connection refused") {
		t.Fatalf("текст path_down: %q", detail)
	}
}

// R10.6: протухшие строки (выход молчит), выключенный релей и плановое окно
// тревог проб не дают.
func TestIntegration_Probes_R10_6_StaleAndDisabledSilent(t *testing.T) {
	st := setupOps(t)
	defer st.Close()
	ctx := context.Background()
	pairsAlive(t, st)
	detect(t, st)
	at := time.Now().UTC().Add(-time.Hour)
	probeReport(t, st, "ps2", at, false, true)
	probeReport(t, st, "ps2", at.Add(time.Minute), false, true)
	if _, err := st.pool.Exec(ctx, `UPDATE probe_state SET seen_at = now() - interval '11 minutes'`); err != nil {
		t.Fatal(err)
	}
	if got := detectProbes(t, st); len(got) != 0 {
		t.Fatalf("протухший отчёт - не path_down: %v", got)
	}
	if _, err := st.pool.Exec(ctx, `UPDATE probe_state SET seen_at = now()`); err != nil {
		t.Fatal(err)
	}
	if _, err := st.pool.Exec(ctx, `UPDATE targets SET enabled = false WHERE code = 'pr2'`); err != nil {
		t.Fatal(err)
	}
	if got := detectProbes(t, st); len(got) != 0 {
		t.Fatalf("выключенный релей - тишина: %v", got)
	}
	if _, err := st.pool.Exec(ctx, `UPDATE targets SET enabled = true WHERE code = 'pr2'`); err != nil {
		t.Fatal(err)
	}
	if got := detectProbes(t, st); !slices.Equal(got, []string{"pr2:path_down:ps2"}) {
		t.Fatalf("после включения релея - path_down: %v", got)
	}
}

// 5.4: миграция 0018 идемпотентна и видна проверке схемы.
func TestIntegration_Probes_MigrationChecked(t *testing.T) {
	st := setupOps(t)
	defer st.Close()
	setupAll(t).Close()
	if err := st.CheckExitProbesSchema(context.Background()); err != nil {
		t.Fatal(err)
	}
}
