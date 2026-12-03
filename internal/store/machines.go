package store

import (
	"context"
	"fmt"
	"time"
)

// MachineResource - что машина последний раз сообщила по одному ресурсу.
type MachineResource struct {
	Resource string    `json:"resource"`
	Revision int64     `json:"revision"`
	SHA256   string    `json:"sha256"`
	Status   string    `json:"status"`
	Error    string    `json:"error,omitempty"`
	SeenAt   time.Time `json:"seen_at"`
	// DesiredRevision - последняя желаемая ревизия этого ресурса для машины;
	// nil - мастер ресурс машине не публиковал.
	DesiredRevision *int64 `json:"desired_revision"`
}

// Machine - машина флота и последний отчёт её агента. SeenAt == nil - агент
// ещё ни разу не отчитывался.
type Machine struct {
	Code      string `json:"code"`
	Kind      string `json:"kind"`
	RelayCode string `json:"relay_code,omitempty"`
	// Адрес машины (settings.address); nil - не задан. По нему внешние системы
	// сопоставляют свои записи с машинами telemux (спека relay-via-exit, U13).
	Address *string `json:"address"`
	Enabled bool    `json:"enabled"`
	// Срок объявленного обслуживания канала управления. Просроченный срок
	// не мешает оценивать реальные статусы.
	MaintenanceUntil *time.Time        `json:"maintenance_until,omitempty"`
	Resources        []string          `json:"resources"`
	AgentVersion     string            `json:"agent_version,omitempty"`
	Via              string            `json:"via,omitempty"`
	SeenAt           *time.Time        `json:"seen_at"`
	Checks           []ObservedCheck   `json:"checks"`
	Observed         []MachineResource `json:"observed"`
	// Из последнего runtime-отчёта агента (пусто - отчёта нет или продукта нет).
	TelemtVersion string     `json:"telemt_version,omitempty"`
	MtgVersion    string     `json:"mtg_version,omitempty"`
	RuntimeSeenAt *time.Time `json:"runtime_seen_at"`
	// Нагрузка машины; nil - runtime-отчёта нет или агент не прислал host.
	Host *RuntimeHost `json:"host"`
	// Ответил ли API продукта в последнем отчёте; nil - продукта нет или отчёта не было.
	TelemtAPIOK *bool `json:"telemt_api_ok"`
	MtgAPIOK    *bool `json:"mtg_api_ok"`
	// Подключения и пользователи онлайн машины - по тому же правилу, что живые цифры
	// «Серверов» и сводка «Подключений» (machineConnsJoin).
	Connections int64 `json:"connections"`
	UsersOnline int   `json:"users_online"`
	// Сводный runtime-статус (online, stale, degraded, offline) - считает сервер
	// по порогам свежести; хранилище его не заполняет.
	RuntimeStatus string `json:"runtime_status,omitempty"`
	// Через мост какого выхода пришёл последний отчёт агента (заголовок
	// X-Telemux-Bridge, R3.1) и когда; nil - не через мост с кодом.
	RelayVia   *string    `json:"relay_via"`
	RelayViaAt *time.Time `json:"relay_via_at"`
	// ForeignBridge - только у релея: последний relay_via - выход не из его пары (R3.4).
	ForeignBridge *bool `json:"foreign_bridge,omitempty"`
	// Bridge - сводка моста из последнего runtime-отчёта выхода (для статуса пар);
	// в API машин не отдаётся.
	Bridge *BridgeSummary `json:"-"`
	// Probes - пробы из последнего runtime-отчёта выхода (R10.5): входы релеев и
	// Telegram; у остальных машин и у выхода без проб поля нет. Свежесть - по
	// runtime_seen_at.
	Probes []ProbeResult `json:"probes,omitempty"`
}

// MachineFilter - фильтры списка машин; пустые поля не фильтруют.
type MachineFilter struct {
	Resource string // машине назначен ресурс
	Enabled  *bool
	Kind     string
}

// Machines - машины по коду, постранично, с последним отчётом агента,
// состоянием ресурсов и версиями из runtime-отчёта. total - всего машин с фильтром.
func (s *Store) Machines(ctx context.Context, f MachineFilter, limit, offset int) ([]Machine, int, error) {
	const where = `WHERE ($1 = '' OR $1 = ANY(t.resources)) AND ($2::boolean IS NULL OR t.enabled = $2)
	                 AND ($3 = '' OR t.kind = $3)`
	var total int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM targets t `+where,
		f.Resource, f.Enabled, f.Kind).Scan(&total); err != nil {
		return nil, 0, fmt.Errorf("count targets: %w", err)
	}
	list, err := s.queryMachines(ctx, s.pool, where+` ORDER BY t.code LIMIT $4 OFFSET $5`,
		f.Resource, f.Enabled, f.Kind, limit, offset)
	if err != nil {
		return nil, 0, err
	}
	return list, total, nil
}

// queryMachines - единый путь выборки машин (список с фильтрами и пары): отчёт
// агента, версии из runtime-отчёта и состояние ресурсов; tail - условие, порядок
// и лимит запроса по targets t (с параметрами args). Отчёты по ресурсам
// подгружаются одним запросом на все найденные машины.
func (s *Store) queryMachines(ctx context.Context, db queryer, tail string, args ...any) ([]Machine, error) {
	rows, err := db.Query(ctx,
		`SELECT t.code, t.kind, COALESCE(t.relay_code, ''), NULLIF(t.settings->>'address', ''), t.enabled, t.resources,
		        COALESCE(t.settings->>'maintenance_until', ''),
		        COALESCE(a.agent_version, ''), COALESCE(a.via, ''), a.seen_at, COALESCE(a.checks, '[]'),
		        COALESCE(r.telemt->>'version', ''), COALESCE(r.mtg->>'version', ''), r.seen_at,
		        r.host, `+apiOKExpr("r.telemt")+`, `+apiOKExpr("r.mtg")+`,
		        COALESCE(u.conns, 0), COALESCE(u.online, 0),
		        a.relay_via, a.relay_via_at, `+foreignBridgeExpr+`,
		        CASE WHEN jsonb_typeof(r.bridge) = 'object' THEN r.bridge END,
		        CASE WHEN jsonb_typeof(r.probes) = 'array' THEN r.probes END
		   FROM targets t
		   LEFT JOIN agent_state a ON a.target = t.code
		   LEFT JOIN agent_runtime r ON r.target = t.code
		   `+machineConnsJoin("r", "t.code")+`
		`+tail, args...)
	if err != nil {
		return nil, fmt.Errorf("machines: %w", err)
	}
	list := []Machine{}
	idx := map[string]int{}
	for rows.Next() {
		var m Machine
		var maintenance string
		if err := rows.Scan(&m.Code, &m.Kind, &m.RelayCode, &m.Address, &m.Enabled, &m.Resources, &maintenance,
			&m.AgentVersion, &m.Via, &m.SeenAt, &m.Checks,
			&m.TelemtVersion, &m.MtgVersion, &m.RuntimeSeenAt,
			&m.Host, &m.TelemtAPIOK, &m.MtgAPIOK, &m.Connections, &m.UsersOnline,
			&m.RelayVia, &m.RelayViaAt, &m.ForeignBridge, &m.Bridge, &m.Probes); err != nil {
			rows.Close()
			return nil, fmt.Errorf("scan machine: %w", err)
		}
		if m.Kind == "exit" || m.Kind == "relay" {
			m.MaintenanceUntil = maintenanceTime(maintenance)
		}
		if m.Resources == nil {
			m.Resources = []string{}
		}
		if m.Checks == nil {
			m.Checks = []ObservedCheck{}
		}
		m.Observed = []MachineResource{}
		idx[m.Code] = len(list)
		list = append(list, m)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("machines: %w", err)
	}
	if len(list) == 0 {
		return list, nil
	}
	obs, err := db.Query(ctx,
		`SELECT o.target, o.resource, COALESCE(o.revision, 0), COALESCE(o.sha256, ''), o.status,
		        COALESCE(o.error, ''), o.seen_at,
		        (SELECT max(d.revision) FROM desired_config d WHERE d.target = o.target AND d.resource = o.resource)
		   FROM observed_state o WHERE o.target = ANY($1) ORDER BY o.target, o.resource`, machineCodes(list))
	if err != nil {
		return nil, fmt.Errorf("machines observed: %w", err)
	}
	defer obs.Close()
	for obs.Next() {
		var code string
		var r MachineResource
		if err := obs.Scan(&code, &r.Resource, &r.Revision, &r.SHA256, &r.Status, &r.Error, &r.SeenAt, &r.DesiredRevision); err != nil {
			return nil, fmt.Errorf("scan observed: %w", err)
		}
		list[idx[code]].Observed = append(list[idx[code]].Observed, r)
	}
	if err := obs.Err(); err != nil {
		return nil, fmt.Errorf("machines observed: %w", err)
	}
	return list, nil
}

// foreignBridgeExpr - у релея: последний отчёт пришёл через мост выхода не из его
// пары (R3.4); у остальных машин - NULL.
const foreignBridgeExpr = `CASE WHEN t.kind = 'relay' THEN (a.relay_via IS NOT NULL AND NOT EXISTS (
	SELECT 1 FROM targets x WHERE x.code = a.relay_via AND x.kind = 'exit' AND x.relay_code = t.code)) END`

// machineConnsJoin - LEFT JOIN LATERAL u(conns, online) подключений машины: rt - алиас
// её строки agent_runtime (может быть NULL), code - SQL-выражение кода машины.
// Правило - одно с живыми цифрами «Серверов» (fillLive) и сводкой «Подключений»
// (ConnectionsSummary): по каждому продукту (telemt, mtg) подключения - connections_total
// снимка, если API продукта ответил, иначе сумма строк runtime_user_conns продукта;
// conns - сумма по продуктам. Онлайн - уникальные пользователи с подключениями.
// Прежняя сумма одних строк пользователей расходилась со «Серверами»: строки есть не
// у всех подключений (у mtg - без ключа пользователя, у telemt - не везде).
func machineConnsJoin(rt, code string) string {
	return `LEFT JOIN LATERAL (
		     SELECT (SELECT sum(CASE WHEN COALESCE(CASE WHEN jsonb_typeof(v.doc->'api_ok') = 'boolean' THEN (v.doc->>'api_ok')::boolean END, false)
		                             THEN CASE WHEN jsonb_typeof(v.doc->'connections_total') = 'number'
		                                       THEN (v.doc->>'connections_total')::bigint ELSE 0 END
		                             ELSE (SELECT COALESCE(sum(c.connections), 0) FROM runtime_user_conns c
		                                    WHERE c.target = ` + code + ` AND c.product = v.product) END)
		               FROM (VALUES ('` + ProductTelemt + `', ` + rt + `.telemt), ('` + ProductMtg + `', ` + rt + `.mtg)) AS v(product, doc))::bigint AS conns,
		            (SELECT count(DISTINCT c.user_key) FROM runtime_user_conns c
		              WHERE c.target = ` + code + ` AND c.connections > 0)::int AS online) u ON TRUE`
}

// apiOKExpr - api_ok продукта из JSON-снимка: NULL, если продукта нет или поле не
// булево (мусор в снимке не должен ронять выборку приведением типа).
func apiOKExpr(col string) string {
	return `CASE WHEN jsonb_typeof(` + col + `->'api_ok') = 'boolean' THEN (` + col + `->>'api_ok')::boolean END`
}

func machineCodes(list []Machine) []string {
	codes := make([]string, 0, len(list))
	for _, m := range list {
		codes = append(codes, m.Code)
	}
	return codes
}
