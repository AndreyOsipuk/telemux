// Фильтры экрана в адресе (?machine=ps8&period=7d): ссылкой можно поделиться, а «Назад»
// не сбрасывает выбор. Пустое значение и значение по умолчанию из адреса убираются.

import { useCallback } from 'react';
import { useSearchParams } from 'react-router';

export type UrlPatch = Record<string, string | number | null | undefined>;

export function useUrlParams() {
  const [params, setParams] = useSearchParams();
  const get = useCallback((name: string): string | undefined => params.get(name) ?? undefined, [params]);
  // Несколько параметров одним вызовом: два setSearchParams подряд затёрли бы друг друга.
  const set = useCallback(
    (patch: UrlPatch) =>
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [k, v] of Object.entries(patch)) {
            if (v === undefined || v === null || v === '') next.delete(k);
            else next.set(k, String(v));
          }
          return next;
        },
        { replace: true },
      ),
    [setParams],
  );
  return { get, set };
}

// Значение из допустимого списка; чужое или пустое - fallback.
export function oneOf<T extends string>(v: string | undefined, allowed: readonly T[], fallback: T): T;
export function oneOf<T extends string>(v: string | undefined, allowed: readonly T[]): T | undefined;
export function oneOf<T extends string>(v: string | undefined, allowed: readonly T[], fallback?: T): T | undefined {
  return v !== undefined && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}
