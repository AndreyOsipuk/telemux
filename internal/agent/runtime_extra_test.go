package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/AndreyOsipuk/telemux/internal/store"
)

// unitBlock - блок вывода systemctl show одного юнита, как на живой машине.
func unitBlock(id, state, bin, cfg, invocation string) string {
	return fmt.Sprintf("ExecStart={ path=%s ; argv[]=%s run %s ; ignore_errors=no ; pid=1 ; status=0/0 }\nId=%s\nActiveState=%s\nInvocationID=%s\n",
		bin, bin, cfg, id, state, invocation)
}

const inv = "1234567890abcdef1234567890abcdef"

// extraRunner отвечает списком юнитов на запрос mtproxy-*, остальное - как fakeRunner.
type extraRunner struct {
	*fakeRunner
	units string
	err   error
}

func (r *extraRunner) Run(ctx context.Context, name string, args ...string) ([]byte, error) {
	if name == "systemctl" && strings.Contains(strings.Join(args, " "), "mtproxy-*") {
		return []byte(r.units), r.err
	}
	return r.fakeRunner.Run(ctx, name, args...)
}

func hostOf(u string) string { return strings.TrimPrefix(u, "http://") }

// telemtWeb - второй telemt (WEB и входы через релей): свой API и свои метрики.
func telemtWeb(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/users":
			io.WriteString(w, `{"ok":true,"data":[
				{"username":"a_1","current_connections":3,"total_octets":0},
				{"username":"w_9","current_connections":4,"total_octets":0},
				{"username":"free_7","current_connections":0,"total_octets":30}]}`)
		case "/v1/stats/users/active-ips":
			io.WriteString(w, `{"ok":true,"data":[
				{"username":"a_1","active_ips":["1.2.3.4","5.6.7.8"]},
				{"username":"w_9","active_ips":["9.9.9.1"]}]}`)
		case "/metrics":
			io.WriteString(w, "telemt_user_octets_from_client_total{user=\"free_7\"} 10\ntelemt_user_octets_to_client_total{user=\"free_7\"} 20\n")
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func telemtWebConfig(api, metrics string) string {
	return fmt.Sprintf("[server]\nport = 38441\nmetrics_listen = %q\n\n[[server.listeners]]\nip = \"127.0.0.1\"\n\n[server.api] # API\nenabled = true\nlisten = %q\n\n[web]\nlisten = \"127.0.0.1:18081\"\n", metrics, api)
}

// Инцидент 14.12.2026: WEB и входы через релей обслуживает отдельный telemt, агент
// читал только основной - С1 и С3 выглядели пустыми при живых людях.
func TestRuntimeExtra_TelemtWebProcessIsCounted(t *testing.T) {
	c, fr, ffs, _ := newCollector(t, telemtAPI(t, nil).URL, mtgServer(t, mtgStatsNew).URL)
	web := telemtWeb(t)
	ffs.set("/etc/mtproxy-web/config.toml", telemtWebConfig(hostOf(web.URL), hostOf(web.URL)))
	c.Runner = &extraRunner{fakeRunner: fr, units: strings.Join([]string{
		unitBlock("mtproxy-web.service", "active", "/usr/local/bin/telemt", "/etc/mtproxy-web/config.toml", inv),
		unitBlock("mtproxy-web-cover-test.service", "failed", "/usr/local/bin/telemt", "/etc/none.toml", inv),
		unitBlock("mtproxy-back-pr1.service", "active", "/usr/bin/ssh", "/etc/x.toml", inv),
	}, "\n")}
	rep := c.Collect(context.Background(), time.Minute)
	tm := rep.Telemt
	// Основной: a_1=2, c_3=5. WEB: a_1=3, w_9=4. Один человек в двух процессах - одна строка.
	if tm.ConnectionsTotal != 14 || len(tm.Users) != 3 {
		t.Fatalf("total=%d users=%+v", tm.ConnectionsTotal, tm.Users)
	}
	if u := tm.Users[0]; u.Key != "a_1" || u.Connections != 5 || strings.Join(u.ActiveIPs, ",") != "1.2.3.4,5.6.7.8" {
		t.Fatalf("a_1: %+v", u)
	}
	if len(tm.Sources) != 2 || tm.Sources[0].Name != "telemt" || tm.Sources[0].Connections != 7 || tm.Sources[0].Users != 2 ||
		tm.Sources[1].Name != "mtproxy-web" || !tm.Sources[1].APIOK || !tm.Sources[1].Web || tm.Sources[0].Web || tm.Sources[1].Connections != 7 || tm.Sources[1].Users != 2 {
		t.Fatalf("sources: %+v", tm.Sources)
	}
	// Трафик бесплатных WEB-процесса - отдельным источником со своим поколением.
	if len(rep.ExtraTraffic) != 1 {
		t.Fatalf("extra_traffic: %+v", rep.ExtraTraffic)
	}
	x := rep.ExtraTraffic[0]
	if x.Source != "mtproxy-web" || x.Generation != "systemd:"+inv || len(x.Users) != 1 ||
		x.Users[0].Key != "free_7" || x.Users[0].BytesIn != 10 || x.Users[0].BytesOut != 20 || !x.Users[0].TrafficSample {
		t.Fatalf("трафик WEB: %+v", x)
	}
	for _, u := range tm.Users {
		if u.Key == "free_7" {
			t.Fatal("счётчики WEB не должны смешиваться с основным процессом")
		}
	}
}

func mtgConfig(api string) string {
	return fmt.Sprintf("bind-to = \"127.0.0.1:18766\"\napi-bind-to = %q\n\n[web]\nbind-to = \"127.0.0.1:18086\"\n\n[secrets]\na = \"x\"\n", api)
}

func TestRuntimeExtra_MtgProcessesMerged(t *testing.T) {
	main := mtgServer(t, mtgStatsNew)
	alias := mtgServer(t, `{"started_at":"2026-12-14T10:00:00Z","total_connections":4,"users":{
		"vasya_1":{"connections":1,"bytes_in":1,"bytes_out":2,"active_ips":["203.0.113.15"]},
		"new_5":{"connections":3,"bytes_in":0,"bytes_out":0},
		"free_7":{"connections":0,"bytes_in":5,"bytes_out":6}}}`)
	second := mtgServer(t, `{"started_at":"2026-12-14T09:00:00Z","total_connections":2,"users":{"relay_6":{"connections":2}}}`)
	c, fr, ffs, _ := newCollector(t, "", main.URL+"/stats")
	c.Telemt = false
	c.MtgSecondaryStatsURL = second.URL + "/stats"
	ffs.set("/etc/mtproxy-web-alias/pr6-web.toml", mtgConfig(hostOf(alias.URL)))
	ffs.set("/etc/mtg-multi/telemux-relay.toml", mtgConfig(hostOf(second.URL)))
	c.Runner = &extraRunner{fakeRunner: fr, units: unitBlock("mtproxy-web-alias@pr6-web.service", "active", "/usr/local/bin/mtg-multi-webretry", "/etc/mtproxy-web-alias/pr6-web.toml", inv) + "\n" +
		unitBlock("mtproxy-native-secondary.service", "active", "/usr/local/bin/mtg-multi", "/etc/mtg-multi/telemux-relay.toml", inv)}
	rep := c.Collect(context.Background(), time.Minute)
	m := rep.Mtg
	if m.ConnectionsTotal != 7+4+2 || len(m.Users) != 4 || len(m.Sources) != 3 {
		t.Fatalf("mtg: total=%d users=%+v sources=%+v", m.ConnectionsTotal, m.Users, m.Sources)
	}
	// Второй mtg уже ведётся как mtg_secondary: его трафик вторым источником не идёт.
	if len(rep.ExtraTraffic) != 1 || rep.ExtraTraffic[0].Source != "mtproxy-web-alias@pr6-web" {
		t.Fatalf("extra_traffic: %+v", rep.ExtraTraffic)
	}
	if rep.MtgSecondary == nil || len(rep.MtgSecondary.Users) != 1 {
		t.Fatalf("mtg_secondary не тронут: %+v", rep.MtgSecondary)
	}
}

// Процесс не ответил или список юнитов не получен: основное число остаётся, но видно, что данные неполные.
func TestRuntimeExtra_FailureIsVisible(t *testing.T) {
	c, fr, ffs, _ := newCollector(t, telemtAPI(t, nil).URL, "")
	c.Mtg = false
	ffs.set("/etc/mtproxy-web/config.toml", telemtWebConfig("127.0.0.1:1", "127.0.0.1:1"))
	r := &extraRunner{fakeRunner: fr, units: unitBlock("mtproxy-web.service", "active", "/usr/local/bin/telemt", "/etc/mtproxy-web/config.toml", inv)}
	c.Runner = r
	tm := c.Collect(context.Background(), time.Minute).Telemt
	if !tm.APIOK || tm.ConnectionsTotal != 7 || len(tm.Sources) != 2 || tm.Sources[1].APIOK || tm.Sources[1].Error == "" {
		t.Fatalf("сбой WEB: %+v", tm)
	}
	r.err = fmt.Errorf("systemctl упал")
	tm = c.Collect(context.Background(), time.Minute).Telemt
	if !tm.APIOK || tm.ConnectionsTotal != 7 || len(tm.Sources) != 2 || tm.Sources[1].APIOK {
		t.Fatalf("сбой systemctl: %+v", tm)
	}
}

// Адрес API берётся только локальный: чужой конфиг не должен увести агента на другую машину.
func TestRuntimeExtra_OnlyLoopback(t *testing.T) {
	for in, want := range map[string]string{
		"127.0.0.1:39091": "http://127.0.0.1:39091", "0.0.0.0:9091": "http://127.0.0.1:9091",
		"[::1]:9091": "http://[::1]:9091", "8.8.8.8:80": "", "": "", "abc": "",
	} {
		if got := localURL(in); got != want {
			t.Fatalf("%q: ждали %q, получили %q", in, want, got)
		}
	}
}

func TestRuntimeExtra_TrimmedReportKeepsTraffic(t *testing.T) {
	rep := store.RuntimeReport{
		Telemt: &store.RuntimeTelemt{Users: []store.RuntimeUser{{Key: strings.Repeat("x", 3000), Connections: 1}}},
		ExtraTraffic: []store.RuntimeTraffic{{Source: "mtproxy-web", Generation: "g", Users: []store.RuntimeUser{
			{Key: "free_7", TrafficSample: true, BytesIn: 77}}}},
	}
	body, err := encodeRuntime(rep, 1500)
	if err != nil {
		t.Fatal(err)
	}
	var got store.RuntimeReport
	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatal(err)
	}
	if len(got.ExtraTraffic) != 1 || got.ExtraTraffic[0].Users[0].BytesIn != 77 {
		t.Fatalf("после урезания: %+v", got.ExtraTraffic)
	}
}

// telemt 3.5.17 пишет «User X exceeded connection limit» - раньше такие строки не считались вовсе.
func TestClassifyLogLine_TelemtConnectionLimit(t *testing.T) {
	kind, _, ok := ClassifyLogLine(`WARN telemt::maestro::listeners::accept: Connection closed with error peer=1.2.3.4:5 error=User a_1 exceeded connection limit`)
	if !ok || kind != "limit" {
		t.Fatalf("kind=%q ok=%v", kind, ok)
	}
	if _, key, _ := ClassifyLogLine(`error=User a_1 exceeded connection limit`); key != "a_1" {
		t.Fatalf("ключ пользователя: %q", key)
	}
}
