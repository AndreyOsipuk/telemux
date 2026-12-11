// «Серверы» (ADR 0005): что видит клиент - «Сервер N», движок, релей и машина за
// рубежом, точки входа, живые цифры по машинам сервера. Аналог «Входов» 3x-ui.
// Описание пока справочное: бот берёт серверы из своей базы до переключения
// (SERVERS_FROM_BOT) - новый сервер заводится в боте, кнопка «Добавить» выключена.
// Фильтры движка и состояния - в адресе страницы.

import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { App, Button, Card, Popconfirm, Select, Space, Table, Tag, Tooltip, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { DeleteOutlined, EditOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';

import { describeError } from '@/api/errors';
import { useDeleteServer, useIsMaster, useServers } from '@/api/queries';
import type { Server, ServerEndpoint, ServerEngine, ServerFilter, ServerMachineLive, ServerState } from '@/api/types';
import ErrorAlert from '@/components/ErrorAlert';
import HintBanner from '@/components/HintBanner';
import { StatusDot } from '@/components/StatusDot';
import { usePaging } from '@/hooks/usePaging';
import { secondsSince, useNow, useRelativeTime } from '@/hooks/useRelativeTime';
import { oneOf, useUrlParams } from '@/hooks/useUrlParams';
import ServerForm, { PROTOCOL_COLOR } from './ServerForm';
import { productName } from '@/utils/format';
import './ServersPage.css';
import { ENGINES, SERVERS_FROM_BOT, STATES, liveStatus, worstStatus } from './serverModel';

const ENGINE_COLOR: Record<ServerEngine, string> = { telemt: 'blue', mtg: 'purple' };
const STATE_COLOR: Record<ServerState, string> = {
  active: 'success',
  maintenance: 'warning',
  test: 'processing',
  disabled: 'default',
};

export function EngineTag({ engine }: { engine: ServerEngine }) {
  return <Tag color={ENGINE_COLOR[engine]}>{productName(engine)}</Tag>;
}

export function StateTag({ state }: { state: ServerState }) {
  const { t } = useTranslation();
  return (
    <Tag color={STATE_COLOR[state]} data-state={state}>
      {t(`servers.states.${state}`)}
    </Tag>
  );
}

// Точка входа компактным чипом «ee :8441» (у web порта нет): порт различает две
// dd-точки (основной и альтернативный порт); путь (через релей или напрямую), хост,
// домен и подпись бота - в подсказке.
export function EndpointChip({ ep }: { ep: ServerEndpoint }) {
  const { t } = useTranslation();
  const tip = (
    <div>
      <div className="mono">{ep.protocol === 'web' ? ep.host : `${ep.host}:${ep.port}`}</div>
      <div>{ep.via_relay ? t('servers.endpoint.viaRelayShort') : t('servers.endpoint.direct')}</div>
      {ep.protocol === 'ee' && ep.tls_domain && <div>{t('servers.endpoint.tlsDomainShort', { domain: ep.tls_domain })}</div>}
      {ep.label && <div>{ep.label}</div>}
    </div>
  );
  return (
    <Tooltip title={tip}>
      <span className="endpoint-chip" data-endpoint={ep.protocol} data-enabled={ep.enabled} data-direct={!ep.via_relay || undefined}>
        <Tag color={PROTOCOL_COLOR[ep.protocol]} className="endpoint-proto">
          {ep.protocol}
        </Tag>
        {ep.protocol !== 'web' && <span className="mono endpoint-port">:{ep.port}</span>}
      </span>
    </Tooltip>
  );
}

// Включённые точки - чипами через «·» (переносятся, обычно 1-2 строки); выключенные -
// одним серым счётчиком с перечнем в подсказке.
function EndpointsCell({ s }: { s: Server }) {
  const { t } = useTranslation();
  const sorted = [...s.endpoints].sort((a, b) => a.sort_order - b.sort_order);
  const on = sorted.filter((e) => e.enabled);
  const off = sorted.filter((e) => !e.enabled);
  if (sorted.length === 0) return <Typography.Text type="secondary">-</Typography.Text>;
  return (
    <div className="endpoint-chips" data-testid={`endpoints-${s.no}`}>
      {on.map((ep, i) => (
        <span key={ep.id ?? `on-${i}`} className="endpoint-item">
          {i > 0 && (
            <span className="endpoint-sep" aria-hidden>
              ·
            </span>
          )}
          <EndpointChip ep={ep} />
        </span>
      ))}
      {off.length > 0 && (
        <Tooltip
          title={off.map((e, i) => (
            <div key={e.id ?? i}>
              {e.protocol} {e.via_relay ? t('servers.endpoint.viaRelayShort') : t('servers.endpoint.direct')}
              {e.protocol !== 'web' ? ` :${e.port}` : ''}
            </div>
          ))}
        >
          <Typography.Text type="secondary" className="endpoint-off" data-testid={`endpoints-off-${s.no}`}>
            {t('servers.endpoint.offCount', { count: off.length })}
          </Typography.Text>
        </Tooltip>
      )}
    </div>
  );
}

function Machines({ s }: { s: Server }) {
  const { t } = useTranslation();
  if (!s.relay_code && !s.node_code) return <Typography.Text type="secondary">-</Typography.Text>;
  return (
    <Space size={4} wrap>
      <span className="mono">{s.relay_code ?? '-'}</span>
      <span aria-hidden>→</span>
      {s.node_retired ? (
        <Tooltip title={t('servers.nodeRetiredHint')}>
          <Space size={4}>
            {s.node_code && (
              <Typography.Text delete type="secondary" className="mono">
                {s.node_code}
              </Typography.Text>
            )}
            <Tag>{t('servers.retired')}</Tag>
          </Space>
        </Tooltip>
      ) : (
        <span className="mono">{s.node_code ?? '-'}</span>
      )}
      {s.relay_only && (
        <Tooltip title={t('servers.form.relayOnlyHint')}>
          <Tag color="gold">{t('servers.relayOnlyShort')}</Tag>
        </Tooltip>
      )}
    </Space>
  );
}

function LiveCell({ s, now }: { s: Server; now: number }) {
  const { t } = useTranslation();
  const relative = useRelativeTime();
  const machines = [s.live?.relay, s.live?.node].filter((m): m is ServerMachineLive => !!m);
  if (machines.length === 0) return <Typography.Text type="secondary">-</Typography.Text>;
  const statuses = machines.map((m) => liveStatus(m, now));
  const status = worstStatus(statuses) ?? 'unknown';
  const conns = machines.reduce((n, m) => n + m.connections, 0);
  const online = machines.reduce((n, m) => n + m.users_online, 0);
  const tip = (
    <div>
      {machines.map((m, i) => (
        <div key={m.code}>
          <span className="mono">{m.code}</span>: {t('servers.liveLine', { conns: m.connections, online: m.users_online })} (
          {t(`status.${statuses[i]}`)}, {relative(secondsSince(m.seen_at, now))})
        </div>
      ))}
    </div>
  );
  const fresh = status === 'online';
  return (
    <Tooltip title={tip}>
      <Space size={6} data-testid={`live-${s.no}`} data-status={status}>
        <StatusDot status={status} />
        <Typography.Text type={fresh ? undefined : 'secondary'} className="mono">
          {conns} / {online}
        </Typography.Text>
      </Space>
    </Tooltip>
  );
}

// Кто публикует конфиги и сошлась ли сборка telemux с текущими (ADR 0006). Ресурс,
// не назначенный машине (конфиг кладёт бот, релей только пересылает), расхождением
// не считается: статус считает бэкенд (render.status). Расхождение подсвечивается
// оранжевым, только когда конфиги публикует telemux: пока публикует бот, сборка
// telemux - черновик, и расхождение ожидаемо (серый тег, пояснение в подсказке).
export const differsAlarm = (src: Server['config_source'] | undefined) => (src ?? 'bot') === 'telemux';

export function ConfigCell({ s }: { s: Server }) {
  const { t } = useTranslation();
  const src = s.config_source ?? 'bot';
  const r = s.render;
  let status: ReactNode = null;
  if (r && r.rendered_at) {
    if (r.status === 'equal') {
      status = (
        <Tag color="success" data-render-status="equal">
          {t('render.equalShort')}
        </Tag>
      );
    } else if (r.status === 'differs') {
      const alarm = differsAlarm(src);
      const hint = t('servers.configDiffersHint', { rows: r.rows - r.not_assigned, errors: r.errors });
      status = (
        <Tooltip
          title={
            alarm ? (
              hint
            ) : (
              <>
                <div>{t('servers.configDiffersBotHint')}</div>
                <div>{hint}</div>
              </>
            )
          }
        >
          <Tag color={alarm ? 'warning' : 'default'} data-render-status="differs" data-alarm={alarm}>
            {t('render.differsShort')}
          </Tag>
        </Tooltip>
      );
    } else {
      status = (
        <Tooltip title={t('servers.configUnmanagedHint')}>
          <Tag color="default" data-render-status="unmanaged">
            {t('servers.configUnmanaged')}
          </Tag>
        </Tooltip>
      );
    }
  }
  return (
    <Space size={4} wrap data-testid={`config-${s.no}`}>
      <Tag color={src === 'telemux' ? 'blue' : 'default'}>{t(`render.sources.${src}`)}</Tag>
      {status}
    </Space>
  );
}

type FormState = { mode: 'create' } | { mode: 'edit'; server: Server } | null;

// fromBot - бот ещё берёт серверы из своей базы: баннер «справочное» и новый сервер
// заводится в боте (кнопка «Добавить» выключена с подсказкой).
export default function ServersPage({ fromBot = SERVERS_FROM_BOT }: { fromBot?: boolean }) {
  const { t } = useTranslation();
  const { message } = App.useApp();
  const isMaster = useIsMaster();
  const now = useNow();
  const paging = usePaging(20);
  const url = useUrlParams();
  const { get: urlGet } = url;
  const filter: ServerFilter = useMemo(
    () => ({ engine: oneOf(urlGet('engine'), ENGINES), state: oneOf(urlGet('state'), STATES) }),
    [urlGet],
  );
  const [formState, setFormState] = useState<FormState>(null);
  const servers = useServers(filter, paging.pageSize, paging.offset);
  const remove = useDeleteServer();

  const { syncTotal } = paging;
  const total = servers.data?.paging.total;
  useEffect(() => syncTotal(total), [syncTotal, total]);

  const setF = (next: ServerFilter) => {
    url.set({ engine: next.engine, state: next.state });
    paging.reset();
  };

  const writeHint = isMaster ? undefined : t('role.writeOnMaster');

  const columns = useMemo<ColumnsType<Server>>(
    () => [
      { title: t('servers.no'), dataIndex: 'no', width: 60, align: 'right', render: (v: number) => <span className="mono">{v}</span> },
      {
        title: t('servers.name'),
        key: 'name',
        width: 200,
        render: (_v, s) => (
          <Space size={6}>
            {s.emoji && <span aria-hidden>{s.emoji}</span>}
            <Typography.Text strong>{s.name}</Typography.Text>
            {s.country && <Typography.Text type="secondary">{s.country.toUpperCase()}</Typography.Text>}
          </Space>
        ),
      },
      { title: t('servers.engine'), dataIndex: 'engine', width: 90, render: (v: ServerEngine) => <EngineTag engine={v} /> },
      { title: t('servers.machines'), key: 'machines', width: 220, render: (_v, s) => <Machines s={s} /> },
      {
        title: t('servers.endpoints'),
        key: 'endpoints',
        width: 190,
        render: (_v, s) => <EndpointsCell s={s} />,
      },
      {
        title: (
          <Tooltip title={t('servers.liveHint')}>
            <span>{t('servers.live')}</span>
          </Tooltip>
        ),
        key: 'live',
        width: 130,
        render: (_v, s) => <LiveCell s={s} now={now} />,
      },
      { title: t('servers.state'), dataIndex: 'state', width: 120, render: (v: ServerState) => <StateTag state={v} /> },
      {
        title: (
          <Tooltip title={t('servers.configHint')}>
            <span>{t('servers.config')}</span>
          </Tooltip>
        ),
        key: 'config',
        width: 150,
        render: (_v, s) => <ConfigCell s={s} />,
      },
      {
        title: t('common.actions'),
        key: 'actions',
        align: 'right',
        width: 110,
        render: (_v, s) => {
          const canDelete = isMaster && s.state === 'disabled';
          return (
            <Space>
              <Tooltip title={t('servers.edit')}>
                <Button
                  size="small"
                  icon={<EditOutlined />}
                  aria-label={t('servers.edit')}
                  onClick={() => setFormState({ mode: 'edit', server: s })}
                />
              </Tooltip>
              <Popconfirm
                title={t('servers.deleteConfirm', { no: s.no, name: s.name })}
                okText={t('common.delete')}
                cancelText={t('common.cancel')}
                okButtonProps={{ danger: true }}
                disabled={!canDelete}
                onConfirm={() =>
                  remove.mutate(s.no, {
                    onSuccess: () => message.success(t('servers.deleted', { no: s.no })),
                    onError: (e) => message.error(describeError(e, t)),
                  })
                }
              >
                <Tooltip title={writeHint ?? (s.state === 'disabled' ? t('common.delete') : t('servers.deleteOnlyDisabled'))}>
                  <Button size="small" danger icon={<DeleteOutlined />} disabled={!canDelete} aria-label={t('common.delete')} />
                </Tooltip>
              </Popconfirm>
            </Space>
          );
        },
      },
    ],
    [t, now, isMaster, writeHint, remove, message],
  );

  return (
    <>
      <div className="page-header">
        <h1>{t('menu.servers')}</h1>
        <Space>
          <Button icon={<ReloadOutlined />} onClick={() => servers.refetch()} loading={servers.isFetching}>
            {t('common.refresh')}
          </Button>
          <Tooltip title={fromBot ? t('servers.addInBot') : writeHint}>
            <Button
              type="primary"
              icon={<PlusOutlined />}
              disabled={fromBot || !isMaster}
              onClick={() => setFormState({ mode: 'create' })}
            >
              {t('servers.add')}
            </Button>
          </Tooltip>
        </Space>
      </div>
      {fromBot && <HintBanner storageKey="servers" title={t('servers.referenceOnly')} />}
      {servers.isError && <ErrorAlert error={servers.error} onRetry={() => servers.refetch()} />}
      <Card>
        <Space wrap style={{ marginBottom: 16 }}>
          <Select<ServerEngine>
            allowClear
            style={{ width: 160 }}
            placeholder={t('servers.filterEngine')}
            aria-label={t('servers.filterEngine')}
            value={filter.engine}
            onChange={(v) => setF({ ...filter, engine: v })}
            options={ENGINES.map((e) => ({ value: e, label: productName(e) }))}
          />
          <Select<ServerState>
            allowClear
            style={{ width: 180 }}
            placeholder={t('servers.filterState')}
            aria-label={t('servers.filterState')}
            value={filter.state}
            onChange={(v) => setF({ ...filter, state: v })}
            options={STATES.map((s) => ({ value: s, label: t(`servers.states.${s}`) }))}
          />
        </Space>
        <Table<Server>
          rowKey="no"
          size="middle"
          columns={columns}
          dataSource={servers.data?.data ?? []}
          loading={servers.isPending || (servers.isFetching && servers.isPlaceholderData)}
          scroll={{ x: 1260 }}
          locale={{ emptyText: servers.isSuccess ? t('servers.empty') : <span /> }}
          pagination={paging.pagination(total)}
        />
      </Card>
      {formState && (
        <ServerForm
          key={formState.mode === 'edit' ? `edit-${formState.server.no}` : 'create'}
          server={formState.mode === 'edit' ? formState.server : null}
          onClose={() => setFormState(null)}
        />
      )}
    </>
  );
}
