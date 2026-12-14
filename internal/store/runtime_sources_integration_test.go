//go:build integration

package store

import (
	"context"
	"strings"
	"testing"
	"time"
)

// Процессы машины (основной, WEB, входы через релей) доходят до сводки: бот по ним
// видит, что часть не ответила и число неполное.
func TestIntegration_ConnectionsSummary_Sources(t *testing.T) {
	st := setupAll(t)
	defer st.Close()
	ctx := context.Background()
	seedTargets(t, st, telemtTarget("ps1", "exit"), telemtTarget("ps2", "exit"))
	rep := telemtRep("ps1", RuntimeUser{Key: "a_1", Connections: 5})
	rep.Telemt.Sources = []RuntimeSource{
		{Name: "telemt", APIOK: true, Connections: 5, Users: 1},
		{Name: "mtproxy-web", Web: true, Error: "не ответил"},
	}
	if err := st.RecordRuntime(ctx, rep); err != nil {
		t.Fatal(err)
	}
	if err := st.RecordRuntime(ctx, telemtRep("ps2")); err != nil { // старый агент
		t.Fatal(err)
	}
	rows, _, err := st.ConnectionsSummary(ctx, 20, 0)
	if err != nil || len(rows) != 2 {
		t.Fatalf("%+v %v", rows, err)
	}
	if s := rows[0].Sources; len(s) != 2 || s[0].Connections != 5 || s[1].APIOK || !s[1].Web || s[1].Error != "не ответил" {
		t.Fatalf("sources: %+v", s)
	}
	if rows[1].Sources != nil {
		t.Fatalf("старый агент источников не присылал: %+v", rows[1].Sources)
	}
}

// Трафик free_<id> через WEB входит в расход; молчащий WEB-процесс не мешает полноте
// основного, а повтор отчёта ничего не удваивает.
func TestIntegration_TrafficUsage_ExtraProcesses(t *testing.T) {
	st := setupAll(t)
	defer st.Close()
	ctx := context.Background()
	seedTargets(t, st, telemtTarget("ps1", "exit"))
	// Соседние тесты накатывают миграции заново: старая 0016 строк extra: не допускает.
	defer st.pool.Exec(ctx, `TRUNCATE runtime_traffic_counters, runtime_traffic_deltas`) //nolint:errcheck
	base := time.Date(2026, 12, 14, 9, 0, 0, 0, time.UTC)
	report := func(minute int, main int64, extra ...RuntimeTraffic) RuntimeReport {
		at := base.Add(time.Duration(minute) * time.Minute)
		return RuntimeReport{Target: "ps1", ObservedAt: &at, ExtraTraffic: extra, Telemt: &RuntimeTelemt{
			APIOK: true, TrafficGeneration: "systemd:1",
			Users: []RuntimeUser{{Key: "free_7", TrafficSample: true, BytesIn: main}}}}
	}
	web := func(name, generation string, in int64) RuntimeTraffic {
		return RuntimeTraffic{Source: name, Generation: generation,
			Users: []RuntimeUser{{Key: "free_7", TrafficSample: true, BytesIn: in}}}
	}
	for _, rep := range []RuntimeReport{
		report(0, 100, web("mtproxy-web", "g1", 10), web("mtproxy-direct-web", "g1", 1)),
		report(1, 150, web("mtproxy-web", "g1", 30), web("mtproxy-direct-web", "g1", 1)),
		report(1, 150, web("mtproxy-web", "g1", 30)), // повтор
		report(2, 150, web("mtproxy-web", "g2", 7)),  // процесс перезапущен
		report(3, 160), // WEB не ответил
	} {
		if err := st.RecordRuntime(ctx, rep); err != nil {
			t.Fatal(err)
		}
	}
	got, err := st.TrafficUsage(ctx, "free_7", base, base, base.Add(time.Hour), base.Add(3*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	// Основной 160, WEB 30+7, прямой WEB 1.
	if got.TotalBytes != "198" || !got.Complete {
		t.Fatalf("расход с WEB: %+v", got)
	}
}

// Мастер без миграции 0019 не стартует: иначе первый же отчёт с WEB-трафиком
// откатывал бы весь снимок машины.
func TestIntegration_CheckRuntimeSchema_ExtraTraffic(t *testing.T) {
	st := setupAll(t)
	defer st.Close()
	ctx := context.Background()
	if err := st.CheckRuntimeSchema(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := st.pool.Exec(ctx, `ALTER TABLE runtime_traffic_deltas DROP CONSTRAINT runtime_traffic_deltas_product_check,
		ADD CONSTRAINT runtime_traffic_deltas_product_check CHECK (product IN ('telemt', 'mtg', 'mtg_secondary'))`); err != nil {
		t.Fatal(err)
	}
	if err := st.CheckRuntimeSchema(ctx); err == nil || !strings.Contains(err.Error(), "0019") {
		t.Fatalf("ждали подсказку про миграцию 0019, получили %v", err)
	}
}
