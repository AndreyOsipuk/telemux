// Склейка ленты тревог в инциденты: пара «началось - закончилось» одной машины
// (down -> up, relay_silent -> relay_ok и path_down -> path_up с тем же выходом,
// telegram_down -> telegram_up) становится одной строкой с длительностью. Одиночные
// события (apply_failed, foreign_bridge, relay_no_exit) остаются как есть.

import type { MachineEvent, MachineEventKind } from '@/api/types';

// Вид, открывающий инцидент -> вид, закрывающий его.
export const OPEN_TO_CLOSE: Partial<Record<MachineEventKind, MachineEventKind>> = {
  down: 'up',
  relay_silent: 'relay_ok',
  path_down: 'path_up',
  telegram_down: 'telegram_up',
};

const CLOSE_TO_OPEN: Partial<Record<MachineEventKind, MachineEventKind>> = Object.fromEntries(
  Object.entries(OPEN_TO_CLOSE).map(([open, close]) => [close, open]),
);

// У пар релей - нода и проб входа инцидент свой у каждого выхода.
const WITH_EXIT = new Set<MachineEventKind>(['relay_silent', 'path_down']);

export interface Incident {
  key: string;
  machine: string;
  exit?: string;
  // Вид инцидента - открывающий (down, path_down, ...) или вид одиночного события.
  kind: MachineEventKind;
  // Началось; нет - начало раньше загруженной ленты (вышло за хранение или обрезано).
  start?: MachineEvent;
  // Закончилось; нет у незакрытого инцидента и у одиночного события.
  end?: MachineEvent;
  // Одиночное событие без пары.
  single: boolean;
  // Повторы открывающего события, пока инцидент шёл (мастер напомнил ещё раз).
  repeats: number;
}

const pairKey = (kind: MachineEventKind, e: MachineEvent) => `${kind}|${e.machine}|${WITH_EXIT.has(kind) ? (e.exit ?? '') : ''}`;

const byTime = (a: MachineEvent, b: MachineEvent) => a.at.localeCompare(b.at) || a.id - b.id;

// Идёт сейчас: есть начало, нет конца, и это не одиночное событие.
export const isOngoing = (i: Incident) => !i.single && !i.end;

// Момент, по которому инцидент попадает в период и сортируется: конец, иначе начало.
export const lastAt = (i: Incident): string => (i.end ?? i.start)?.at ?? '';

// events - в любом порядке (лента приходит новыми первыми).
export function buildIncidents(events: MachineEvent[]): Incident[] {
  const out: Incident[] = [];
  const open = new Map<string, Incident>();
  for (const e of [...events].sort(byTime)) {
    if (OPEN_TO_CLOSE[e.kind]) {
      const k = pairKey(e.kind, e);
      const cur = open.get(k);
      if (cur) {
        cur.repeats++;
        continue;
      }
      const inc: Incident = { key: `i${e.id}`, machine: e.machine, exit: e.exit, kind: e.kind, start: e, single: false, repeats: 0 };
      open.set(k, inc);
      out.push(inc);
      continue;
    }
    const openKind = CLOSE_TO_OPEN[e.kind];
    if (openKind) {
      const k = pairKey(openKind, e);
      const cur = open.get(k);
      if (cur) {
        cur.end = e;
        open.delete(k);
      } else {
        out.push({ key: `i${e.id}`, machine: e.machine, exit: e.exit, kind: openKind, end: e, single: false, repeats: 0 });
      }
      continue;
    }
    out.push({ key: `i${e.id}`, machine: e.machine, exit: e.exit, kind: e.kind, start: e, single: true, repeats: 0 });
  }
  // Идущие - сверху, дальше всё новыми первыми.
  return out.sort((a, b) => {
    const oa = isOngoing(a) ? 1 : 0;
    const ob = isOngoing(b) ? 1 : 0;
    if (oa !== ob) return ob - oa;
    return lastAt(b).localeCompare(lastAt(a));
  });
}

// Фильтр: вид совпадает с открывающим или закрывающим; период - инцидент шёл хотя бы
// часть периода (идущие - до сих пор).
export function filterIncidents(list: Incident[], opts: { machine?: string; kind?: MachineEventKind; since?: number }): Incident[] {
  return list.filter((i) => {
    if (opts.machine && i.machine !== opts.machine) return false;
    if (opts.kind && opts.kind !== i.kind && opts.kind !== OPEN_TO_CLOSE[i.kind]) return false;
    if (opts.since !== undefined && !isOngoing(i) && Date.parse(lastAt(i)) < opts.since) return false;
    return true;
  });
}
