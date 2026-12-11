// Палитра команд: запросы только при открытии, поиск по машинам, серверам и
// пользователям с подсветкой, стрелки с переходом по кругу, Enter ведёт куда надо,
// Esc закрывает, действия темы и языка, пусто - «Ничего не найдено».
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLocation } from 'react-router';
import i18next from 'i18next';

import CommandPalette from '@/components/CommandPalette';
import ru from '@/i18n/ru.json';
import { setLanguage } from '@/i18n';
import { overviewOf, pageOf, runtimeMachine, machine, urlPath } from './fleet-fixtures';
import { server } from './server-fixtures';
import { mockFetch, renderWithProviders } from './test-utils';

afterEach(() => {
  vi.unstubAllGlobals();
  if (i18next.language !== 'ru') act(() => setLanguage('ru'));
});

const MACHINES = [
  runtimeMachine('relay-a', { kind: 'relay' }),
  runtimeMachine('exit-a1'),
  machine('exit-b2', { runtime_status: 'offline' }),
];
const SERVERS = [server(7, { name: 'Германия' }), server(12, { name: 'Финляндия' })];
const USERS = ['alice', 'bob'].map((username) => ({
  username,
  secret: 's',
  expiration_at: null,
  max_tcp_conns: null,
  enabled: true,
  created_at: '2026-01-01T00:00:00Z',
}));

// Запросы к /api/users, чтобы проверить поиск пользователей на сервере (q).
const userCalls: string[] = [];

function backend() {
  userCalls.length = 0;
  return mockFetch((url) => {
    const path = urlPath(url);
    if (path === '/api/v1/overview') return { body: overviewOf(MACHINES) };
    if (path === '/api/v1/servers') return { body: pageOf(SERVERS, url) };
    if (path === '/api/users') {
      userCalls.push(url);
      const q = new URL(url, 'http://x').searchParams.get('q');
      return { body: pageOf(q ? USERS.filter((u) => u.username.includes(q)) : USERS, url) };
    }
    return undefined;
  });
}

function Where() {
  const loc = useLocation();
  return <div data-testid="where">{loc.pathname + loc.search}</div>;
}

function renderPalette(open = true) {
  const onClose = vi.fn();
  const utils = renderWithProviders(
    <>
      <CommandPalette open={open} onClose={onClose} />
      <Where />
    </>,
  );
  return { ...utils, onClose };
}

const input = () => screen.getByRole('combobox');
const activeText = () => document.querySelector('.palette-item.is-active')?.textContent;
const where = () => screen.getByTestId('where').textContent;

describe('палитра команд', () => {
  it('закрытая ничего не запрашивает', async () => {
    const fetch = backend();
    renderPalette(false);
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('открытая запрашивает машины, серверы и пользователей', async () => {
    const fetch = backend();
    renderPalette();
    await screen.findByText('exit-a1');
    const paths = fetch.mock.calls.map(([u]) => urlPath(String(u)));
    expect(paths).toEqual(expect.arrayContaining(['/api/v1/overview', '/api/v1/servers', '/api/users']));
  });

  it('поиск машины подсвечивает совпадение, Enter открывает её в «Машинах»', async () => {
    backend();
    renderPalette();
    await screen.findByText('exit-a1');
    await userEvent.type(input(), 'A1');

    const marks = Array.from(document.querySelectorAll('.palette-mark')).map((m) => m.textContent);
    expect(marks).toEqual(['a1']);
    expect(screen.queryByText(ru.menu.overview)).not.toBeInTheDocument();
    expect(activeText()).toContain('exit-a1');
    expect(activeText()).toContain(ru.kinds.exit);

    await userEvent.keyboard('{Enter}');
    expect(where()).toBe('/nodes?machine=exit-a1');
  });

  it('сервер ищется по номеру, пользователь - по логину и открывается с фильтром', async () => {
    backend();
    renderPalette();
    await screen.findByText('alice');

    await userEvent.type(input(), '12');
    expect(activeText()).toContain('Финляндия');
    await userEvent.keyboard('{Enter}');
    expect(where()).toBe('/servers');

    await userEvent.clear(input());
    await userEvent.type(input(), 'ali');
    // Логин ищет сервер: после паузы набора уходит запрос с q.
    await waitFor(() => expect(userCalls.some((u) => u.includes('q=ali'))).toBe(true));
    expect(activeText()).toContain('alice');
    await userEvent.keyboard('{Enter}');
    expect(where()).toBe('/users?q=alice');
  });

  it('стрелки двигают выбор и переходят по кругу; клик по разделу ведёт в него', async () => {
    backend();
    renderPalette();
    await screen.findByText('exit-a1');

    expect(activeText()).toBe(ru.menu.overview);
    await userEvent.keyboard('{ArrowDown}');
    expect(activeText()).toBe(ru.menu.servers);
    await userEvent.keyboard('{ArrowUp}{ArrowUp}');
    expect(activeText()).toBe(ru.palette.switchLanguage);
    await userEvent.keyboard('{ArrowDown}');
    expect(activeText()).toBe(ru.menu.overview);

    await userEvent.click(screen.getByText(ru.menu.events));
    expect(where()).toBe('/events');
  });

  it('действия: тема переключается, язык меняется; палитра закрывается', async () => {
    backend();
    const { onClose } = renderPalette();
    await screen.findByText('exit-a1');
    const wasDark = document.body.classList.contains('dark');

    await userEvent.type(input(), ru.palette.toggleTheme.slice(0, 6));
    await userEvent.keyboard('{Enter}');
    expect(document.body.classList.contains('dark')).toBe(!wasDark);
    expect(onClose).toHaveBeenCalledTimes(1);

    await userEvent.clear(input());
    await userEvent.type(input(), 'English');
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(i18next.language).toBe('en'));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('нет совпадений - «Ничего не найдено»; Esc закрывает', async () => {
    backend();
    const { onClose } = renderPalette();
    await screen.findByText('exit-a1');
    await userEvent.type(input(), 'zzzz');
    expect(screen.getByText(ru.palette.empty)).toBeInTheDocument();
    expect(screen.queryAllByRole('option')).toHaveLength(0);

    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalled();
  });
});
