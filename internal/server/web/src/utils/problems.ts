// Проблемы машин парка - общая логика «Обзора», итогового статуса машины (health.ts),
// карточки и карты. Проблема - машина + вид (агент молчит, авария пути, ревизия не
// применилась и т.п.) + подробности; PROBLEM_TAB - вкладка карточки, где видна причина.

import type { ExitProbeResult, Machine, Pair } from '@/api/types';
import type { MachineTab } from '@/components/MachineDrawer';

export type ProblemKind =
  | 'silent'
  | 'no_agent'
  | 'degraded'
  | 'apply_failed'
  | 'behind'
  | 'path_down'
  | 'telegram_down'
  | 'pair_down'
  | 'no_exit'
  | 'foreign_bridge';

export interface Problem {
  machine: Machine;
  kind: ProblemKind;
  // Ресурс для apply_failed / behind.
  resource?: string;
  detail?: string;
  // Различает несколько проблем одного вида у машины (path_down - id пробы).
  key?: string;
  // path_down: что подставить в текст «вход X с ноды Y: ошибка».
  entry?: { name: string; node: string; error: string };
  // path_down: сама проба - карта по relay_code и server_no красит линию пути.
  probe?: ExitProbeResult;
}

// Пробам ноды без свежего runtime-отчёта не верим: молчание и так видно как silent.
export const probesFresh = (m: Machine) => m.runtime_status !== 'offline' && m.runtime_status !== 'stale';

// Проблемы включённых машин; выключенные мастер сознательно не ведёт, выведенные
// (машина за рубежом выведена у всех её серверов) - тоже не проблема. pairs - пары из
// /api/v1/pairs: релей упал (down) или без своих нод (no_exit).
export function fleetProblems(
  machines: Machine[],
  retired: (code: string) => boolean = () => false,
  pairs: Pair[] = [],
): Problem[] {
  const out: Problem[] = [];
  const byCode = new Map(machines.map((m) => [m.code, m]));
  const active = (m: Machine | undefined) => !!m && m.enabled && !retired(m.code);
  for (const m of machines) {
    if (!active(m)) continue;
    if (!m.seen_at) {
      out.push({ machine: m, kind: 'no_agent' });
      continue;
    }
    if (m.runtime_status === 'offline') out.push({ machine: m, kind: 'silent' });
    else if (m.runtime_status === 'degraded') {
      const down = [m.telemt_api_ok === false ? 'telemt' : '', m.mtg_api_ok === false ? 'mtg' : ''].filter(Boolean).join(', ');
      out.push({ machine: m, kind: 'degraded', detail: down || undefined });
    }
    for (const o of m.observed) {
      if (o.status === 'failed') out.push({ machine: m, kind: 'apply_failed', resource: o.resource, detail: o.error });
      else if (o.desired_revision !== null && o.desired_revision !== undefined && o.desired_revision > o.revision)
        out.push({ machine: m, kind: 'behind', resource: o.resource, detail: `${o.revision} → ${o.desired_revision}` });
    }
    if (m.kind === 'relay' && m.foreign_bridge) {
      out.push({ machine: m, kind: 'foreign_bridge', detail: m.relay_via ?? undefined });
    }
    if (!probesFresh(m)) continue;
    for (const p of m.probes ?? []) {
      if (p.ok) continue;
      if (p.kind === 'telegram') {
        out.push({ machine: m, kind: 'telegram_down', key: p.id, detail: p.error || undefined });
        continue;
      }
      // Вход выключенного или выведенного релея - не авария: его не ведём.
      if (p.relay_code && byCode.has(p.relay_code) && !active(byCode.get(p.relay_code))) continue;
      out.push({ machine: m, kind: 'path_down', key: p.id, entry: { name: p.name, node: m.code, error: p.error }, probe: p });
    }
  }
  for (const p of pairs) {
    if (!p.relay || (p.status !== 'down' && p.status !== 'no_exit')) continue;
    // Машина из обзора полнее (её же откроет карточка); релея нет в первых 500 - берём из пары.
    const relay = byCode.get(p.relay.code) ?? p.relay;
    if (!active(relay)) continue;
    out.push({ machine: relay, kind: p.status === 'down' ? 'pair_down' : 'no_exit' });
  }
  return out;
}

export const PROBLEM_COLOR: Record<ProblemKind, string> = {
  silent: 'error',
  no_agent: 'default',
  degraded: 'warning',
  apply_failed: 'error',
  behind: 'processing',
  path_down: 'error',
  telegram_down: 'error',
  pair_down: 'error',
  no_exit: 'warning',
  foreign_bridge: 'error',
};
// Вкладка карточки, где видна причина.
export const PROBLEM_TAB: Record<ProblemKind, MachineTab> = {
  silent: 'check',
  no_agent: 'state',
  degraded: 'state',
  apply_failed: 'resources',
  behind: 'resources',
  path_down: 'probes',
  telegram_down: 'probes',
  pair_down: 'check',
  no_exit: 'state',
  foreign_bridge: 'state',
};
