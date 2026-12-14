// Итоговый статус машины: «в сети» значит лишь «агент шлёт отчёты», а релей с аварией
// пути или нода с несработавшей ревизией тоже шлют. Итог сводит runtime-статус агента и
// проблемы машины (utils/problems.ts) в один уровень: off - агент молчит или не
// установлен, error - авария, warn - продукт не отвечает или ревизия ещё не дошла,
// ok - всё в порядке. Таблица машин, карточка и карта показывают именно его.

import { useMemo } from 'react';
import type { TFunction } from 'i18next';

import { useOverview, usePairs, useServers } from '@/api/queries';
import type { Machine, RuntimeStatus } from '@/api/types';
import { machineUsage } from '@/utils/machineUsage';
import { fleetProblems } from '@/utils/problems';
import type { Problem, ProblemKind } from '@/utils/problems';

export type HealthLevel = 'ok' | 'warn' | 'error' | 'off' | 'unknown';

export interface MachineHealth {
  level: HealthLevel;
  // Главная причина - она в коротком тексте статуса; без проблем - undefined.
  primary?: Problem;
  // Все проблемы машины, самые тяжёлые первыми.
  reasons: Problem[];
  // Статус агента по runtime-отчёту - мелкой строкой рядом с итогом.
  runtime: RuntimeStatus | 'unknown';
}

// Вес проблемы: тяжёлая побеждает в «главной причине».
const WEIGHT: Record<ProblemKind, number> = {
  silent: 5,
  no_agent: 5,
  path_down: 4,
  telegram_down: 4,
  apply_failed: 4,
  pair_down: 4,
  foreign_bridge: 4,
  degraded: 2,
  behind: 1,
  no_exit: 1,
};

export const problemLevel = (k: ProblemKind): HealthLevel => (WEIGHT[k] >= 5 ? 'off' : WEIGHT[k] >= 4 ? 'error' : 'warn');

const RUNTIME_LEVEL: Record<RuntimeStatus | 'unknown', HealthLevel> = {
  online: 'ok',
  stale: 'warn',
  degraded: 'warn',
  offline: 'off',
  unknown: 'unknown',
};

// Итог машины по её проблемам; без проблем - по runtime-статусу агента.
export function machineHealth(m: Machine, problems: Problem[]): MachineHealth {
  const runtime = m.runtime_status ?? 'unknown';
  const reasons = problems.filter((p) => p.machine.code === m.code).sort((a, b) => WEIGHT[b.kind] - WEIGHT[a.kind]);
  const primary = reasons[0];
  return { level: primary ? problemLevel(primary.kind) : RUNTIME_LEVEL[runtime], primary, reasons, runtime };
}

// Короткий текст итога: «авария: вход pr1», «молчит 6 ч», «отстаёт ревизия»; без
// проблем - статус агента. duration - длительность без «назад» (useDuration).
export function healthText(h: MachineHealth, t: TFunction, duration: (sec: number) => string, now: number = Date.now()): string {
  const p = h.primary;
  if (!p) return t(`status.${h.runtime}`);
  if (p.kind === 'silent') {
    const at = Date.parse(p.machine.runtime_seen_at ?? p.machine.seen_at ?? '');
    if (Number.isNaN(at)) return t('status.silent');
    return t('health.short.silent', { d: duration(Math.max(0, Math.floor((now - at) / 1000))) });
  }
  if (p.kind === 'path_down') {
    const relay = p.probe?.relay_code;
    return relay ? t('health.short.path_down', { relay }) : t('health.short.path_downAny');
  }
  return t(`health.short.${p.kind}`);
}

// Полный текст причины - для подсказки и списка в карточке.
export function reasonText(p: Problem, t: TFunction): string {
  if (p.kind === 'path_down' && p.entry) return t('overview.entryFailed', p.entry);
  const head = t(`overview.problemKind.${p.kind}`) + (p.resource ? ` ${p.resource}` : '');
  return p.detail ? `${head}: ${p.detail}` : head;
}

// Проблемы парка, сгруппированные по машине. Считаются один раз на набор ответов
// (обзор, пары, серверы): ячейка «Статус» каждой строки таблицы зовёт хук сама, и
// без этого кэша fleetProblems пересчитывался бы на каждую строку.
export interface FleetIndex {
  problems: Problem[];
  byCode: Map<string, Problem[]>;
  health: Map<string, MachineHealth>;
  inOverview: Set<string>;
  retired: (code: string) => boolean;
}

let memo: { o: unknown; p: unknown; s: unknown; v: FleetIndex } | null = null;

export function fleetIndex(machines: Machine[] | undefined, pairs: Parameters<typeof fleetProblems>[2] | undefined, servers: Parameters<typeof machineUsage>[0] | undefined): FleetIndex {
  if (memo && memo.o === machines && memo.p === pairs && memo.s === servers) return memo.v;
  const usage = machineUsage(servers ?? []);
  const retired = (c: string) => usage.get(c) === 'retired';
  const ms = machines ?? [];
  const problems = fleetProblems(ms, retired, pairs ?? []);
  const byCode = new Map<string, Problem[]>();
  for (const p of problems) {
    const list = byCode.get(p.machine.code);
    if (list) list.push(p);
    else byCode.set(p.machine.code, [p]);
  }
  const health = new Map<string, MachineHealth>();
  for (const m of ms) health.set(m.code, machineHealth(m, byCode.get(m.code) ?? []));
  // Релей пары, которого нет в обзоре: итог по его проблемам из пары.
  for (const [code, list] of byCode) if (!health.has(code)) health.set(code, machineHealth(list[0].machine, list));
  const v = { problems, byCode, health, inOverview: new Set(ms.map((m) => m.code)), retired };
  memo = { o: machines, p: pairs, s: servers, v };
  return v;
}

function useFleetIndex(): FleetIndex {
  const overview = useOverview();
  const pairs = usePairs(100, 0);
  const servers = useServers({}, 100, 0);
  const o = overview.data?.data;
  const p = pairs.data?.data;
  const s = servers.data?.data;
  return useMemo(() => fleetIndex(o, p, s), [o, p, s]);
}

// Проблемы парка - как их считает «Обзор».
export function useFleetProblems(): Problem[] {
  return useFleetIndex().problems;
}

// Итоговый статус всех машин обзора: код -> итог.
export function useFleetHealth(): Map<string, MachineHealth> {
  return useFleetIndex().health;
}

// Итог одной машины. m - строка экрана (может быть свежее обзора); проблемы - из обзора,
// а если машины в обзоре нет (обзор не загрузился или обрезан) - по ней самой.
export function useMachineHealth(m: Machine): MachineHealth {
  const idx = useFleetIndex();
  return useMemo(() => {
    const fromFleet = idx.byCode.get(m.code) ?? [];
    if (idx.inOverview.has(m.code)) return machineHealth(m, fromFleet);
    const own = fleetProblems([m], idx.retired).filter((p) => !fromFleet.some((f) => f.kind === p.kind && f.key === p.key && f.resource === p.resource));
    return machineHealth(m, [...fromFleet, ...own]);
  }, [idx, m]);
}
