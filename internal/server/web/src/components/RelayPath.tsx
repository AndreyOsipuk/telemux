// Путь «релей - своя нода» (спецификация relay-via-exit, R3): статус пары из
// /api/v1/pairs в ячейке «Релей» таблицы машин. У выхода - его релей и статус
// пары (ok, relay_silent, exit_down), у релея - статус пары (down, no_exit),
// чужой мост и «через мост psN» - через мост какой ноды пришёл последний отчёт
// (relay_via), а также проверки его входов нодами (entry_checks, R10) - одной плашкой
// «входы ok/total» (провал - красным, устаревший отчёт - серым), по нодам - в подсказке.

import { useTranslation } from 'react-i18next';
import { Space, Tag, Tooltip, Typography } from 'antd';

import { usePairs } from '@/api/queries';
import type { EntryCheck, Machine, Pair, PairPathStatus, RelayStatus } from '@/api/types';
import { formatDateTime } from '@/utils/format';

export interface RelayPath {
  relayStatus?: RelayStatus;
  relayLastSeen?: string | null;
  pairStatus?: PairPathStatus;
  foreignBridge?: boolean;
  entryChecks?: EntryCheck[];
}

// relayPaths - статусы пар по коду машины: выход -> его статус в паре, релей -> статус пары.
export function relayPaths(pairs: Pair[]): Map<string, RelayPath> {
  const out = new Map<string, RelayPath>();
  for (const p of pairs) {
    if (!p.relay) continue;
    out.set(p.relay.code, { pairStatus: p.status, foreignBridge: p.foreign_bridge, entryChecks: p.entry_checks });
    for (const e of p.exits) {
      if (e.relay_status) out.set(e.code, { relayStatus: e.relay_status, relayLastSeen: e.relay_last_seen });
    }
  }
  return out;
}

// Пары флота для таблицы машин: страница в 100 пар - это 100 релеев.
export function useRelayPaths(): Map<string, RelayPath> {
  const q = usePairs(100, 0);
  return relayPaths(q.data?.data ?? []);
}

const RELAY_COLOR: Record<RelayStatus, string> = { ok: 'success', relay_silent: 'error', exit_down: 'default' };
const PAIR_COLOR: Record<PairPathStatus, string> = { ok: 'success', down: 'error', no_exit: 'warning' };

export interface EntryChecksTotals {
  // Нод со свежим отчётом, у которых прошли все пробы входов.
  ok: number;
  // Нод со свежим отчётом и хоть одним провалом.
  failed: number;
  // Нод с устаревшим отчётом - их сводке не верить.
  stale: number;
  total: number;
}

export function entryChecksTotals(checks: EntryCheck[]): EntryChecksTotals {
  const r: EntryChecksTotals = { ok: 0, failed: 0, stale: 0, total: checks.length };
  for (const c of checks) {
    if (c.stale) r.stale++;
    else if (c.ok < c.total) r.failed++;
    else r.ok++;
  }
  return r;
}

// Строка подсказки по одной ноде: «вход проверяет psN: ok/total», непрошедшие пробы,
// время отчёта и пометка об устаревшем отчёте.
function EntryCheckLine({ c }: { c: EntryCheck }) {
  const { t } = useTranslation();
  const extra = [
    c.failed.length > 0 ? t('fleet.entryFailed', { names: c.failed.join(', ') }) : undefined,
    c.at ? t('fleet.entryAt', { when: formatDateTime(c.at) }) : undefined,
    c.stale ? t('fleet.entryStale', { exit: c.exit }) : undefined,
  ].filter(Boolean);
  const state = c.stale ? 'stale' : c.ok < c.total ? 'failed' : 'ok';
  return (
    <div data-testid={`entry-check-${c.exit}`} data-state={state}>
      <span className="mono">{t('fleet.entryChecked', { exit: c.exit, ok: c.ok, total: c.total })}</span>
      {extra.length > 0 && <div style={{ opacity: 0.8 }}>{extra.join('. ')}</div>}
    </div>
  );
}

// Сводка проверок входов релея одной плашкой «входы ok/total» (ok - нод, у которых всё
// прошло). Провал хоть у одной ноды - красным, иначе устаревший отчёт - серым, всё
// прошло - зелёным. По нодам - в подсказке.
export function EntryChecksTag({ checks }: { checks: EntryCheck[] }) {
  const { t } = useTranslation();
  const sum = entryChecksTotals(checks);
  const color = sum.failed > 0 ? 'error' : sum.stale > 0 ? 'default' : 'success';
  return (
    <Tooltip
      title={
        <div data-testid="entry-checks-tip">
          <div style={{ marginBottom: 4 }}>{t('fleet.entriesHint')}</div>
          {checks.map((c) => (
            <EntryCheckLine key={c.exit} c={c} />
          ))}
        </div>
      }
    >
      <Tag color={color} data-testid="entry-checks" data-failed={sum.failed} data-stale={sum.stale}>
        {t('fleet.entriesSummary', { ok: sum.ok, total: sum.total })}
      </Tag>
    </Tooltip>
  );
}

export function RelayPathCell({ m, path }: { m: Machine; path?: RelayPath }) {
  const { t } = useTranslation();
  if (m.kind === 'relay') {
    const bad = path?.pairStatus && path.pairStatus !== 'ok' ? path.pairStatus : undefined;
    const checks = path?.entryChecks ?? [];
    if (!bad && !path?.foreignBridge && !m.relay_via && checks.length === 0) return <Typography.Text type="secondary">-</Typography.Text>;
    return (
      <Space size={4} wrap>
        {bad && <Tag color={PAIR_COLOR[bad]}>{t(`fleet.pairStatus.${bad}`)}</Tag>}
        {path?.foreignBridge && <Tag color="error">{t('fleet.foreignBridge')}</Tag>}
        {m.relay_via && (
          <Tooltip title={m.relay_via_at ? `${t('fleet.relayVia')}: ${formatDateTime(m.relay_via_at)}` : t('fleet.relayVia')}>
            <span className="relay-via" data-testid="relay-via">
              {t('fleet.viaBridge', { code: m.relay_via })}
            </span>
          </Tooltip>
        )}
        {checks.length > 0 && <EntryChecksTag checks={checks} />}
      </Space>
    );
  }
  if (!m.relay_code) return <Typography.Text type="secondary">-</Typography.Text>;
  return (
    <Space size={4} wrap>
      <span className="mono">{m.relay_code}</span>
      {path?.relayStatus && (
        <Tooltip
          title={t('fleet.relayLastSeen', { when: path.relayLastSeen ? formatDateTime(path.relayLastSeen) : '-' })}
        >
          <Tag color={RELAY_COLOR[path.relayStatus]}>{t(`fleet.relayStatus.${path.relayStatus}`)}</Tag>
        </Tooltip>
      )}
    </Space>
  );
}
