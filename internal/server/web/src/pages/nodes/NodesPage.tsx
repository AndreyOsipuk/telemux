// «Машины»: два раздела.
// 1. Машины флота (/api/v1/machines): сверху карточки «всего / в сети / не в сети»
//    по включённым машинам (/api/v1/overview), в таблице - код, вид, runtime-статус,
//    нагрузка (CPU, память, диск), аптайм, подключения и онлайн, версия агента, релей
//    или мост и статус пути (/api/v1/pairs), «видели N назад», проверки и ресурсы.
//    Версии telemt и mtg-multi - только в «Версиях и обновлениях» и карточке машины.
//    Постранично. Клик по строке - карточка машины; кнопка «Добавить машину», у каждой
//    машины - «Команда установки» агента, переключатель «включена» и удаление (только
//    выключенной). Выключенные машины скрыты из таблиц машин и версий, пока не включён
//    переключатель «показать выключенные».
// 2. Узлы управления кластером (/api/nodes) - мастер и реплики самого telemux: роль,
//    адрес (скрыт по умолчанию, как в 3x-ui), статус по последнему heartbeat.

import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useIsFetching, useQueryClient } from '@tanstack/react-query';
import { Button, Card, Col, Row, Space, Statistic, Switch, Table, Tag, Tooltip, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { EyeInvisibleOutlined, EyeOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';

import { useIsMaster, useMachineUsage, useMachines, useNodes, useOverview } from '@/api/queries';
import type { ClusterNode, Machine, MachineStatus, Overview } from '@/api/types';
import ErrorAlert from '@/components/ErrorAlert';
import { CheckTags, ResourceTags, resourceRows } from '@/components/FleetTags';
import { JoinCommandButton } from '@/components/JoinCommand';
import { MachineActions } from '@/components/MachineActions';
import { IdleCount, UsageTag } from '@/components/UsageTag';
import { offUsage } from '@/utils/machineUsage';
import MachineDrawer from '@/components/MachineDrawer';
import { RelayPathCell, useRelayPaths } from '@/components/RelayPath';
import { useRuntimeColumns } from '@/components/MachineCells';
import { usePaging } from '@/hooks/usePaging';
import StatusCell from '@/components/StatusDot';
import { secondsSince, useNow, useRelativeTime } from '@/hooks/useRelativeTime';
import { formatDateTime } from '@/utils/format';
import AddMachineModal from './AddMachineModal';
import MachineCodeCell from './MachineCodeCell';
import StackCard from './StackCard';
import './NodesPage.css';

// Heartbeat агента - раз в несколько секунд; дольше этого молчания - машина не на связи.
export const NODE_STALE_SECONDS = 90;

export function nodeStatus(n: ClusterNode, now: number): MachineStatus {
  const age = secondsSince(n.last_seen_at, now);
  if (age === null) return 'unknown';
  return age <= NODE_STALE_SECONDS ? 'online' : 'offline';
}

export interface FleetCounts {
  total: number;
  online: number;
  silent: number;
  disabled: number;
}

// Итоги для карточек - по включённым машинам. Мастер считает total и online по всем
// машинам (silent - уже только по включённым), поэтому, пока список обзора полный,
// total и online пересчитываются по нему; обрезанный список (больше 500 машин) - итоги
// мастера как есть, без подписи о выключенных.
export function fleetCounts(o: Pick<Overview, 'machines' | 'data' | 'truncated'>): FleetCounts {
  const m = o.machines;
  if (o.truncated) return { total: m.total, online: m.online, silent: m.silent, disabled: 0 };
  const on = o.data.filter((x) => x.enabled);
  return {
    total: on.length,
    online: on.filter((x) => x.runtime_status === 'online' || x.runtime_status === 'degraded').length,
    silent: m.silent,
    disabled: o.data.length - on.length,
  };
}

// Карточки над таблицей: всего машин, с агентом в сети, не в сети (молчат дольше 10 минут) -
// по включённым; есть выключенные - мелкая подпись «ещё N выключено».
function FleetCounters() {
  const { t } = useTranslation();
  const overview = useOverview();
  if (!overview.data) return null;
  const m = fleetCounts(overview.data);
  return (
    <Row gutter={[16, 16]} style={{ marginBottom: 16 }} data-testid="fleet-counters">
      <Col xs={8}>
        <Card size="small">
          <Statistic title={t('nodes.total')} value={m.total} />
          {m.disabled > 0 && (
            <Typography.Text type="secondary" style={{ fontSize: 12 }} data-testid="fleet-disabled-count">
              {t('nodes.moreDisabled', { count: m.disabled })}
            </Typography.Text>
          )}
        </Card>
      </Col>
      <Col xs={8}>
        <Card size="small">
          <Statistic title={t('nodes.online')} value={m.online} styles={{ content: { color: 'var(--ant-color-success)' } }} />
        </Card>
      </Col>
      <Col xs={8}>
        <Card size="small">
          <Statistic
            title={t('nodes.offline')}
            value={m.silent}
            styles={{ content: m.silent > 0 ? { color: 'var(--ant-color-error)' } : undefined }}
          />
        </Card>
      </Col>
    </Row>
  );
}

// Версии telemt и mtg-multi сюда не входят: они в «Версиях и обновлениях» ниже.
const RUNTIME_KEYS = ['status', 'cpu', 'mem', 'disk', 'uptime', 'connections', 'online'] as const;

function FleetMachines({ showDisabled }: { showDisabled: boolean }) {
  const { t } = useTranslation();
  const now = useNow();
  const relative = useRelativeTime();
  const isMaster = useIsMaster();
  const [adding, setAdding] = useState(false);
  const [opened, setOpened] = useState<Machine | null>(null);
  const paging = usePaging(20);
  // Выключенные отфильтровывает мастер (enabled=true), чтобы пагинация и total сходились.
  const machines = useMachines(paging.pageSize, paging.offset, showDisabled ? undefined : true);
  const baseCols = useRuntimeColumns([...RUNTIME_KEYS]);
  const usage = useMachineUsage();
  // Статусы пар «релей - своя нода» (/api/v1/pairs) для ячейки «Релей».
  const paths = useRelayPaths();
  // Подключения и онлайн у машин без клиентов - серым прочерком.
  const runtimeCols = useMemo(
    () =>
      baseCols.map((c) =>
        c.key === 'connections' || c.key === 'online'
          ? { ...c, render: (v: unknown, m: Machine, i: number) => <IdleCount usage={usage.get(m.code)} count={c.key === 'connections' ? m.connections : m.users_online}>{c.render?.(v, m, i) as React.ReactNode}</IdleCount> }
          : c,
      ),
    [baseCols, usage],
  );
  // Страница за пределами нового total после смены фильтра поджимается usePaging.
  const { syncTotal } = paging;
  const total = machines.data?.paging.total;
  useEffect(() => syncTotal(total), [syncTotal, total]);

  const columns = useMemo<ColumnsType<Machine>>(
    () => [
      {
        title: t('nodes.code'),
        dataIndex: 'code',
        width: 170,
        render: (v: string, m) => (
          <MachineCodeCell code={v} kind={m.kind} enabled={m.enabled} extra={<UsageTag usage={usage.get(m.code)} />} />
        ),
      },
      ...runtimeCols,
      {
        title: (
          <Tooltip title={t('fleet.pathColumnHint')}>
            <span>{t('fleet.pathColumn')}</span>
          </Tooltip>
        ),
        key: 'path',
        dataIndex: 'relay_code',
        width: 190,
        render: (_v: string | undefined, m) => <RelayPathCell m={m} path={paths.get(m.code)} />,
      },
      {
        title: t('fleet.agent'),
        width: 150,
        render: (_v, m) =>
          m.agent_version || m.via ? (
            <div className="name-cell">
              <span className="mono">{m.agent_version ?? '-'}</span>
              {m.via && <span className="remark">{t('fleet.via', { code: m.via })}</span>}
            </div>
          ) : (
            <Typography.Text type="secondary">-</Typography.Text>
          ),
      },
      {
        title: t('fleet.lastSeen'),
        dataIndex: 'seen_at',
        width: 140,
        render: (v: string | null) =>
          v ? (
            <Tooltip title={formatDateTime(v)}>{relative(secondsSince(v, now))}</Tooltip>
          ) : (
            <Typography.Text type="secondary">{t('fleet.noAgent')}</Typography.Text>
          ),
      },
      {
        title: t('fleet.checks'),
        width: 200,
        render: (_v, m) => <CheckTags checks={m.checks} />,
      },
      {
        title: t('fleet.resources'),
        render: (_v, m) => <ResourceTags rows={resourceRows(m.resources, m.observed)} />,
      },
      {
        title: t('common.actions'),
        width: 270,
        render: (_v, m) => (
          <Space size={12}>
            <MachineActions m={m} />
            <JoinCommandButton code={m.code} hasAgent={m.seen_at !== null} />
          </Space>
        ),
      },
    ],
    [t, now, relative, runtimeCols, usage, paths],
  );

  return (
    <Card
      title={t('nodes.fleetTitle')}
      extra={
        <Space wrap>
          <Typography.Text type="secondary">{t('nodes.fleetHint')}</Typography.Text>
          <Tooltip title={isMaster ? undefined : t('role.writeOnMaster')}>
            <Button type="primary" icon={<PlusOutlined />} disabled={!isMaster} onClick={() => setAdding(true)}>
              {t('addMachine.open')}
            </Button>
          </Tooltip>
        </Space>
      }
      style={{ marginBottom: 16 }}
      data-testid="fleet-machines"
    >
      <AddMachineModal open={adding} onClose={() => setAdding(false)} />
      {machines.isError && <ErrorAlert error={machines.error} onRetry={() => machines.refetch()} />}
      <Table<Machine>
        rowKey="code"
        size="middle"
        columns={columns}
        dataSource={machines.data?.data ?? []}
        loading={machines.isPending || (machines.isFetching && machines.isPlaceholderData)}
        scroll={{ x: 1970 }}
        locale={{ emptyText: machines.isSuccess ? t('nodes.fleetEmpty') : <span /> }}
        pagination={paging.pagination(total)}
        rowClassName={(m) => (offUsage(usage.get(m.code)) ? 'row-off' : '')}
        onRow={(m) => ({ onClick: () => setOpened(m), style: { cursor: 'pointer' } })}
      />
      {/* Свежие данные машины после автообновления списка, если она ещё на странице. */}
      <MachineDrawer
        machine={opened && (machines.data?.data.find((m) => m.code === opened.code) ?? opened)}
        onClose={() => setOpened(null)}
      />
    </Card>
  );
}

export default function NodesPage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const nodes = useNodes();
  // Кнопка «Обновить» - для обоих разделов.
  const fleetKey = (k: unknown) => k === 'machines' || k === 'nodes' || k === 'overview' || k === 'stack';
  const fetching = useIsFetching({ predicate: (q) => fleetKey(q.queryKey[0]) });
  const refreshAll = () => qc.invalidateQueries({ predicate: (q) => fleetKey(q.queryKey[0]) });
  const now = useNow();
  const relative = useRelativeTime();
  const [showAddress, setShowAddress] = useState(false);
  // Выключенные машины по умолчанию скрыты из таблиц машин и версий.
  const [showDisabled, setShowDisabled] = useState(false);

  const columns = useMemo<ColumnsType<ClusterNode>>(
    () => [
      {
        title: t('nodes.code'),
        dataIndex: 'code',
        render: (v: string, n) => (
          <div className="name-cell">
            <span className="name">{v}</span>
            {n.name && n.name !== v && <span className="remark">{n.name}</span>}
          </div>
        ),
      },
      {
        title: t('nodes.role'),
        dataIndex: 'role',
        render: (v: string) => <Tag color={v === 'master' ? 'blue' : 'default'}>{v}</Tag>,
      },
      {
        title: (
          <span className="address-header">
            {t('nodes.address')}
            <Tooltip title={t('nodes.toggleAddress')}>
              <Button
                type="text"
                size="small"
                aria-label={t('nodes.toggleAddress')}
                icon={showAddress ? <EyeOutlined /> : <EyeInvisibleOutlined />}
                onClick={() => setShowAddress((v) => !v)}
              />
            </Tooltip>
          </span>
        ),
        dataIndex: 'address',
        ellipsis: true,
        render: (v: string) => <span className={`mono ${showAddress ? 'address-visible' : 'address-hidden'}`}>{v || '-'}</span>,
      },
      {
        title: t('nodes.status'),
        render: (_v, n) => (n.enabled ? <StatusCell status={nodeStatus(n, now)} /> : <Tag>{t('nodes.disabled')}</Tag>),
      },
      {
        title: t('nodes.lastSeen'),
        dataIndex: 'last_seen_at',
        render: (v: string | null) => (
          <Tooltip title={v ? formatDateTime(v) : undefined}>{relative(secondsSince(v, now))}</Tooltip>
        ),
      },
    ],
    [t, showAddress, now, relative],
  );

  return (
    <>
      <div className="page-header">
        <h1>{t('menu.nodes')}</h1>
        <Space wrap>
          <Tooltip title={t('nodes.showDisabledHint')}>
            <label className="show-disabled">
              <Switch size="small" checked={showDisabled} onChange={setShowDisabled} data-testid="show-disabled" />
              <span>{t('nodes.showDisabled')}</span>
            </label>
          </Tooltip>
          <Button icon={<ReloadOutlined />} onClick={() => void refreshAll()} loading={fetching > 0}>
            {t('common.refresh')}
          </Button>
        </Space>
      </div>
      <FleetCounters />
      <FleetMachines showDisabled={showDisabled} />
      <StackCard showDisabled={showDisabled} />
      <Card
        title={t('nodes.clusterTitle')}
        extra={<Typography.Text type="secondary">{t('nodes.clusterHint')}</Typography.Text>}
        data-testid="cluster-nodes"
      >
        {nodes.isError && <ErrorAlert error={nodes.error} onRetry={() => nodes.refetch()} />}
        <Table<ClusterNode>
          rowKey="code"
          size="middle"
          columns={columns}
          dataSource={nodes.data?.nodes ?? []}
          loading={nodes.isPending}
          pagination={false}
          scroll={{ x: 640 }}
          locale={{ emptyText: nodes.isSuccess ? t('nodes.clusterEmpty') : <span /> }}
        />
      </Card>
    </>
  );
}
