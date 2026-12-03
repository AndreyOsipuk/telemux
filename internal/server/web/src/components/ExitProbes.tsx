// Пробы выхода (спецификация relay-via-exit, R10): нода раз в минуту проходит
// TLS-рукопожатием входы своих релеев и проверяет TCP до DC Telegram. Результаты
// последнего runtime-отчёта - поле probes машины из /api/v1/machines. Вкладка «Пробы»
// карточки машины: «вход - цель - результат - мс - когда», у провала - текст ошибки.

import { useTranslation } from 'react-i18next';
import { Alert, Space, Table, Tag, Tooltip, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';

import type { ExitProbeResult, Machine } from '@/api/types';
import { secondsSince, useNow, useRelativeTime } from '@/hooks/useRelativeTime';
import { formatDateTime } from '@/utils/format';

export interface ProbesSummary {
  entryOk: number;
  entryTotal: number;
  // undefined - пробы Telegram в отчёте нет.
  telegramOk?: boolean;
}

export function probesSummary(probes: ExitProbeResult[]): ProbesSummary {
  const entries = probes.filter((p) => p.kind === 'relay_entry');
  const tg = probes.find((p) => p.kind === 'telegram');
  return { entryOk: entries.filter((p) => p.ok).length, entryTotal: entries.length, telegramOk: tg?.ok };
}

// Провалы - первыми, дальше входы релеев по имени, Telegram - в конце.
export function sortProbes(probes: ExitProbeResult[]): ExitProbeResult[] {
  return [...probes].sort(
    (a, b) =>
      Number(a.ok) - Number(b.ok) ||
      Number(a.kind === 'telegram') - Number(b.kind === 'telegram') ||
      a.name.localeCompare(b.name),
  );
}

function ProbeResult({ p }: { p: ExitProbeResult }) {
  const { t } = useTranslation();
  return (
    <Space orientation="vertical" size={2}>
      <Tag color={p.ok ? 'success' : 'error'}>{p.ok ? t('probes.ok') : t('probes.failed')}</Tag>
      {!p.ok && p.error && <Typography.Text type="danger">{p.error}</Typography.Text>}
      {/* У telegram при ok=true в error - недоступные DC: не тревога, но видно. */}
      {p.ok && p.error && (
        <Typography.Text type="secondary">{t('probes.dcDown', { error: p.error })}</Typography.Text>
      )}
    </Space>
  );
}

export function ProbesTable({ probes }: { probes: ExitProbeResult[] }) {
  const { t } = useTranslation();
  const now = useNow();
  const relative = useRelativeTime();
  const columns: ColumnsType<ExitProbeResult> = [
    {
      title: t('probes.entry'),
      dataIndex: 'name',
      render: (_v: string, p) => (
        <Space orientation="vertical" size={0}>
          <span className="mono">{p.kind === 'telegram' ? t('probes.telegram') : p.name}</span>
          {p.kind === 'relay_entry' && (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {[p.relay_code, p.server_no !== undefined ? t('probes.server', { no: p.server_no }) : undefined]
                .filter(Boolean)
                .join(' · ')}
            </Typography.Text>
          )}
        </Space>
      ),
    },
    {
      title: t('probes.target'),
      dataIndex: 'target',
      render: (_v: string, p) => (
        <Space orientation="vertical" size={0}>
          <span className="mono">{p.target}</span>
          {p.sni && p.sni !== p.target.split(':')[0] && (
            <Typography.Text type="secondary" className="mono" style={{ fontSize: 12 }}>
              SNI {p.sni}
            </Typography.Text>
          )}
        </Space>
      ),
    },
    { title: t('probes.result'), dataIndex: 'ok', render: (_v: boolean, p) => <ProbeResult p={p} /> },
    { title: t('probes.ms'), dataIndex: 'ms', width: 80, align: 'right', render: (v: number) => <span className="mono">{v}</span> },
    {
      title: t('probes.at'),
      dataIndex: 'at',
      width: 140,
      render: (v: string) => <Tooltip title={formatDateTime(v)}>{relative(secondsSince(v, now))}</Tooltip>,
    },
  ];
  return (
    <Table<ExitProbeResult>
      rowKey="id"
      size="small"
      columns={columns}
      dataSource={sortProbes(probes)}
      pagination={false}
      scroll={{ x: 640 }}
      data-testid="exit-probes"
    />
  );
}

// Вкладка «Пробы» карточки машины.
export function ProbesTab({ m }: { m: Machine }) {
  const { t } = useTranslation();
  const probes = m.probes ?? [];
  if (probes.length === 0) return <Alert type="info" showIcon title={t('probes.empty')} />;
  const s = probesSummary(probes);
  const stale = m.runtime_status === 'offline' || m.runtime_status === 'stale';
  return (
    <Space orientation="vertical" size={12} style={{ width: '100%' }}>
      <Typography.Text type="secondary">{t('probes.hint')}</Typography.Text>
      {stale && <Alert type="warning" showIcon title={t('probes.stale')} />}
      <Space size={6} wrap>
        {s.entryTotal > 0 && (
          <Tag color={s.entryOk === s.entryTotal ? 'success' : 'error'}>
            {t('probes.summary', { ok: s.entryOk, total: s.entryTotal })}
          </Tag>
        )}
        {s.telegramOk !== undefined && (
          <Tag color={s.telegramOk ? 'success' : 'error'}>
            {t('probes.telegram')}: {s.telegramOk ? t('probes.ok') : t('probes.failed')}
          </Tag>
        )}
      </Space>
      <ProbesTable probes={probes} />
    </Space>
  );
}
