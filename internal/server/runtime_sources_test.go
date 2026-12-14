package server

import (
	"strings"
	"testing"
	"time"

	"github.com/AndreyOsipuk/telemux/internal/store"
)

func TestValidateRuntime_SourcesAndExtraTraffic(t *testing.T) {
	now := time.Date(2026, 12, 14, 10, 0, 0, 0, time.UTC)
	sample := []store.RuntimeUser{{Key: "free_7", TrafficSample: true, BytesIn: 1}}
	many := make([]store.RuntimeSource, maxRuntimeSources+1)
	for i := range many {
		many[i].Name = strings.Repeat("x", i+1)
	}
	cases := []struct {
		name    string
		sources []store.RuntimeSource
		traffic []store.RuntimeTraffic
		ok      bool
	}{
		{"обычный", []store.RuntimeSource{{Name: "telemt", APIOK: true}, {Name: "mtproxy-web-alias@pr6-web"}},
			[]store.RuntimeTraffic{{Source: "mtproxy-web", Generation: "g", Users: sample}}, true},
		{"без имени", []store.RuntimeSource{{}}, nil, false},
		{"повтор", []store.RuntimeSource{{Name: "a"}, {Name: "a"}}, nil, false},
		{"отрицательный", []store.RuntimeSource{{Name: "a", Connections: -1}}, nil, false},
		{"много", many, nil, false},
		{"трафик без источника", nil, []store.RuntimeTraffic{{Generation: "g", Users: sample}}, false},
		{"трафик без поколения", nil, []store.RuntimeTraffic{{Source: "a", Users: sample}}, false},
		{"трафик дважды", nil, []store.RuntimeTraffic{{Source: "a", Generation: "g", Users: sample}, {Source: "a", Generation: "g", Users: sample}}, false},
		{"нулевой байт", nil, []store.RuntimeTraffic{{Source: "a\x00", Generation: "g", Users: sample}}, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			rep := store.RuntimeReport{ObservedAt: &now, Telemt: &store.RuntimeTelemt{Sources: c.sources}, ExtraTraffic: c.traffic}
			if err := validateRuntime(rep, now); (err == nil) != c.ok {
				t.Fatalf("ok=%v, получили %v", c.ok, err)
			}
		})
	}
	// Трафик без времени снимка не с чем сравнивать.
	if err := validateRuntime(store.RuntimeReport{ExtraTraffic: []store.RuntimeTraffic{{Source: "a", Generation: "g", Users: sample}}}, now); err == nil {
		t.Fatal("extra_traffic без observed_at должен отвергаться")
	}
}
