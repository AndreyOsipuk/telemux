// Package server — демон telemux (`telemux serve`): HTTP API + health + дашборд +
// периодический автономный sync-loop (нода приводит свой telemt к локальному PG).
package server

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/AndreyOsipuk/telemux/internal/agentjoin"
	"github.com/AndreyOsipuk/telemux/internal/mtgsync"
	"github.com/AndreyOsipuk/telemux/internal/role"
	syncpkg "github.com/AndreyOsipuk/telemux/internal/sync"
	"github.com/AndreyOsipuk/telemux/internal/telemtsync"
)

// Store — то, что демон ждёт от локального PG.
type Store interface {
	role.RecoveryChecker // IsInRecovery
	ListDesired(ctx context.Context) ([]telemtsync.DesiredUser, error)
}

// Deps — зависимости демона.
type Deps struct {
	Store    Store
	Node     syncpkg.NodeAPI
	Version  string
	Interval time.Duration   // период автосинхры (0 → 60с)
	SyncOpts syncpkg.Options // режим (shadow/apply) и пр.
	Log      *slog.Logger

	// Авторизация панели (если AdminPassword пуст — auth выключен, открытый режим).
	AdminUser     string
	AdminPassword string

	// Управление юзерами (опционально; nil → CRUD-маршруты не монтируются).
	Users UserAdmin

	// Кластер (опционально; nil → одно-нодовый режим без реестра/add-node).
	Cluster       ClusterStore
	ClusterSecret string // Bearer для heartbeat/join-token

	// Ревизии желаемого состояния и API для бота (опционально; nil → /api/v1/users выключен).
	Revisions       RevisionStore
	BotToken        string // Bearer бота для /api/v1/users и /api/v1/revisions
	DefaultMaxConns int    // лимит подключений по умолчанию в users.toml

	// API агентов на машинах (/v1/desired, /v1/observed); nil → выключено.
	Agents AgentStore
	// Как часто long-poll перепроверяет базу (публикации с других узлов). По умолчанию 1 с.
	DesiredPollInterval time.Duration

	// Синхронизатор входов мастер-панели 3x-ui (mtg через панель); nil → выключен.
	Panel *PanelDeps

	// Сертификаты WEB-доменов релеев: список (/api/v1/certs); nil → выключено.
	Certs CertStore
	// Выпуск и продление сертификатов на мастере (ACME); nil → выключен.
	ACME *ACMEDeps

	// Справочник серверов (/api/v1/servers, ADR 0005); nil → выключено.
	Servers ServerStore
	// Сборка конфигов серверов (ADR 0006): цикл на мастере, статус и переключение
	// источника; nil → выключено. Работает вместе с Servers и Revisions.
	Render RenderStore
	// Период цикла сборки (0 → минута).
	RenderInterval time.Duration

	// Машины как ноды 3x-ui (ADR 0007): включение, удаление, проверка связи, история
	// нагрузки и тревоги; nil → выключено. Работает вместе с Agents.
	Ops MachineOpsStore
	// Сетевые проверки точек входа для проверки связи; nil → по сети.
	Prober EndpointProber

	// Обновление telemt и mtg-multi кнопкой (ADR 0008): релизы, версии машин, ресурс
	// stack и бинари для агентов; nil → выключено. Работает вместе с Agents.
	Stack *StackDeps

	// Внешний TLS-слушатель для агентов и мостов машин-выходов (только /v1/ и /healthz).
	// Пусто → выключен. Сертификат самоподписанный, клиенты закрепляют его отпечаток.
	TLSListen   string
	TLSCertFile string
	TLSKeyFile  string

	PublicURL string // внешний URL мастера (для join-команды узлов управления)

	// Добавление машины одной командой (/api/v1/targets, /v1/join/*); nil → выключено.
	Joins JoinStore
	// Внешний https-адрес API агентов для команды установки (TELEMUX_AGENT_PUBLIC_URL).
	// Пусто → createTarget и createJoin отвечают 409.
	AgentPublicURL string
	// Цепочка iptables, куда при добавлении выхода открывается его адрес на TLS-порту
	// агентов (TELEMUX_AGENT_FW_CHAIN). Пусто → firewall: not_configured.
	AgentFWChain string
	// Файрвол; nil → iptables.
	Firewall agentjoin.Firewall

	// Идентичность ноды для heartbeat (пусто → heartbeat выключен).
	SelfCode      string
	SelfAddress   string
	SelfTelemtURL string
	MasterURL     string // куда replica шлёт heartbeat

	// Фейловер (опционально, см. docs/adr/0002-master-failover.md).
	// Role nil → роль = роль локального PG (одиночный режим).
	Role  RoleSource
	Peers map[string]string // соседние голосующие машины: code → URL telemux

	// mtg-multi backend (опционально; nil → mtg-ноды не синхронизируются).
	// Тот же sync-loop, что и telemt, но отдельным проходом по mtg-нодам.
	Mtg *MtgDeps

	// Через сколько runtime-снимок машины считается устаревшим (stale).
	// 0 → три периода отчёта агента по умолчанию (runtimeStaleDefault).
	RuntimeStaleAfter time.Duration
}

// MtgDeps — зависимости синхронизации mtg-multi нод (store + backend-плагин).
type MtgDeps struct {
	Store  mtgsync.Store  // ListDesired + ListMtgNodes
	Syncer mtgsync.Syncer // плагин mtg-multi (генерит config + SSH-доставка)
}

// Server — HTTP-демон + фоновый sync-loop.
type Server struct {
	deps Deps
	mux  *http.ServeMux
	auth *auth

	dirty chan struct{} // сигнал «синхронизироваться немедленно» (debounce cap 1)
	runMu sync.Mutex    // сериализует runSync (периодический/ручной/триггер)

	mu       sync.RWMutex
	lastSync syncStatus

	revs revisionWatch // будит long-poll агентов после публикации

	renderSt renderState // будильник и сериализация цикла сборки конфигов серверов

	stackSt stackState // частота проверки релизов по кнопке

	clusterHTTP *http.Client           // запросы к мастеру (heartbeat), с таймаутом
	joinBinary  func() (string, error) // бинарь для новых машин (подменяется в тестах)
}

// markDirty просит sync-loop синхронизироваться немедленно (не дожидаясь интервала).
// Неблокирующе: если сигнал уже стоит — повторный игнорируется (debounce).
func (s *Server) markDirty() {
	select {
	case s.dirty <- struct{}{}:
	default:
	}
	s.wakeRender() // пользователи изменились - [secrets] mtg тоже
}

type syncStatus struct {
	At      time.Time `json:"at"`
	Mode    string    `json:"mode"`
	Creates int       `json:"creates"`
	Patches int       `json:"patches"`
	Deletes int       `json:"deletes"`
	Applied int       `json:"applied"`
	Failed  int       `json:"failed"`
	Aborted bool      `json:"aborted"`
	Error   string    `json:"error,omitempty"`
}

// New собирает демон и маршруты.
func New(d Deps) *Server {
	if d.Interval == 0 {
		d.Interval = 60 * time.Second
	}
	if d.Log == nil {
		d.Log = slog.Default()
	}
	if d.DesiredPollInterval <= 0 {
		d.DesiredPollInterval = time.Second
	}
	s := &Server{
		deps: d, mux: http.NewServeMux(), auth: newAuth(d.AdminUser, d.AdminPassword),
		dirty: make(chan struct{}, 1), joinBinary: selfBinary,
		clusterHTTP: &http.Client{Timeout: clusterHTTPTimeout},
	}
	s.auth.log = d.Log
	s.routes()
	s.auth.routes(s.mux)
	return s
}

// Таймауты HTTP-сервера панели и клиента к мастеру.
const (
	panelReadHeaderTimeout = 10 * time.Second
	panelIdleTimeout       = 2 * time.Minute
	panelMaxHeaderBytes    = 64 << 10
	clusterHTTPTimeout     = 10 * time.Second
)

// newPanelServer - HTTP-сервер панели. Таймаут заголовков и простоя закрывает
// медленные соединения (Slowloris). ReadTimeout/WriteTimeout не ставим: они
// обрывают long-poll агентов GET /v1/desired (до минуты), а ReadTimeout ещё и
// отменяет контекст запроса после чтения тела.
func newPanelServer(addr string, h http.Handler) *http.Server {
	return &http.Server{
		Addr: addr, Handler: h,
		ReadHeaderTimeout: panelReadHeaderTimeout,
		IdleTimeout:       panelIdleTimeout,
		MaxHeaderBytes:    panelMaxHeaderBytes,
	}
}

// Handler — http.Handler демона (для httptest и реального ListenAndServe),
// обёрнутый middleware авторизации.
func (s *Server) Handler() http.Handler { return s.auth.wrap(s.mux) }

func (s *Server) routes() {
	s.mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		w.Write([]byte("ok"))
	})
	s.mux.HandleFunc("GET /api/version", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, map[string]string{"version": s.deps.Version})
	})
	s.routesFailover() // /api/role, /api/leader, пинг соседей
	s.mux.HandleFunc("GET /api/sync/status", func(w http.ResponseWriter, r *http.Request) {
		s.mu.RLock()
		st := s.lastSync
		s.mu.RUnlock()
		writeJSON(w, st)
	})
	s.mux.HandleFunc("POST /api/sync", func(w http.ResponseWriter, r *http.Request) {
		st := s.runSync(r.Context())
		writeJSON(w, st)
	})
	if s.deps.Users != nil {
		s.routesUsers()
	}
	if s.deps.Cluster != nil {
		s.routesCluster()
	}
	if s.deps.Revisions != nil && s.deps.Users != nil {
		s.routesV1()
	}
	if s.deps.Agents != nil {
		s.routesAgents()
		s.routesMachines()
	}
	if s.deps.Joins != nil {
		s.routesJoin()
	}
	if s.deps.Certs != nil {
		s.routesCerts()
	}
	if s.deps.Servers != nil {
		s.routesServers()
	}
	if s.deps.Servers != nil && s.deps.Render != nil {
		s.routesRender()
	}
	if s.deps.Ops != nil && s.deps.Agents != nil {
		s.routesMachineOps()
	}
	if s.deps.Stack != nil && s.deps.Agents != nil {
		s.routesStack()
	}
	s.mux.HandleFunc("GET /api/openapi.json", s.handleSpec)
	// Дашборд (встроенный, см. web.go).
	s.mux.HandleFunc("GET /", s.handleIndex)
}

// runSync выполняет один проход синхронизации и сохраняет статус.
// Сериализован runMu — параллельные вызовы (тик/ручной/триггер) не наезжают.
func (s *Server) runSync(ctx context.Context) syncStatus {
	s.runMu.Lock()
	defer s.runMu.Unlock()
	res, err := syncpkg.SyncNode(ctx, s.deps.Store, s.deps.Node, s.deps.SyncOpts)
	st := syncStatus{At: time.Now().UTC(), Mode: string(s.deps.SyncOpts.Mode), Applied: res.Applied, Failed: res.Failed, Aborted: res.Aborted}
	for _, op := range res.Ops {
		switch op.Kind {
		case telemtsync.OpCreate:
			st.Creates++
		case telemtsync.OpPatch:
			st.Patches++
		case telemtsync.OpDelete:
			st.Deletes++
		}
	}
	if err != nil {
		st.Error = err.Error()
		s.deps.Log.Error("sync", "err", err)
	}
	// mtg-multi ноды — отдельный проход (если backend сконфигурирован). Не влияет
	// на telemt-статус: ошибки логируются, telemt-синхру не валят.
	if s.deps.Mtg != nil {
		if sum, mErr := mtgsync.Run(ctx, s.deps.Mtg.Store, s.deps.Mtg.Syncer); mErr != nil {
			s.deps.Log.Error("mtg sync", "err", mErr)
		} else if sum.Changed > 0 || sum.Failed > 0 {
			s.deps.Log.Info("mtg sync", "changed", sum.Changed, "failed", sum.Failed, "nodes", len(sum.Results))
		}
	}
	s.mu.Lock()
	s.lastSync = st
	s.mu.Unlock()
	return st
}

// Run запускает HTTP-сервер + фоновый sync-loop; блокирует до отмены ctx.
func (s *Server) Run(ctx context.Context, addr string) error {
	go s.syncLoop(ctx)
	if s.deps.Agents != nil {
		go s.runtimePruneLoop(ctx)
	}
	if s.deps.Ops != nil && s.deps.Agents != nil {
		go s.alertsLoop(ctx)
	}
	if s.deps.Stack != nil && s.deps.Agents != nil {
		go s.stackLoop(ctx)
	}
	if s.deps.Panel != nil {
		go s.panelLoop(ctx)
	}
	if s.deps.Render != nil && s.deps.Revisions != nil {
		go s.renderLoop(ctx)
	}
	if s.deps.Certs != nil && s.deps.ACME != nil {
		go s.certsLoop(ctx)
	}
	srv := newPanelServer(addr, s.Handler())
	go func() {
		<-ctx.Done()
		sh, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(sh)
	}()
	if s.deps.TLSListen != "" {
		tlsSrv := &http.Server{Addr: s.deps.TLSListen, Handler: s.AgentHandler(), ReadHeaderTimeout: 10 * time.Second}
		go func() {
			<-ctx.Done()
			sh, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = tlsSrv.Shutdown(sh)
		}()
		go func() {
			s.deps.Log.Info("API агентов по TLS", "addr", s.deps.TLSListen)
			if err := tlsSrv.ListenAndServeTLS(s.deps.TLSCertFile, s.deps.TLSKeyFile); err != nil && err != http.ErrServerClosed {
				s.deps.Log.Error("TLS-слушатель агентов", "err", err)
			}
		}()
	}
	s.deps.Log.Info("telemux serve", "addr", addr, "interval", s.deps.Interval.String(), "mode", s.deps.SyncOpts.Mode)
	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		return err
	}
	return nil
}

func (s *Server) syncLoop(ctx context.Context) {
	t := time.NewTicker(s.deps.Interval)
	defer t.Stop()
	s.reportHeartbeat(ctx)
	s.runSync(ctx) // сразу при старте
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			s.reportHeartbeat(ctx)
			s.runSync(ctx)
		case <-s.dirty:
			s.runSync(ctx) // немедленная синхра после изменения юзеров
		}
	}
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(v)
}
