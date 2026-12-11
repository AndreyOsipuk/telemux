// Источник: форк 3x-ui, frontend/src/pages/nodes/NodeList.tsx, StatusDot/StatusLabel
// (GPL-3.0). Адаптировано под статусы telemux: управляющие узлы кластера
// (online/degraded/offline/unknown), машины флота в паре (ok/behind/failed/...) и
// runtime-статус машины по отчёту агента (online/stale/degraded/offline).

import { Badge, Space } from 'antd';
import type { BadgeProps } from 'antd';
import { useTranslation } from 'react-i18next';

import type { MachineStatus, PairStatus, RuntimeStatus } from '@/api/types';
import type { HealthLevel } from '@/utils/health';
import './StatusDot.css';

export type DotStatus = MachineStatus | PairStatus | RuntimeStatus;

const BADGE: Record<DotStatus, BadgeProps['status']> = {
  online: 'success',
  degraded: 'warning',
  stale: 'warning',
  offline: 'error',
  unknown: 'default',
  ok: 'success',
  behind: 'processing',
  failed: 'error',
  silent: 'warning',
  no_agent: 'default',
  disabled: 'default',
};

const COLOR: Partial<Record<DotStatus, string>> = {
  online: 'var(--ant-color-success)',
  ok: 'var(--ant-color-success)',
  degraded: 'var(--ant-color-warning)',
  stale: 'var(--ant-color-warning)',
  silent: 'var(--ant-color-warning)',
  behind: 'var(--ant-color-primary)',
  offline: 'var(--ant-color-error)',
  failed: 'var(--ant-color-error)',
};

export function StatusDot({ status }: { status: DotStatus }) {
  if (status === 'online' || status === 'ok') return <span className="online-dot" aria-hidden />;
  return <Badge status={BADGE[status]} />;
}

export default function StatusCell({ status }: { status: DotStatus }) {
  const { t } = useTranslation();
  return (
    <Space size={6} data-status={status}>
      <StatusDot status={status} />
      <span style={{ color: COLOR[status] }}>{t(`status.${status}`)}</span>
    </Space>
  );
}

// Итоговый статус машины (utils/health.ts): точка и цвет текста по уровню. off с
// причиной (агент молчит у включённой машины) - красный, без причины - серый.
const LEVEL_BADGE: Record<HealthLevel, BadgeProps['status']> = {
  ok: 'success',
  warn: 'warning',
  error: 'error',
  off: 'default',
  unknown: 'default',
};

export function levelColor(level: HealthLevel, alarm = false): string | undefined {
  if (level === 'ok') return 'var(--ant-color-success)';
  if (level === 'warn') return 'var(--ant-color-warning)';
  if (level === 'error' || (level === 'off' && alarm)) return 'var(--ant-color-error)';
  return 'var(--ant-color-text-tertiary)';
}

export function LevelDot({ level, alarm = false }: { level: HealthLevel; alarm?: boolean }) {
  if (level === 'ok') return <span className="online-dot" aria-hidden />;
  return <Badge status={level === 'off' && alarm ? 'error' : LEVEL_BADGE[level]} />;
}
