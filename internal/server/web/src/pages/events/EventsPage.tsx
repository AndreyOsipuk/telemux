// «События»: тревоги мастера по машинам (ADR 0007) - машина замолчала (down),
// вернулась (up), агент не смог применить ревизию (apply_failed); по парам «релей -
// своя нода» (ADR 0009) - relay_silent, relay_ok, foreign_bridge, relay_no_exit; по пробам
// выхода (R10) - path_down/path_up (machine - релей, exit - нода, проверявшая вход) и
// telegram_down/telegram_up (machine - нода). Хранение 30 дней.
//
// Два режима: «Инциденты» (по умолчанию) - пары «началось - закончилось» склеены в одну
// строку с длительностью, идущие сверху; «Лента» - события как пришли, новыми первыми.
// Режим, период, машина и вид - в адресе страницы.

import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Button, Card, Segmented, Select, Space, Table, Tag, Tooltip, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { ReloadOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';

import { useEvents } from '@/api/queries';
import type { MachineEvent, MachineEventKind } from '@/api/types';
import ErrorAlert from '@/components/ErrorAlert';
import HintBanner from '@/components/HintBanner';
import { secondsSince, useNow, useRelativeTime } from '@/hooks/useRelativeTime';
import { oneOf, useUrlParams } from '@/hooks/useUrlParams';
import { formatDateTime } from '@/utils/format';
import { buildIncidents, filterIncidents, lastAt, type Incident } from './incidents';

const KINDS: MachineEventKind[] = [
  'down',
  'up',
  'apply_failed',
  'relay_silent',
  'relay_ok',
  'foreign_bridge',
  'relay_no_exit',
  'path_down',
  'path_up',
  'telegram_down',
  'telegram_up',
];
const KIND_COLOR: Record<MachineEventKind, string> = {
  down: 'error',
  up: 'success',
  apply_failed: 'warning',
  relay_silent: 'error',
  relay_ok: 'success',
  foreign_bridge: 'warning',
  relay_no_exit: 'warning',
  path_down: 'error',
  path_up: 'success',
  telegram_down: 'error',
  telegram_up: 'success',
};

const MODES = ['incidents', 'feed'] as const;
type Mode = (typeof MODES)[number];
const PERIODS = ['24h', '7d', '30d'] as const;
type Period = (typeof PERIODS)[number];
const PERIOD_MS: Record<Period, number> = {
  '24h': 86_400_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000,
};
const DEFAULT_PERIOD: Period = '7d';

export function EventKindTag({ kind }: { kind: MachineEventKind }) {
  const { t } = useTranslation();
  return <Tag color={KIND_COLOR[kind] ?? 'default'}>{t(`events.kinds.${kind}`, { defaultValue: kind })}</Tag>;
}

export function filterEvents(events: MachineEvent[], machine?: string, kind?: MachineEventKind, since?: number): MachineEvent[] {
  return events.filter(
    (e) => (!machine || e.machine === machine) && (!kind || e.kind === kind) && (since === undefined || Date.parse(e.at) >= since),
  );
}

// Время в строке инцидента: сегодня - «10:48», иначе с датой «09.12 10:48».
function shortTime(iso: string, now: number): string {
  const d = dayjs(iso);
  return d.isSame(dayjs(now), 'day') ? d.format('HH:mm') : d.format('DD.MM HH:mm');
}

// Длительность двумя единицами: «1 ч 24 мин», «2 д 3 ч», «5 мин».
export function useSpan() {
  const { t } = useTranslation();
  return useMemo(
    () => (sec: number) => {
      const s = Math.max(0, Math.floor(sec));
      const d = Math.floor(s / 86400);
      const h = Math.floor((s % 86400) / 3600);
      const m = Math.floor((s % 3600) / 60);
      if (d > 0) return [t('time.days', { count: d }), h > 0 && t('time.hours', { count: h })].filter(Boolean).join(' ');
      if (h > 0) return [t('time.hours', { count: h }), m > 0 && t('time.minutes', { count: m })].filter(Boolean).join(' ');
      if (m > 0) return t('time.minutes', { count: m });
      return t('time.seconds', { count: s });
    },
    [t],
  );
}

// Когда: относительное время, абсолютное - в подсказке.
function When({ iso, now }: { iso: string; now: number }) {
  const relative = useRelativeTime();
  return (
    <Tooltip title={formatDateTime(iso)}>
      <span style={{ whiteSpace: 'nowrap' }}>{relative(secondsSince(iso, now))}</span>
    </Tooltip>
  );
}

// Период инцидента: «10:48 → 12:12, 1 ч 24 мин», идущий - «идёт 3 ч» красным.
function IncidentSpan({ i, now }: { i: Incident; now: number }) {
  const { t } = useTranslation();
  const span = useSpan();
  if (i.single) return <Typography.Text type="secondary">-</Typography.Text>;
  if (!i.start && i.end) {
    return (
      <Space size={6} wrap>
        <Tooltip title={formatDateTime(i.end.at)}>
          <span className="mono">… → {shortTime(i.end.at, now)}</span>
        </Tooltip>
        <Typography.Text type="secondary" data-testid="start-unknown">
          {t('events.startUnknown')}
        </Typography.Text>
      </Space>
    );
  }
  if (!i.start) return null;
  const startAt = i.start.at;
  if (!i.end) {
    return (
      <Space size={6} wrap>
        <Tooltip title={formatDateTime(startAt)}>
          <span className="mono">{shortTime(startAt, now)} → …</span>
        </Tooltip>
        <Typography.Text type="danger" strong data-testid="ongoing">
          {t('events.ongoing', { d: span((now - Date.parse(startAt)) / 1000) })}
        </Typography.Text>
      </Space>
    );
  }
  const endAt = i.end.at;
  return (
    <Tooltip title={`${formatDateTime(startAt)} → ${formatDateTime(endAt)}`}>
      <span className="mono">
        {shortTime(startAt, now)} → {shortTime(endAt, now)}, {span((Date.parse(endAt) - Date.parse(startAt)) / 1000)}
      </span>
    </Tooltip>
  );
}

const dash = <Typography.Text type="secondary">-</Typography.Text>;

// Текст с многоточием, полный - в подсказке.
function Detail({ text }: { text?: string }) {
  if (!text) return dash;
  return (
    <Typography.Text ellipsis={{ tooltip: text }} style={{ maxWidth: 420 }}>
      {text}
    </Typography.Text>
  );
}

export default function EventsPage() {
  const { t } = useTranslation();
  const now = useNow();
  const q = useEvents();
  const url = useUrlParams();
  const mode = oneOf(url.get('mode'), MODES, 'incidents');
  const period = oneOf(url.get('period'), PERIODS, DEFAULT_PERIOD);
  const machine = url.get('machine');
  const kind = oneOf(url.get('kind'), KINDS);
  const [page, setPage] = useState({ current: 1, pageSize: 20 });

  const all = useMemo(() => q.data?.data ?? [], [q.data]);
  const machines = useMemo(() => [...new Set(all.map((e) => e.machine))].sort(), [all]);
  // Граница периода пересчитывается не чаще минуты: таблица не прыгает каждые 5 секунд.
  const since = Math.floor(now / 60_000) * 60_000 - PERIOD_MS[period];
  const incidents = useMemo(() => buildIncidents(all), [all]);
  const incidentRows = useMemo(() => filterIncidents(incidents, { machine, kind, since }), [incidents, machine, kind, since]);
  const feedRows = useMemo(() => filterEvents(all, machine, kind, since), [all, machine, kind, since]);

  const feedColumns = useMemo<ColumnsType<MachineEvent>>(
    () => [
      {
        title: t('events.at'),
        dataIndex: 'at',
        width: 150,
        render: (v: string) => <When iso={v} now={now} />,
      },
      {
        title: t('events.machine'),
        dataIndex: 'machine',
        width: 120,
        render: (v: string) => (
          <Typography.Text strong className="mono">
            {v}
          </Typography.Text>
        ),
      },
      {
        title: t('events.kind'),
        dataIndex: 'kind',
        width: 200,
        render: (v: MachineEventKind) => <EventKindTag kind={v} />,
      },
      {
        title: t('events.exit'),
        dataIndex: 'exit',
        width: 100,
        render: (v?: string) => (v ? <span className="mono">{v}</span> : dash),
      },
      {
        title: t('events.detail'),
        dataIndex: 'detail',
        render: (v: string) => <Detail text={v} />,
      },
    ],
    [t, now],
  );

  const incidentColumns = useMemo<ColumnsType<Incident>>(
    () => [
      {
        title: t('events.at'),
        key: 'at',
        width: 150,
        render: (_v, i) => <When iso={lastAt(i)} now={now} />,
      },
      {
        title: t('events.machine'),
        dataIndex: 'machine',
        width: 120,
        render: (v: string) => (
          <Typography.Text strong className="mono">
            {v}
          </Typography.Text>
        ),
      },
      {
        title: t('events.kind'),
        dataIndex: 'kind',
        width: 200,
        render: (v: MachineEventKind) => <EventKindTag kind={v} />,
      },
      {
        title: t('events.exit'),
        dataIndex: 'exit',
        width: 100,
        render: (v?: string) => (v ? <span className="mono">{v}</span> : dash),
      },
      {
        title: t('events.span'),
        key: 'span',
        width: 260,
        render: (_v, i) => <IncidentSpan i={i} now={now} />,
      },
      {
        title: t('events.detail'),
        key: 'detail',
        render: (_v, i) => <Detail text={i.start?.detail || i.end?.detail} />,
      },
    ],
    [t, now],
  );

  const setFilter = (patch: Record<string, string | undefined>) => {
    url.set(patch);
    setPage((p) => ({ ...p, current: 1 }));
  };

  const pagination = (total: number) => ({
    ...page,
    total,
    showSizeChanger: true,
    showTotal: (n: number) => t('common.total', { count: n }),
    onChange: (current: number, pageSize: number) => setPage({ current, pageSize }),
  });
  const emptyText = q.isSuccess ? t('events.empty') : <span />;

  return (
    <>
      <div className="page-header">
        <h1>{t('menu.events')}</h1>
        <Button icon={<ReloadOutlined />} onClick={() => q.refetch()} loading={q.isFetching}>
          {t('common.refresh')}
        </Button>
      </div>
      <HintBanner storageKey="events" title={t('events.hint')} />
      {q.isError && <ErrorAlert error={q.error} onRetry={() => q.refetch()} />}
      {q.data?.truncated && <Alert type="warning" showIcon style={{ marginBottom: 16 }} title={t('events.truncated')} />}
      <Card>
        <Space wrap style={{ marginBottom: 16 }}>
          <Segmented<Mode>
            aria-label={t('events.mode')}
            value={mode}
            onChange={(v) => setFilter({ mode: v === 'incidents' ? undefined : v })}
            options={MODES.map((m) => ({
              value: m,
              label: t(`events.modes.${m}`),
            }))}
          />
          <Segmented<Period>
            aria-label={t('events.period')}
            value={period}
            onChange={(v) => setFilter({ period: v === DEFAULT_PERIOD ? undefined : v })}
            options={PERIODS.map((p) => ({
              value: p,
              label: t(`events.periods.${p}`),
            }))}
          />
          <Select<string>
            allowClear
            showSearch
            style={{ width: 180 }}
            placeholder={t('events.filterMachine')}
            aria-label={t('events.filterMachine')}
            value={machine}
            onChange={(v) => setFilter({ machine: v })}
            options={machines.map((m) => ({ value: m, label: m }))}
          />
          <Select<MachineEventKind>
            allowClear
            style={{ width: 220 }}
            placeholder={t('events.filterKind')}
            aria-label={t('events.filterKind')}
            value={kind}
            onChange={(v) => setFilter({ kind: v })}
            options={KINDS.map((k) => ({
              value: k,
              label: t(`events.kinds.${k}`),
            }))}
          />
        </Space>
        {mode === 'incidents' ? (
          <div data-testid="events-incidents">
            <Table<Incident>
              rowKey="key"
              size="middle"
              columns={incidentColumns}
              dataSource={incidentRows}
              loading={q.isPending}
              scroll={{ x: 1100 }}
              locale={{ emptyText }}
              pagination={pagination(incidentRows.length)}
            />
          </div>
        ) : (
          <div data-testid="events-feed">
            <Table<MachineEvent>
              rowKey="id"
              size="middle"
              columns={feedColumns}
              dataSource={feedRows}
              loading={q.isPending}
              scroll={{ x: 900 }}
              locale={{ emptyText }}
              pagination={pagination(feedRows.length)}
            />
          </div>
        )}
      </Card>
    </>
  );
}
