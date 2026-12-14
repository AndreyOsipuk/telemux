// Сортировка и фильтры таблицы машин (pages/nodes/machineList.ts) - чистые функции.
import { describe, expect, it } from 'vitest';

import type { Machine } from '@/api/types';
import { filterMachines, formatSort, parseSort, sortMachines } from '@/pages/nodes/machineList';
import { machine, runtimeMachine } from './fleet-fixtures';

const codes = (ms: Machine[]) => ms.map((m) => m.code);
const host = (cpu: number, mem = 10, disk = 10) => ({
  cpu_pct: cpu,
  mem_pct: mem,
  disk_pct: disk,
  load1: 0,
  net_rx_mbps: 0,
  net_tx_mbps: 0,
  uptime_s: 1,
});

describe('parseSort / formatSort', () => {
  it.each([
    { v: 'cpu', want: { key: 'cpu', order: 'ascend' } },
    { v: '-seen', want: { key: 'seen', order: 'descend' } },
    { v: 'uptime', want: undefined },
    { v: '-', want: undefined },
    { v: '', want: undefined },
    { v: undefined, want: undefined },
  ])('$v', ({ v, want }) => {
    expect(parseSort(v)).toEqual(want);
  });

  it('обратно в строку; без порядка или с чужим ключом - пусто', () => {
    expect(formatSort({ key: 'mem', order: 'ascend' })).toBe('mem');
    expect(formatSort({ key: 'mem', order: 'descend' })).toBe('-mem');
    expect(formatSort({ key: 'mem', order: null })).toBeUndefined();
    expect(formatSort({ key: 'path', order: 'ascend' })).toBeUndefined();
    expect(formatSort(undefined)).toBeUndefined();
  });
});

describe('sortMachines', () => {
  const now = Date.now();
  const seen = (sec: number) => new Date(now - sec * 1000).toISOString();
  const ms: Machine[] = [
    runtimeMachine('ps10', { host: host(50, 70, 20), connections: 5, users_online: 1, seen_at: seen(60) }),
    runtimeMachine('ps2', { host: host(90, 10, 80), connections: 40, users_online: 9, runtime_status: 'degraded', seen_at: seen(5) }),
    machine('ps3', { runtime_status: 'offline', seen_at: null }),
    runtimeMachine('ps1', { host: host(10, 40, 50), connections: 0, users_online: 0, runtime_status: 'stale', seen_at: seen(300) }),
  ];

  it('без сортировки - порядок мастера, массив не копируется', () => {
    expect(sortMachines(ms, undefined)).toBe(ms);
  });

  it('код - с учётом чисел (ps2 раньше ps10)', () => {
    expect(codes(sortMachines(ms, { key: 'code', order: 'ascend' }))).toEqual(['ps1', 'ps2', 'ps3', 'ps10']);
    expect(codes(sortMachines(ms, { key: 'code', order: 'descend' }))).toEqual(['ps10', 'ps3', 'ps2', 'ps1']);
  });

  it('статус - от здорового к худшему', () => {
    expect(codes(sortMachines(ms, { key: 'status', order: 'ascend' }))).toEqual(['ps10', 'ps1', 'ps2', 'ps3']);
  });

  it('CPU, память, диск - машина без отчёта ниже любого процента', () => {
    expect(codes(sortMachines(ms, { key: 'cpu', order: 'descend' }))).toEqual(['ps2', 'ps10', 'ps1', 'ps3']);
    expect(codes(sortMachines(ms, { key: 'mem', order: 'ascend' }))).toEqual(['ps3', 'ps2', 'ps1', 'ps10']);
    expect(codes(sortMachines(ms, { key: 'disk', order: 'descend' }))).toEqual(['ps2', 'ps1', 'ps10', 'ps3']);
  });

  it('подключения и онлайн', () => {
    expect(codes(sortMachines(ms, { key: 'connections', order: 'descend' }))).toEqual(['ps2', 'ps10', 'ps3', 'ps1']);
    expect(codes(sortMachines(ms, { key: 'online', order: 'descend' }))).toEqual(['ps2', 'ps10', 'ps3', 'ps1']);
  });

  it('«видели» - свежие сверху, без агента - в конце', () => {
    expect(codes(sortMachines(ms, { key: 'seen', order: 'ascend' }))).toEqual(['ps2', 'ps10', 'ps1', 'ps3']);
  });

  it('исходный массив не меняется', () => {
    const before = codes(ms);
    sortMachines(ms, { key: 'cpu', order: 'ascend' });
    expect(codes(ms)).toEqual(before);
  });
});

describe('filterMachines', () => {
  const ms = [machine('ps2'), machine('ps12'), machine('pr1', { kind: 'relay' }), machine('PS7', { kind: 'panel' })];

  it('поиск по коду - подстрока без учёта регистра и пробелов по краям', () => {
    expect(codes(filterMachines(ms, { q: ' ps' }))).toEqual(['ps2', 'ps12', 'PS7']);
    expect(codes(filterMachines(ms, { q: '2' }))).toEqual(['ps2', 'ps12']);
    expect(codes(filterMachines(ms, { q: '' }))).toEqual(codes(ms));
  });

  it('вид и проблемы складываются с поиском', () => {
    expect(codes(filterMachines(ms, { kind: 'relay' }))).toEqual(['pr1']);
    expect(codes(filterMachines(ms, { problems: new Set(['ps12', 'pr1']) }))).toEqual(['ps12', 'pr1']);
    expect(codes(filterMachines(ms, { q: 'ps', problems: new Set(['ps12', 'pr1']) }))).toEqual(['ps12']);
    expect(codes(filterMachines(ms, { problems: new Set() }))).toEqual([]);
  });
});
