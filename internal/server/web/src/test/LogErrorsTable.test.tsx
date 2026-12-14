// Тесты таблицы ошибок журнала: строки пользователей - первыми и как есть, строки
// «без пользователя» свёрнуты в одну на машину (сумма, виды по убыванию), пагинация -
// по total бэкенда.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';

import type { LogErrorSum } from '@/api/types';
import LogErrorsTable, { groupNoUser } from '@/components/LogErrorsTable';
import ru from '@/i18n/ru.json';
import { urlPath } from './fleet-fixtures';
import { mockFetch, renderWithProviders } from './test-utils';

afterEach(() => {
  vi.unstubAllGlobals();
});

// Как отдаёт бэкенд: по убыванию count.
const ROWS: LogErrorSum[] = [
  { machine: 'ps2', key: '', kind: 'auth', count: 26000 },
  { machine: 'ps2', key: '', kind: 'handshake', count: 900 },
  { machine: 'ps4', key: '', kind: 'handshake', count: 300 },
  { machine: 'ps2', key: 'alice', kind: 'limit', count: 50 },
  { machine: 'ps2', key: '', kind: 'timeout', count: 20 },
  { machine: 'ps4', key: 'bob', kind: 'timeout', count: 7 },
];

describe('groupNoUser', () => {
  it('пользователи первыми как есть, «без пользователя» - одна строка на машину', () => {
    expect(groupNoUser(ROWS)).toEqual([
      { machine: 'ps2', key: 'alice', kind: 'limit', count: 50 },
      { machine: 'ps4', key: 'bob', kind: 'timeout', count: 7 },
      { machine: 'ps2', key: '', kind: 'auth', count: 26920, kinds: ['auth', 'handshake', 'timeout'] },
      { machine: 'ps4', key: '', kind: 'handshake', count: 300, kinds: ['handshake'] },
    ]);
  });

  it('без строк «без пользователя» - ничего не меняется', () => {
    const rows = ROWS.filter((r) => r.key);
    expect(groupNoUser(rows)).toEqual(rows);
    expect(groupNoUser([])).toEqual([]);
  });
});

describe('LogErrorsTable', () => {
  it('свёрнутые строки внизу, пагинация по total бэкенда', async () => {
    mockFetch((url) =>
      urlPath(url) === '/api/v1/log-errors'
        ? { body: { data: ROWS, paging: { total: 45, limit: 20, offset: 0 } } }
        : undefined,
    );

    renderWithProviders(<LogErrorsTable />);

    await screen.findByText('alice');
    // Вне «Обзора» (карточка машины) пояснение «за 24 часа» остаётся.
    expect(screen.getByText(ru.logErrors.window)).toBeInTheDocument();
    const rows = screen.getAllByRole('row').filter((r) => r.getAttribute('data-row-key'));
    expect(rows.map((r) => r.getAttribute('data-row-key'))).toEqual(['ps2/alice/limit', 'ps4/bob/timeout', 'ps2/-', 'ps4/-']);
    const ps2 = rows[2];
    expect(within(ps2).getByText(ru.logErrors.noUser)).toBeInTheDocument();
    expect(within(ps2).getByText('26920')).toBeInTheDocument();
    expect(within(ps2).getByText(ru.logKind.auth)).toBeInTheDocument();
    expect(within(ps2).getByText(ru.logKind.handshake)).toBeInTheDocument();
    expect(within(ps2).getByText(ru.logKind.timeout)).toBeInTheDocument();
    // 45 строк у бэкенда по 20 - три страницы, хотя на первой строк меньше 20.
    expect(screen.getByTitle('3')).toBeInTheDocument();
  });
});
