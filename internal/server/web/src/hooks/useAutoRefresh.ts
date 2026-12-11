// Пауза автообновления всей панели. Каждый хук в api/queries.ts задаёт свой
// refetchInterval, и defaultOptions его не перекрывают. Зато react-query сам не
// опрашивает по интервалу, пока вкладка «не в фокусе» (refetchIntervalInBackground
// нигде не включён), - пауза объявляет вкладку не в фокусе через focusManager.
// Запросы при открытии экрана и мутации работают как обычно; повтор упавшего запроса
// ждёт снятия паузы. Снятие паузы возвращает фокус - устаревшие данные перечитываются.

import { useCallback, useSyncExternalStore } from 'react';
import { focusManager } from '@tanstack/react-query';

let paused = false;
const listeners = new Set<() => void>();

export function isAutoRefreshPaused(): boolean {
  return paused;
}

export function setAutoRefreshPaused(value: boolean) {
  if (paused === value) return;
  paused = value;
  // undefined - фокус снова по видимости вкладки.
  focusManager.setFocused(value ? false : undefined);
  listeners.forEach((l) => l());
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

export function useAutoRefreshPaused(): [boolean, (value: boolean) => void] {
  const value = useSyncExternalStore(subscribe, isAutoRefreshPaused, isAutoRefreshPaused);
  const set = useCallback((v: boolean) => setAutoRefreshPaused(v), []);
  return [value, set];
}
