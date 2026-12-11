// Тесты склейки ленты тревог в инциденты: пары «началось - закончилось» всех видов,
// инцидент у каждого выхода свой, незакрытые сверху, конец без начала (начало раньше
// загруженного), повторы открывающего события, одиночные события, фильтры.
import { describe, expect, it } from 'vitest';

import type { MachineEvent, MachineEventKind } from '@/api/types';
import { OPEN_TO_CLOSE, buildIncidents, filterIncidents, isOngoing } from '@/pages/events/incidents';

let seq = 0;
const ev = (kind: MachineEventKind, machine: string, at: string, exit?: string): MachineEvent => ({
  id: ++seq,
  at: `2026-12-10T${at}:00Z`,
  machine,
  kind,
  detail: `${kind} ${machine}`,
  ...(exit ? { exit } : {}),
});

const brief = (list: ReturnType<typeof buildIncidents>) =>
  list.map((i) => `${i.machine}${i.exit ? `/${i.exit}` : ''}:${i.kind}:${i.start?.at.slice(11, 16) ?? '?'}-${i.end?.at.slice(11, 16) ?? (i.single ? '' : '…')}`);

describe('buildIncidents', () => {
  it.each(Object.entries(OPEN_TO_CLOSE) as [MachineEventKind, MachineEventKind][])('%s -> %s склеиваются в один инцидент', (open, close) => {
    const list = buildIncidents([ev(close, 'ps8', '12:12', 'ps2'), ev(open, 'ps8', '10:48', 'ps2')]);
    expect(list).toHaveLength(1);
    expect(list[0].kind).toBe(open);
    expect(list[0].start?.at).toBe('2026-12-10T10:48:00Z');
    expect(list[0].end?.at).toBe('2026-12-10T12:12:00Z');
    expect(isOngoing(list[0])).toBe(false);
  });

  it('незакрытый инцидент - сверху, остальные новыми первыми', () => {
    const list = buildIncidents([
      ev('down', 'ps1', '08:00'),
      ev('up', 'ps1', '08:30'),
      ev('down', 'ps6', '06:00'),
      ev('down', 'ps2', '09:00'),
      ev('up', 'ps2', '09:10'),
    ]);
    expect(brief(list)).toEqual(['ps6:down:06:00-…', 'ps2:down:09:00-09:10', 'ps1:down:08:00-08:30']);
    expect(isOngoing(list[0])).toBe(true);
  });

  it('path_down разных выходов - разные инциденты; path_up закрывает только свой', () => {
    const list = buildIncidents([
      ev('path_down', 'aeza2', '10:00', 'ps4'),
      ev('path_down', 'aeza2', '10:01', 'ps8'),
      ev('path_up', 'aeza2', '10:30', 'ps4'),
    ]);
    expect(brief(list)).toEqual(['aeza2/ps8:path_down:10:01-…', 'aeza2/ps4:path_down:10:00-10:30']);
  });

  it('down и up разных машин не склеиваются', () => {
    expect(brief(buildIncidents([ev('down', 'ps1', '10:00'), ev('up', 'ps2', '10:05')]))).toEqual(['ps1:down:10:00-…', 'ps2:down:?-10:05']);
  });

  it('конец без начала - начало раньше загруженной ленты', () => {
    const [i] = buildIncidents([ev('telegram_up', 'ps4', '11:00')]);
    expect(i.start).toBeUndefined();
    expect(i.end?.kind).toBe('telegram_up');
    expect(i.kind).toBe('telegram_down');
    expect(isOngoing(i)).toBe(false);
  });

  it('повтор открывающего события, пока инцидент идёт, - тот же инцидент', () => {
    const list = buildIncidents([ev('down', 'ps1', '10:00'), ev('down', 'ps1', '11:00'), ev('up', 'ps1', '12:00')]);
    expect(brief(list)).toEqual(['ps1:down:10:00-12:00']);
    expect(list[0].repeats).toBe(1);
  });

  it('одиночные события (apply_failed, foreign_bridge, relay_no_exit) - как есть', () => {
    const list = buildIncidents([ev('apply_failed', 'ps1', '10:00'), ev('foreign_bridge', 'aeza2', '10:05', 'ps9'), ev('relay_no_exit', 'aeza2', '10:10')]);
    expect(list.every((i) => i.single && !isOngoing(i))).toBe(true);
    expect(list.map((i) => i.kind)).toEqual(['relay_no_exit', 'foreign_bridge', 'apply_failed']);
  });
});

describe('filterIncidents', () => {
  const list = buildIncidents([
    ev('down', 'ps6', '01:00'),
    ev('down', 'ps1', '02:00'),
    ev('up', 'ps1', '03:00'),
    ev('apply_failed', 'ps2', '04:00'),
  ]);

  it('вид совпадает с открывающим или закрывающим', () => {
    expect(filterIncidents(list, { kind: 'up' }).map((i) => i.machine)).toEqual(['ps6', 'ps1']);
    expect(filterIncidents(list, { kind: 'apply_failed' }).map((i) => i.machine)).toEqual(['ps2']);
  });

  it('машина', () => {
    expect(filterIncidents(list, { machine: 'ps1' })).toHaveLength(1);
  });

  it('период: закончившиеся до границы отсекаются, идущие остаются', () => {
    const since = Date.parse('2026-12-10T03:30:00Z');
    expect(filterIncidents(list, { since }).map((i) => i.machine)).toEqual(['ps6', 'ps2']);
  });
});
