// Число открытых проблем флота - так же, как их считает «Обзор»: включённые машины
// без выведенных, плюс пары (100 пар - это 100 релеев, та же страница, что у обзора).

import { useMemo } from 'react';

import { useMachineUsage, useOverview, usePairs } from '@/api/queries';
import { fleetProblems } from '@/utils/problems';

export function useFleetProblemCount(): number {
  const overview = useOverview();
  const usage = useMachineUsage();
  const pairs = usePairs(100, 0);
  return useMemo(
    () => fleetProblems(overview.data?.data ?? [], (c) => usage.get(c) === 'retired', pairs.data?.data ?? []).length,
    [overview.data, usage, pairs.data],
  );
}
