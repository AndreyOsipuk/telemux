package store

import (
	"testing"
	"time"
)

// Сводка сравнения: not_assigned - не расхождение; назначенный с equal=false -
// расхождение; назначенных нет - «не ведётся telemux». Случаи - как в проде.
func TestNewRenderSummary(t *testing.T) {
	at := time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)
	cases := []struct {
		name                         string
		total, notAssigned, ok, errs int
		status                       string
		equal                        bool
		errors                       int
	}{
		// Сервер 1: ps1 и pr1 - telemt.config не назначен (конфиг кладёт бот).
		{"всё не назначено", 2, 2, 0, 2, RenderStatusUnmanaged, false, 0},
		// Сервер 5: pr1 не назначен, ps5 назначен, sha не совпал.
		{"назначенный не совпал", 2, 1, 0, 1, RenderStatusDiffers, false, 0},
		// Сервер 7: aeza2 не назначен, ps7 совпал.
		{"назначенный совпал, релей не назначен", 2, 1, 1, 1, RenderStatusEqual, true, 0},
		// Сервер 6: единственный назначенный совпал.
		{"всё совпало", 1, 0, 1, 0, RenderStatusEqual, true, 0},
		// Назначенный не собрался (например, нет адреса).
		{"ошибка сборки назначенного", 2, 1, 0, 2, RenderStatusDiffers, false, 1},
		{"строк нет", 0, 0, 0, 0, RenderStatusUnmanaged, false, 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := NewRenderSummary(c.total, c.notAssigned, c.ok, c.errs, &at)
			if got.Status != c.status || got.Equal != c.equal || got.Errors != c.errors ||
				got.Rows != c.total || got.NotAssigned != c.notAssigned || got.RenderedAt != &at {
				t.Fatalf("%+v", got)
			}
		})
	}
}

// Релей без назначенного ресурса выпадает из плана, машина за рубежом - никогда.
func TestDropUnassignedRelay(t *testing.T) {
	jobs := []RenderJob{
		{Target: "ps1", Kind: "exit", Resource: ResourceTelemtConfig},
		{Target: "pr1", Kind: "relay", Resource: ResourceTelemtConfig},
		{Target: "pr1", Kind: "relay", Resource: ResourceMtgSecondaryConfig},
	}
	assigned := map[string]bool{"pr1/" + ResourceMtgSecondaryConfig: true}
	got := DropUnassignedRelay(jobs, func(target, resource string) bool { return assigned[target+"/"+resource] })
	if len(got) != 2 || got[0].Target != "ps1" || got[1].Resource != ResourceMtgSecondaryConfig {
		t.Fatalf("%+v", got)
	}
	if len(jobs) != 3 || jobs[1].Resource != ResourceTelemtConfig {
		t.Fatalf("исходный план изменён: %+v", jobs)
	}
}
