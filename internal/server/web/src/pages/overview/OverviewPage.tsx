// «Обзор» - что требует внимания. Сверху строка-итог («Всё работает» или «N проблем» с
// самой давней), плитки итогов (машины, подключения, сертификаты; на узком экране -
// строка чипов под списком проблем), список проблем по машинам (агент молчит или не
// установлен, продукт не отвечает, ревизия не применилась или ещё не дошла - бывший
// «Дрейф»; аварии пути: нода не прошла вход релея или не видит Telegram, релей упал,
// без своих нод или пришёл через чужой мост), последние тревоги мини-таблицей и
// ошибки журнала за сутки. Сами машины
// с нагрузкой - на экране «Машины». Данные машин - /api/v1/overview (там же пробы нод),
// статусы пар - /api/v1/pairs; обновление раз в 30 секунд.

import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import { Alert, Button, Card, Col, Grid, Row, Space, Statistic, Table, Tag, Tooltip, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { ReloadOutlined } from '@ant-design/icons';

import { useEvents, useMachineUsage, useOverview, usePairs } from '@/api/queries';
import type { Machine, MachineEvent, Overview } from '@/api/types';
import ErrorAlert from '@/components/ErrorAlert';
import { KindTag } from '@/components/FleetTags';
import LogErrorsTable from '@/components/LogErrorsTable';
import MachineDrawer from '@/components/MachineDrawer';
import type { MachineTab } from '@/components/MachineDrawer';
import { secondsSince, useNow, useRelativeTime } from '@/hooks/useRelativeTime';
import { EventKindTag, useSpan } from '@/pages/events/EventsPage';
import { formatDateTime } from '@/utils/format';
import { PROBLEM_COLOR, PROBLEM_TAB, fleetProblems } from '@/utils/problems';
import type { Problem, ProblemKind } from '@/utils/problems';
import './OverviewPage.css';

export { fleetProblems } from '@/utils/problems';
export type { Problem, ProblemKind } from '@/utils/problems';

const DANGER_DETAIL = new Set<ProblemKind>(['apply_failed', 'path_down', 'telegram_down']);

// Самая давняя проблема, длительность которой видна из данных: машина молчит с
// последнего отчёта (seen_at или runtime_seen_at - что свежее). null - вычислить нечем.
export function oldestSilent(problems: Problem[], now: number): { code: string; sec: number } | null {
  let best: { code: string; sec: number } | null = null;
  for (const p of problems) {
    if (p.kind !== 'silent') continue;
    const last = Math.max(Date.parse(p.machine.seen_at ?? '') || 0, Date.parse(p.machine.runtime_seen_at ?? '') || 0);
    if (!last) continue;
    const sec = Math.max(0, Math.floor((now - last) / 1000));
    if (!best || sec > best.sec) best = { code: p.machine.code, sec };
  }
  return best;
}

// Строка-итог: зелёная «Всё работает» или «N проблем» - красная, если среди них есть
// авария (цвет error), иначе оранжевая; плюс самая давняя, если её длительность известна.
function Summary({ problems }: { problems: Problem[] }) {
  const { t } = useTranslation();
  const now = useNow(30_000);
  const span = useSpan();
  if (problems.length === 0) {
    return <Alert type="success" showIcon data-testid="overview-summary" style={{ marginBottom: 16 }} title={t('overview.allOk')} />;
  }
  const danger = problems.some((p) => PROBLEM_COLOR[p.kind] === 'error');
  const oldest = oldestSilent(problems, now);
  return (
    <Alert
      type={danger ? 'error' : 'warning'}
      showIcon
      data-testid="overview-summary"
      style={{ marginBottom: 16 }}
      title={
        <Space size={[12, 0]} wrap>
          <strong>{t('overview.problemsCount', { count: problems.length })}</strong>
          {oldest && <span>{t('overview.oldestSilent', { code: oldest.code, d: span(oldest.sec) })}</span>}
        </Space>
      }
    />
  );
}

function Tile({
  title,
  extra,
  testId,
  onClick,
  children,
}: {
  title: string;
  extra?: React.ReactNode;
  testId: string;
  onClick?: () => void;
  children: React.ReactNode;
}) {
  return (
    <Card size="small" title={title} extra={extra} data-testid={testId} hoverable={!!onClick} onClick={onClick} className="overview-tile">
      <Space size={24} wrap>
        {children}
      </Space>
    </Card>
  );
}

const red = (n: number) => (n > 0 ? { content: { color: 'var(--ant-color-error)' } } : undefined);
const orange = (n: number) => (n > 0 ? { content: { color: 'var(--ant-color-warning)' } } : undefined);

// Плитки итогов на широком экране. «Проблемы» отдельной плиткой нет - их считает
// строка-итог, а список - «Требует внимания».
function Tiles({ o }: { o: Overview }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  return (
    <Row gutter={[16, 16]} style={{ marginBottom: 16 }}>
      <Col xs={24} sm={12} xl={8}>
        <Tile title={t('overview.machines')} testId="tile-machines" onClick={() => navigate('/nodes')}>
          <Statistic title={t('overview.total')} value={o.machines.total} />
          <Statistic title={t('overview.agentsOnline')} value={o.machines.online} styles={{ content: { color: 'var(--ant-color-success)' } }} />
          <Statistic title={t('overview.agentsSilent')} value={o.machines.silent} styles={red(o.machines.silent)} />
        </Tile>
      </Col>
      <Col xs={24} sm={12} xl={8}>
        <Tile title={t('overview.connections')} testId="tile-connections" onClick={() => navigate('/connections')}>
          <Statistic title={t('overview.total')} value={o.connections.total} />
          <Statistic title={t('overview.usersOnline')} value={o.connections.users_online} />
        </Tile>
      </Col>
      <Col xs={24} sm={24} xl={8}>
        <Tile
          title={t('overview.certs')}
          testId="tile-certs"
          extra={o.certs ? <Typography.Text type="secondary">{t('overview.certsOf', { total: o.certs.total })}</Typography.Text> : undefined}
        >
          {o.certs ? (
            <>
              <Statistic title={t('overview.certsExpiring', { days: o.cert_warn_days })} value={o.certs.expiring} styles={red(o.certs.expiring)} />
              <Statistic title={t('overview.certsMissing')} value={o.certs.missing} styles={orange(o.certs.missing)} />
            </>
          ) : (
            <Typography.Text type="secondary">{t('overview.certsOff')}</Typography.Text>
          )}
        </Tile>
      </Col>
    </Row>
  );
}

// Узкий экран: те же итоги одной строкой чипов под «Требует внимания».
function Chips({ o }: { o: Overview }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  return (
    <div className="overview-chips" data-testid="overview-chips">
      <Tag className="overview-chip" onClick={() => navigate('/nodes')} data-testid="chip-machines">
        {t('overview.chipMachines', { total: o.machines.total })}
        {o.machines.silent > 0 && <Typography.Text type="danger"> · {t('overview.chipSilent', { n: o.machines.silent })}</Typography.Text>}
      </Tag>
      <Tag className="overview-chip" onClick={() => navigate('/connections')} data-testid="chip-connections">
        {t('overview.chipConnections', { total: o.connections.total, online: o.connections.users_online })}
      </Tag>
      {o.certs && (o.certs.expiring > 0 || o.certs.missing > 0) && (
        <Tag className="overview-chip" color={o.certs.expiring > 0 ? 'error' : 'warning'} data-testid="chip-certs">
          {t('overview.chipCerts', { expiring: o.certs.expiring, missing: o.certs.missing })}
        </Tag>
      )}
    </div>
  );
}

const RECENT_EVENTS = 5;

// «Последние тревоги» мини-таблицей: когда (абсолютное - в подсказке), машина, вид,
// текст с многоточием (полный - в подсказке).
function RecentEvents({ events }: { events: MachineEvent[] }) {
  const { t } = useTranslation();
  const now = useNow();
  const relative = useRelativeTime();
  const columns = useMemo<ColumnsType<MachineEvent>>(
    () => [
      {
        key: 'at',
        width: 130,
        render: (_v, e) => (
          <Tooltip title={formatDateTime(e.at)}>
            <Typography.Text type="secondary">{relative(secondsSince(e.at, now))}</Typography.Text>
          </Tooltip>
        ),
      },
      {
        key: 'machine',
        width: 90,
        render: (_v, e) => (
          <Typography.Text strong className="mono">
            {e.machine}
          </Typography.Text>
        ),
      },
      { key: 'kind', width: 190, render: (_v, e) => <EventKindTag kind={e.kind} /> },
      {
        key: 'detail',
        ellipsis: { showTitle: false },
        render: (_v, e) =>
          e.detail ? (
            <Tooltip title={e.detail} placement="topLeft">
              <span data-testid={`event-detail-${e.id}`}>{e.detail}</span>
            </Tooltip>
          ) : null,
      },
    ],
    [now, relative],
  );
  return (
    <Table<MachineEvent>
      rowKey="id"
      size="small"
      showHeader={false}
      tableLayout="fixed"
      columns={columns}
      dataSource={events}
      pagination={false}
      scroll={{ x: 560 }}
      locale={{ emptyText: t('events.empty') }}
    />
  );
}

export default function OverviewPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const overview = useOverview();
  const events = useEvents();
  const [opened, setOpened] = useState<{ m: Machine; tab: MachineTab } | null>(null);
  const o = overview.data;
  const usage = useMachineUsage();
  // Та же страница пар, что у таблицы машин (useRelayPaths): 100 пар - это 100 релеев.
  const pairs = usePairs(100, 0);
  const problems = useMemo(
    () => fleetProblems(o?.data ?? [], (c) => usage.get(c) === 'retired', pairs.data?.data ?? []),
    [o, usage, pairs.data],
  );
  const recent = (events.data?.data ?? []).slice(0, RECENT_EVENTS);
  // До первого замера брейкпоинтов (md ещё undefined) считаем экран широким.
  const narrow = Grid.useBreakpoint().md === false;

  const columns: ColumnsType<Problem> = [
    {
      title: t('nodes.code'),
      key: 'code',
      width: 150,
      render: (_v, p) => (
        <Space size={6}>
          <KindTag kind={p.machine.kind} />
          <Typography.Text strong className="mono">
            {p.machine.code}
          </Typography.Text>
        </Space>
      ),
    },
    {
      title: t('overview.problem'),
      key: 'kind',
      width: 210,
      render: (_v, p) => <Tag color={PROBLEM_COLOR[p.kind]}>{t(`overview.problemKind.${p.kind}`)}</Tag>,
    },
    {
      title: t('overview.problemDetail'),
      key: 'detail',
      render: (_v, p) => (
        <Space size={6} wrap>
          {p.resource && <span className="mono">{p.resource}</span>}
          {p.entry && <Typography.Text type="danger">{t('overview.entryFailed', p.entry)}</Typography.Text>}
          {p.detail && <Typography.Text type={DANGER_DETAIL.has(p.kind) ? 'danger' : 'secondary'}>{p.detail}</Typography.Text>}
        </Space>
      ),
    },
  ];

  const problemsCard = (
    <Card
      title={t('overview.problemsTitle')}
      extra={<Typography.Text type="secondary">{t('overview.problemsHint')}</Typography.Text>}
      style={{ marginBottom: 16 }}
      data-testid="overview-problems"
    >
      <Table<Problem>
        rowKey={(p) => `${p.machine.code}/${p.kind}/${p.resource ?? p.key ?? ''}`}
        size="small"
        columns={columns}
        dataSource={problems}
        loading={overview.isPending}
        pagination={problems.length > 20 ? { pageSize: 20 } : false}
        scroll={{ x: 640 }}
        locale={{ emptyText: overview.isSuccess ? t('overview.noProblems') : <span /> }}
        onRow={(p) => ({ onClick: () => setOpened({ m: p.machine, tab: PROBLEM_TAB[p.kind] }), style: { cursor: 'pointer' } })}
      />
    </Card>
  );

  return (
    <>
      <div className="page-header">
        <h1>{t('menu.overview')}</h1>
        <Button icon={<ReloadOutlined />} onClick={() => overview.refetch()} loading={overview.isFetching}>
          {t('common.refresh')}
        </Button>
      </div>
      {overview.isError && <ErrorAlert error={overview.error} onRetry={() => overview.refetch()} />}
      {o && <Summary problems={problems} />}
      {/* Узкий экран: сначала что чинить, итоги - строкой чипов ниже. */}
      {narrow ? (
        <>
          {problemsCard}
          {o && <Chips o={o} />}
        </>
      ) : (
        <>
          {o && <Tiles o={o} />}
          {problemsCard}
        </>
      )}
      {o?.truncated && (
        <Alert type="info" showIcon style={{ marginBottom: 16 }} title={t('overview.truncated', { n: o.data.length, total: o.machines.total })} />
      )}
      <Card
        title={t('overview.recentEvents')}
        extra={
          <Button type="link" onClick={() => navigate('/events')}>
            {t('overview.allEvents')}
          </Button>
        }
        style={{ marginBottom: 16 }}
        data-testid="overview-events"
      >
        {events.isError && <ErrorAlert error={events.error} onRetry={() => events.refetch()} />}
        {recent.length === 0 ? (
          <Typography.Text type="secondary">{events.isSuccess ? t('events.empty') : ''}</Typography.Text>
        ) : (
          <RecentEvents events={recent} />
        )}
      </Card>
      <Card title={t('overview.logErrors')} extra={<Typography.Text type="secondary">{t('overview.logErrorsHint')}</Typography.Text>} data-testid="overview-log-errors">
        <LogErrorsTable showWindow={false} />
      </Card>
      <MachineDrawer
        key={opened ? `${opened.m.code}-${opened.tab}` : 'none'}
        machine={opened && (o?.data.find((m) => m.code === opened.m.code) ?? opened.m)}
        initialTab={opened?.tab}
        onClose={() => setOpened(null)}
      />
    </>
  );
}
