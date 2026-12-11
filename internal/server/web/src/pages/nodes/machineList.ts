// Сортировка и фильтры таблицы машин - на клиенте, по текущей странице. Состояние
// живёт в адресе (?q=&kind=&problems=1&sort=-cpu), здесь - чистые функции.

import type { Machine, MachineKind } from '@/api/types';

export const SORT_KEYS = ['code', 'status', 'cpu', 'mem', 'disk', 'connections', 'online', 'seen'] as const;
export type SortKey = (typeof SORT_KEYS)[number];
export type SortOrder = 'ascend' | 'descend';
export interface MachineSort {
  key: SortKey;
  order: SortOrder;
}

export const MACHINE_KINDS: readonly MachineKind[] = ['relay', 'exit', 'panel'];

// «cpu» - по возрастанию, «-cpu» - по убыванию; чужое значение - без сортировки.
export function parseSort(v: string | undefined): MachineSort | undefined {
  if (!v) return undefined;
  const desc = v.startsWith('-');
  const key = (desc ? v.slice(1) : v) as SortKey;
  if (!(SORT_KEYS as readonly string[]).includes(key)) return undefined;
  return { key, order: desc ? 'descend' : 'ascend' };
}

export function formatSort(s: { key?: unknown; order?: SortOrder | null } | undefined): string | undefined {
  if (!s?.order || !(SORT_KEYS as readonly unknown[]).includes(s.key)) return undefined;
  return s.order === 'descend' ? `-${String(s.key)}` : String(s.key);
}

// Статус по возрастанию - от здорового к худшему; без отчёта - в самом конце.
const STATUS_RANK: Record<string, number> = { online: 0, stale: 1, degraded: 2, offline: 3 };
const statusRank = (m: Machine) => (m.runtime_status ? (STATUS_RANK[m.runtime_status] ?? 4) : 4);
// Без отчёта о нагрузке - ниже любого процента.
const pct = (v: number | null | undefined) => (v === null || v === undefined ? -1 : v);
// «Видели» по возрастанию - свежие сверху: сравниваем давность, без агента - самые давние.
const seenAge = (m: Machine) => {
  const t = m.seen_at ? Date.parse(m.seen_at) : NaN;
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : -t;
};

const num = (a: number, b: number) => (a === b ? 0 : a < b ? -1 : 1);

export function compareMachines(key: SortKey): (a: Machine, b: Machine) => number {
  switch (key) {
    case 'code':
      return (a, b) => a.code.localeCompare(b.code, undefined, { numeric: true });
    case 'status':
      return (a, b) => num(statusRank(a), statusRank(b));
    case 'cpu':
      return (a, b) => num(pct(a.host?.cpu_pct), pct(b.host?.cpu_pct));
    case 'mem':
      return (a, b) => num(pct(a.host?.mem_pct), pct(b.host?.mem_pct));
    case 'disk':
      return (a, b) => num(pct(a.host?.disk_pct), pct(b.host?.disk_pct));
    case 'connections':
      return (a, b) => num(a.connections, b.connections);
    case 'online':
      return (a, b) => num(a.users_online, b.users_online);
    case 'seen':
      return (a, b) => num(seenAge(a), seenAge(b));
  }
}

export function sortMachines(ms: Machine[], s: MachineSort | undefined): Machine[] {
  if (!s) return ms;
  const cmp = compareMachines(s.key);
  const sign = s.order === 'descend' ? -1 : 1;
  // Равные остаются в порядке мастера (sort стабилен).
  return [...ms].sort((a, b) => sign * cmp(a, b));
}

export interface MachineFilter {
  q?: string;
  kind?: MachineKind;
  // Коды машин с проблемами; undefined - фильтр выключен.
  problems?: Set<string>;
}

export function filterMachines(ms: Machine[], f: MachineFilter): Machine[] {
  const q = f.q?.trim().toLowerCase();
  return ms.filter(
    (m) =>
      (!q || m.code.toLowerCase().includes(q)) &&
      (!f.kind || m.kind === f.kind) &&
      (!f.problems || f.problems.has(m.code)),
  );
}
