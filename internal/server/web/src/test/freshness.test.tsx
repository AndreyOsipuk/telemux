// Индикатор свежести: «обновлено N назад» по последнему ответу обзора; пауза
// автообновления останавливает опрос по refetchInterval, снятие паузы - возвращает.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider, focusManager, useQuery } from '@tanstack/react-query';

import FreshnessIndicator from '@/components/FreshnessIndicator';
import { isAutoRefreshPaused, setAutoRefreshPaused } from '@/hooks/useAutoRefresh';
import ru from '@/i18n/ru.json';
import { overviewOf, runtimeMachine, urlPath } from './fleet-fixtures';
import { mockFetch, renderWithProviders } from './test-utils';

afterEach(() => {
  setAutoRefreshPaused(false);
  vi.unstubAllGlobals();
});

describe('индикатор свежести', () => {
  it('до ответа - «ждём данные», после - «обновлено только что»', async () => {
    mockFetch((url) => (urlPath(url) === '/api/v1/overview' ? { body: overviewOf([runtimeMachine('a')]) } : undefined));
    renderWithProviders(<FreshnessIndicator />);
    expect(screen.getByTestId('freshness-text')).toHaveTextContent(ru.freshness.waiting);
    await waitFor(() =>
      expect(screen.getByTestId('freshness-text')).toHaveTextContent(
        ru.freshness.updated.replace('{{ago}}', ru.time.justNow),
      ),
    );
  });

  it('кнопка ставит и снимает паузу: вкладка для react-query «не в фокусе»', async () => {
    mockFetch(() => undefined);
    renderWithProviders(<FreshnessIndicator />);
    await userEvent.click(screen.getByRole('button', { name: ru.freshness.pause }));
    expect(isAutoRefreshPaused()).toBe(true);
    expect(focusManager.isFocused()).toBe(false);
    expect(screen.getByTestId('freshness-text')).toHaveTextContent(ru.freshness.paused);

    await userEvent.click(screen.getByRole('button', { name: ru.freshness.resume }));
    expect(isAutoRefreshPaused()).toBe(false);
    expect(focusManager.isFocused()).toBe(true);
    expect(screen.getByTestId('freshness-text')).not.toHaveTextContent(ru.freshness.paused);
  });

  it('на паузе refetchInterval не опрашивает, после снятия - опрос продолжается', async () => {
    const queryFn = vi.fn(async () => Date.now());
    function Poller() {
      useQuery({ queryKey: ['poll'], queryFn, refetchInterval: 20 });
      return null;
    }
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <Poller />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(queryFn.mock.calls.length).toBeGreaterThanOrEqual(2));

    setAutoRefreshPaused(true);
    await new Promise((r) => setTimeout(r, 30));
    const frozen = queryFn.mock.calls.length;
    await new Promise((r) => setTimeout(r, 120));
    expect(queryFn.mock.calls.length).toBe(frozen);

    setAutoRefreshPaused(false);
    await waitFor(() => expect(queryFn.mock.calls.length).toBeGreaterThan(frozen + 1));
    qc.clear();
  });
});
