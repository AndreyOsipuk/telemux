package server

// Нода проверяет вход своего релея (спецификация relay-via-exit, R10): мастер
// раздаёт агенту выхода пробы (GET /v1/probes) и проверяет результаты в
// runtime-отчёте (поле probes).
//
// Почему отдельная ручка, а не поле в ответе /v1/desired или /v1/runtime:
//   - /v1/desired - long-poll ревизий: пробы меняются вместе со справочником
//     серверов без новой ревизии, и агент получал бы их только при публикации;
//   - ответ POST /v1/runtime - 204, и его же отдаёт мост (202/кэш), а старый
//     мастер тело не вернёт - агенту пришлось бы различать «пусто» и «не умею».
//
// Отдельный GET под токеном машины работает и на реплике (только чтение, как
// /v1/desired), старый мастер отвечает 404 - новый агент тогда просто не проверяет.

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/AndreyOsipuk/telemux/internal/store"
)

// probeLister - хранилище с пробами выходов (store.Store). Отдельный интерфейс:
// ручка монтируется, только если хранилище его реализует.
type probeLister interface {
	ExitProbes(ctx context.Context, code string) (kind string, probes []store.ExitProbe, err error)
}

// probesBody - ответ GET /v1/probes.
type probesBody struct {
	Target string            `json:"target"`
	Kind   string            `json:"kind"`
	Probes []store.ExitProbe `json:"probes"`
}

// Лимиты проб в runtime-отчёте (R10.2).
const (
	maxProbeIDLen   = 64
	maxProbeNameLen = 128
	maxProbeHostLen = 300 // host:port
	maxProbeSNILen  = 253
	maxProbeMs      = int64(10 * time.Minute / time.Millisecond)
)

// validProbes проверяет пробы runtime-отчёта (R10.2): не больше MaxExitProbes+1,
// id непустой и без повторов, вид relay_entry или telegram, строки в лимитах,
// время не в будущем больше чем на maxClockSkew, ms от 0 до 10 мин.
func validProbes(list []store.ProbeResult, now time.Time) error {
	if list == nil {
		return nil
	}
	bad := func(err error) error { return codedErr("probes_invalid", err) }
	if len(list) > store.MaxExitProbes+1 {
		return bad(fmt.Errorf("probes: не больше %d проб", store.MaxExitProbes+1))
	}
	seen := make(map[string]bool, len(list))
	for _, p := range list {
		if p.ID == "" || len(p.ID) > maxProbeIDLen {
			return bad(fmt.Errorf("probes: у пробы нужен id до %d символов", maxProbeIDLen))
		}
		if seen[p.ID] {
			return bad(fmt.Errorf("probes: проба %q повторяется", p.ID))
		}
		seen[p.ID] = true
		if p.Kind != store.ProbeKindRelayEntry && p.Kind != store.ProbeKindTelegram {
			return bad(fmt.Errorf("probes: вид %q, допустимы relay_entry, telegram", p.Kind))
		}
		if p.Kind == store.ProbeKindRelayEntry && (p.RelayCode == "" || len(p.RelayCode) > 64) {
			return bad(fmt.Errorf("probes: у пробы входа %q нужен relay_code до 64 символов", p.ID))
		}
		if len(p.Name) > maxProbeNameLen || len(p.Target) > maxProbeHostLen || len(p.SNI) > maxProbeSNILen {
			return bad(fmt.Errorf("probes: у %q слишком длинные name, target или sni", p.ID))
		}
		if err := validText("probes", p.Error); err != nil {
			return bad(err)
		}
		if p.Ms < 0 || p.Ms > maxProbeMs || p.ServerNo < 0 {
			return bad(fmt.Errorf("probes: у %q ms - от 0 до %d, server_no не меньше 0", p.ID, maxProbeMs))
		}
		if p.At.IsZero() || p.At.After(now.Add(maxClockSkew)) {
			return bad(fmt.Errorf("probes: у %q нужно время пробы без опережения часов мастера более чем на %s", p.ID, maxClockSkew))
		}
	}
	return nil
}

// routesProbes - GET /v1/probes?target=<код>: пробы, которые выполняет агент машины
// (R10.1). Токен машины, target - её код (иначе 403). Не выход - kind и пустой
// список (агент тогда ничего не проверяет, и Telegram тоже). Выключенная машина -
// пустой список: тревог по ней всё равно нет.
func (s *Server) routesProbes(lister probeLister) {
	s.mux.HandleFunc("GET /v1/probes", func(w http.ResponseWriter, r *http.Request) {
		code, enabled := s.agentTargetEnabled(w, r)
		if code == "" {
			return
		}
		if r.URL.Query().Get("target") != code {
			writeErr(w, http.StatusForbidden, fmt.Errorf("токен выдан машине %q", code), s.deps.Log)
			return
		}
		kind, probes, err := lister.ExitProbes(r.Context(), code)
		if errors.Is(err, store.ErrUnknownTarget) {
			writeErr(w, http.StatusNotFound, fmt.Errorf("нет машины %q", code), s.deps.Log)
			return
		}
		if err != nil {
			s.deps.Log.Error("пробы машины не прочитаны", "target", code, "err", err)
			s.writeStoreErr(w, err)
			return
		}
		if !enabled || probes == nil {
			probes = []store.ExitProbe{}
		}
		writeJSON(w, probesBody{Target: code, Kind: kind, Probes: probes})
	})
}
