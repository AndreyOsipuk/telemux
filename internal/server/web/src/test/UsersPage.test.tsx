// Тесты экрана «Пользователи»: серверная пагинация, поиск/фильтр/сортировка в адресе,
// создание в окне, выключение с подтверждением, запись только на мастере, понятный 409.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import dayjs from 'dayjs';

import type { User } from '@/api/types';
import ru from '@/i18n/ru.json';
import UsersPage, { renewedExpiration } from '@/pages/users/UsersPage';
import { mockFetch, renderWithProviders } from './test-utils';

function makeUser(i: number, over: Partial<User> = {}): User {
  return {
    username: `user-${i}`,
    secret: `secret-${i}`,
    expiration_at: null,
    max_tcp_conns: null,
    enabled: true,
    created_at: '2026-01-01T00:00:00Z',
    ...over,
  };
}

// Бэкенд с N пользователями: отдаёт страницу по limit/offset из URL, q - подстрока логина.
function usersBackend(total: number, role: { role: string; is_master: boolean }, over: Partial<User> = {}) {
  const all = Array.from({ length: total }, (_, i) => makeUser(i + 1, over));
  return (url: string, init?: RequestInit) => {
    if (url === '/api/role') return { body: role };
    if (url.startsWith('/api/users') && (init?.method ?? 'GET') === 'GET') {
      const q = new URL(url, 'http://x').searchParams;
      const limit = Number(q.get('limit'));
      const offset = Number(q.get('offset'));
      const needle = (q.get('q') ?? '').toLowerCase();
      const found = all.filter((u) => u.username.toLowerCase().includes(needle));
      return { body: { data: found.slice(offset, offset + limit), paging: { total: found.length, limit, offset } } };
    }
    return undefined;
  };
}

const MASTER = { role: 'master', is_master: true };
const REPLICA = { role: 'replica', is_master: false };

type FetchMock = ReturnType<typeof mockFetch>;
const listCalls = (fetchFn: FetchMock) =>
  fetchFn.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('/api/users?'));
const lastList = (fetchFn: FetchMock) => listCalls(fetchFn).at(-1);

const addButton = () => screen.getByRole('button', { name: new RegExp(ru.users.add) });

// Открыть окно создания (кнопка активна только когда роль пришла и это мастер).
async function openCreate(user: ReturnType<typeof userEvent.setup>) {
  await waitFor(() => expect(addButton()).toBeEnabled());
  await user.click(addButton());
  const dialog = await screen.findByRole('dialog');
  return {
    dialog,
    input: within(dialog).getByLabelText(ru.users.username),
    submit: () => user.click(within(dialog).getByRole('button', { name: new RegExp(ru.users.create) })),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('UsersPage', () => {
  it('таблица из {data, paging}, первый запрос limit=20&offset=0', async () => {
    const fetchFn = mockFetch(usersBackend(3, MASTER));

    renderWithProviders(<UsersPage />);

    expect(await screen.findByText('user-1')).toBeInTheDocument();
    expect(screen.getByText('user-3')).toBeInTheDocument();
    expect(screen.getByText('Всего 3')).toBeInTheDocument();
    expect(listCalls(fetchFn)[0]).toBe('/api/users?limit=20&offset=0');
  });

  it('колонки «Подключено сейчас» и «Лимит подключений» различимы, пустой лимит - «по умолчанию»', async () => {
    mockFetch((url, init) => {
      if (url.startsWith('/api/users?')) {
        return {
          body: {
            data: [makeUser(1, { max_tcp_conns: 7 }), makeUser(2)],
            paging: { total: 2, limit: 20, offset: 0 },
          },
        };
      }
      return usersBackend(0, MASTER)(url, init);
    });

    renderWithProviders(<UsersPage />);
    const row1 = (await screen.findByText('user-1')).closest('tr') as HTMLElement;

    expect(screen.getByRole('columnheader', { name: ru.users.active })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: ru.users.maxConns })).toBeInTheDocument();
    expect(within(row1).getByText('7')).toBeInTheDocument();
    const row2 = screen.getByText('user-2').closest('tr') as HTMLElement;
    expect(within(row2).getByText(ru.users.maxDefault)).toBeInTheDocument();
  });

  it('пустой список - пустая таблица без пагинатора', async () => {
    mockFetch(usersBackend(0, MASTER));

    const { container } = renderWithProviders(<UsersPage />);

    // Ждём, пока таблица перестанет грузиться.
    await waitFor(() => expect(container.querySelector('.ant-spin-spinning')).toBeNull());
    // «Нет данных» - текст пустой таблицы из локали antd ru_RU.
    expect((await screen.findAllByText('Нет данных')).length).toBeGreaterThan(0);
    expect(screen.queryByText('user-1')).not.toBeInTheDocument();
    expect(container.querySelector('.ant-pagination-item')).toBeNull();
  });

  it('переход на 2-ю страницу запрашивает offset=20', async () => {
    const fetchFn = mockFetch(usersBackend(25, MASTER));
    const user = userEvent.setup();

    renderWithProviders(<UsersPage />);
    await screen.findByText('user-1');
    expect(screen.queryByText('user-21')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Страница 2' }));

    expect(await screen.findByText('user-21')).toBeInTheDocument();
    expect(screen.getByText('user-25')).toBeInTheDocument();
    expect(screen.queryByText('user-1')).not.toBeInTheDocument();
    expect(listCalls(fetchFn)).toContain('/api/users?limit=20&offset=20');
  });

  it('удалили единственного на последней странице - переход на новую последнюю страницу', async () => {
    // 41 пользователь по 20 на странице: 3-я страница - только user-41.
    const all = Array.from({ length: 41 }, (_, i) => makeUser(i + 1));
    const fetchFn = mockFetch((url, init) => {
      const method = init?.method ?? 'GET';
      if (url === '/api/role') return { body: MASTER };
      if (method === 'DELETE' && url.startsWith('/api/users/')) {
        const name = decodeURIComponent(url.slice('/api/users/'.length));
        all.splice(all.findIndex((u) => u.username === name), 1);
        return { body: { ok: true } };
      }
      if (url.startsWith('/api/users')) {
        const q = new URL(url, 'http://x').searchParams;
        const limit = Number(q.get('limit'));
        const offset = Number(q.get('offset'));
        return { body: { data: all.slice(offset, offset + limit), paging: { total: all.length, limit, offset } } };
      }
      return undefined;
    });
    const user = userEvent.setup();

    renderWithProviders(<UsersPage />);
    await screen.findByText('user-1');
    await user.click(screen.getByRole('button', { name: 'Страница 3' }));
    expect(await screen.findByText('user-41')).toBeInTheDocument();
    const del = screen.getByRole('button', { name: ru.common.delete });
    await waitFor(() => expect(del).toBeEnabled());

    await user.click(del);
    const confirm = await screen.findByText(ru.users.deleteConfirm.replace('{{name}}', 'user-41'));
    const popover = confirm.closest<HTMLElement>('.ant-popover, .ant-popconfirm');
    expect(popover).not.toBeNull();
    await user.click(within(popover!).getByRole('button', { name: ru.common.delete }));

    // total стал 40: страница 3 исчезла, панель сама уходит на 2-ю (offset=20).
    expect(await screen.findByText('user-40')).toBeInTheDocument();
    expect(screen.getByText('user-21')).toBeInTheDocument();
    expect(fetchFn.mock.calls.map(([u]) => String(u))).toContain('/api/users/user-41');
    expect(lastList(fetchFn)).toBe('/api/users?limit=20&offset=20');
    expect(screen.queryByRole('button', { name: 'Страница 3' })).not.toBeInTheDocument();
  });

  it('ошибка загрузки списка (500) - баннер с понятным текстом и кнопкой «Повторить»', async () => {
    mockFetch((url) => {
      if (url === '/api/role') return { body: MASTER };
      if (url.startsWith('/api/users')) return { status: 500, body: { error: 'pq: connection refused' } };
      return undefined;
    });

    renderWithProviders(<UsersPage />);

    expect(await screen.findByText(ru.errors.loadFailed)).toBeInTheDocument();
    expect(screen.getByText('Ошибка сервера (500). Подробности - в журнале демона.')).toBeInTheDocument();
    expect(screen.queryByText(/connection refused/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: ru.common.retry })).toBeInTheDocument();
  });

  it('на реплике «Добавить пользователя», переключатели и удаление неактивны', async () => {
    mockFetch(usersBackend(1, REPLICA));

    renderWithProviders(<UsersPage />);
    await screen.findByText('user-1');
    // Роль грузится отдельно - ждём, пока она придёт.
    await waitFor(() => expect(screen.getByRole('switch', { name: ru.users.enabled })).toBeDisabled());

    expect(addButton()).toBeDisabled();
    expect(screen.getByRole('button', { name: ru.common.delete })).toBeDisabled();
    // Поиск и фильтр - чтение, на реплике доступны.
    expect(screen.getByLabelText(ru.users.searchPlaceholder)).toBeEnabled();
  });
});

describe('UsersPage: поиск, фильтр, сортировка, адрес', () => {
  it('поиск по логину - q в запросе (с задержкой), страница сбрасывается на первую', async () => {
    const fetchFn = mockFetch(usersBackend(25, MASTER));
    const user = userEvent.setup();

    renderWithProviders(<UsersPage />, { route: '/?page=2' });
    expect(await screen.findByText('user-21')).toBeInTheDocument();
    expect(listCalls(fetchFn)[0]).toBe('/api/users?limit=20&offset=20');

    await user.type(screen.getByLabelText(ru.users.searchPlaceholder), ' User-2 ');

    await waitFor(() => expect(lastList(fetchFn)).toBe('/api/users?limit=20&offset=0&q=User-2'));
    expect(await screen.findByText('user-2')).toBeInTheDocument();
    expect(screen.getByText('user-25')).toBeInTheDocument();
    expect(screen.queryByText('user-1')).not.toBeInTheDocument();
    // По букве на запрос не шлём: промежуточных q=U, q=Us... нет.
    expect(listCalls(fetchFn).filter((u) => u.includes('q=')).length).toBe(1);
  });

  it('фильтр статуса - status в запросе; «Все» убирает его', async () => {
    const fetchFn = mockFetch(usersBackend(2, MASTER));
    const user = userEvent.setup();

    renderWithProviders(<UsersPage />);
    await screen.findByText('user-1');

    await user.click(screen.getByText(ru.users.filter.expired));
    await waitFor(() => expect(lastList(fetchFn)).toBe('/api/users?limit=20&offset=0&status=expired'));

    await user.click(screen.getByText(ru.users.filter.disabled));
    await waitFor(() => expect(lastList(fetchFn)).toBe('/api/users?limit=20&offset=0&status=disabled'));

    await user.click(screen.getByText(ru.users.filter.all));
    await waitFor(() => expect(lastList(fetchFn)).toBe('/api/users?limit=20&offset=0'));
  });

  it('сортировка по колонкам - серверная: «Логин» по возрастанию, затем по убыванию; «Срок» и «Создан»', async () => {
    const fetchFn = mockFetch(usersBackend(2, MASTER));
    const user = userEvent.setup();

    renderWithProviders(<UsersPage />);
    await screen.findByText('user-1');
    const header = (name: string) => screen.getByRole('columnheader', { name: new RegExp(`^${name}`) });

    await user.click(header(ru.users.username));
    await waitFor(() => expect(lastList(fetchFn)).toBe('/api/users?limit=20&offset=0&sort=username'));
    await user.click(header(ru.users.username));
    await waitFor(() => expect(lastList(fetchFn)).toBe('/api/users?limit=20&offset=0&sort=-username'));

    await user.click(header(ru.users.expiration));
    await waitFor(() => expect(lastList(fetchFn)).toBe('/api/users?limit=20&offset=0&sort=expiration_at'));
    await user.click(header(ru.users.createdAt));
    await waitFor(() => expect(lastList(fetchFn)).toBe('/api/users?limit=20&offset=0&sort=created_at'));
    expect(header(ru.users.createdAt)).toHaveAttribute('aria-sort', 'ascending');
  });

  it('восстановление из адреса: поиск заполнен, фильтр и сортировка выбраны, страница - из ?page', async () => {
    const fetchFn = mockFetch(usersBackend(0, MASTER));

    renderWithProviders(<UsersPage />, { route: '/?q=ivan&status=disabled&sort=-created_at&page=2' });

    await waitFor(() => expect(listCalls(fetchFn).length).toBeGreaterThan(0));
    expect(listCalls(fetchFn)[0]).toBe('/api/users?limit=20&offset=20&q=ivan&status=disabled&sort=-created_at');
    expect(screen.getByLabelText(ru.users.searchPlaceholder)).toHaveValue('ivan');
    const selected = document.querySelector('.ant-segmented-item-selected');
    expect(selected).toHaveTextContent(ru.users.filter.disabled);
    expect(screen.getByRole('columnheader', { name: new RegExp(`^${ru.users.createdAt}`) })).toHaveAttribute(
      'aria-sort',
      'descending',
    );
  });

  it('палитра открывает ?q=<логин> - поиск заполнен, в запросе q', async () => {
    const fetchFn = mockFetch(usersBackend(12, MASTER));

    renderWithProviders(<UsersPage />, { route: '/users?q=user-12' });

    expect(await screen.findByText('user-12')).toBeInTheDocument();
    expect(screen.getByLabelText(ru.users.searchPlaceholder)).toHaveValue('user-12');
    expect(screen.queryByText('user-1')).not.toBeInTheDocument();
    expect(listCalls(fetchFn)[0]).toBe('/api/users?limit=20&offset=0&q=user-12');
  });

  it('мусор в адресе (чужой status/sort) не уходит на сервер', async () => {
    const fetchFn = mockFetch(usersBackend(1, MASTER));

    renderWithProviders(<UsersPage />, { route: '/?status=gone&sort=secret&page=abc' });

    await screen.findByText('user-1');
    expect(listCalls(fetchFn)[0]).toBe('/api/users?limit=20&offset=0');
    expect(document.querySelector('.ant-segmented-item-selected')).toHaveTextContent(ru.users.filter.all);
  });
});

describe('UsersPage: создание в окне', () => {
  it('старого поля «логин нового пользователя» в шапке таблицы нет, окно открывается кнопкой', async () => {
    mockFetch(usersBackend(1, MASTER));
    const user = userEvent.setup();

    renderWithProviders(<UsersPage />);
    await screen.findByText('user-1');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    // Единственное поле на странице - поиск.
    expect(screen.getAllByRole('searchbox')).toHaveLength(1);
    expect(screen.queryAllByRole('textbox')).toHaveLength(0);

    const { dialog } = await openCreate(user);
    expect(within(dialog).getByText(ru.users.addTitle)).toBeInTheDocument();
  });

  it('пустой логин не отправляется - подсказка «Введите логин»', async () => {
    const fetchFn = mockFetch(usersBackend(1, MASTER));
    const user = userEvent.setup();

    renderWithProviders(<UsersPage />);
    const { dialog, input, submit } = await openCreate(user);
    await user.type(input, '   ');
    await submit();

    expect(await within(dialog).findByText(ru.users.usernameRequired)).toBeInTheDocument();
    expect(fetchFn.mock.calls.some(([, i]) => i?.method === 'POST')).toBe(false);
  });

  it('POST только с логином без пробелов, окно закрывается, сообщение об успехе', async () => {
    const backend = usersBackend(1, MASTER);
    const fetchFn = mockFetch((url, init) => {
      if (url === '/api/users' && init?.method === 'POST') return { status: 201, body: makeUser(99) };
      return backend(url, init);
    });
    const user = userEvent.setup();

    renderWithProviders(<UsersPage />);
    const { input, submit } = await openCreate(user);
    await user.type(input, '  new-user ');
    await submit();

    expect(await screen.findByText(ru.users.created)).toBeInTheDocument();
    const post = fetchFn.mock.calls.find(([u, i]) => u === '/api/users' && i?.method === 'POST');
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ username: 'new-user' });
    // Окно закрывается (анимация ухода в jsdom не доигрывает - смотрим на её начало),
    // форма сброшена: «Добавить» снова открывает пустую форму.
    await waitFor(() => expect(within(document.body).getByRole('dialog')).toHaveClass('ant-zoom-leave'));
    const again = await openCreate(user);
    expect(again.input).toHaveValue('');
  });

  it('срок пресетом «+3 мес» и лимит подключений уходят в POST', async () => {
    const backend = usersBackend(1, MASTER);
    const fetchFn = mockFetch((url, init) => {
      if (url === '/api/users' && init?.method === 'POST') return { status: 201, body: makeUser(99) };
      return backend(url, init);
    });
    const user = userEvent.setup();

    renderWithProviders(<UsersPage />);
    const { dialog, input, submit } = await openCreate(user);
    await user.type(input, 'paid-1');
    await user.click(within(dialog).getByRole('button', { name: ru.users.preset.quarter }));
    await user.type(within(dialog).getByLabelText(ru.users.maxConns), '5');
    await submit();

    await waitFor(() => expect(fetchFn.mock.calls.some(([u, i]) => u === '/api/users' && i?.method === 'POST')).toBe(true));
    const post = fetchFn.mock.calls.find(([u, i]) => u === '/api/users' && i?.method === 'POST');
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({
      username: 'paid-1',
      expiration_at: dayjs().add(3, 'month').endOf('day').toISOString(),
      max_tcp_conns: 5,
    });
  });

  it('пресет «Бессрочно» снимает выбранный срок - expiration_at не отправляется', async () => {
    const backend = usersBackend(1, MASTER);
    const fetchFn = mockFetch((url, init) => {
      if (url === '/api/users' && init?.method === 'POST') return { status: 201, body: makeUser(99) };
      return backend(url, init);
    });
    const user = userEvent.setup();

    renderWithProviders(<UsersPage />);
    const { dialog, input, submit } = await openCreate(user);
    await user.type(input, 'free-1');
    await user.click(within(dialog).getByRole('button', { name: ru.users.preset.year }));
    await user.click(within(dialog).getByRole('button', { name: ru.users.preset.unlimited }));
    await submit();

    await waitFor(() => expect(fetchFn.mock.calls.some(([u, i]) => u === '/api/users' && i?.method === 'POST')).toBe(true));
    const post = fetchFn.mock.calls.find(([u, i]) => u === '/api/users' && i?.method === 'POST');
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ username: 'free-1' });
  });

  it('409 «replica» - понятное сообщение «не мастер», окно остаётся с введённым логином', async () => {
    const backend = usersBackend(1, MASTER);
    mockFetch((url, init) => {
      if (url === '/api/users' && init?.method === 'POST') {
        return { status: 409, body: { error: 'эта нода — replica; запись идёт на master' } };
      }
      return backend(url, init);
    });
    const user = userEvent.setup();

    renderWithProviders(<UsersPage />);
    const { input, submit } = await openCreate(user);
    await user.type(input, 'new-user');
    await submit();

    expect(await within(document.body).findByText(ru.errors.notMaster)).toBeInTheDocument();
    expect(screen.queryByText(/replica; запись/)).not.toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(input).toHaveValue('new-user');
  });

  it('свежий бэкенд 409 not_master с адресом мастера - сообщение со ссылкой на мастер', async () => {
    const masterUrl = 'https://master.example.test:8080';
    const backend = usersBackend(1, MASTER);
    mockFetch((url, init) => {
      if (url === '/api/users' && init?.method === 'POST') {
        return {
          status: 409,
          headers: { 'X-Telemux-Master': masterUrl },
          body: {
            code: 'not_master',
            message: 'узел в роли replica; запись принимает только мастер',
            error: 'not_master',
            master_url: masterUrl,
          },
        };
      }
      return backend(url, init);
    });
    const user = userEvent.setup();

    renderWithProviders(<UsersPage />);
    const { input, submit } = await openCreate(user);
    await user.type(input, 'new-user');
    await submit();

    expect(
      await within(document.body).findByText(`Эта машина - не мастер. Изменения принимает только мастер: ${masterUrl}`),
    ).toBeInTheDocument();
    expect(screen.queryByText(/узел в роли replica/)).not.toBeInTheDocument();
    expect(input).toHaveValue('new-user');
  });

  it('дубль пользователя (409 conflict) - текст сервера, а не «не мастер»', async () => {
    const backend = usersBackend(1, MASTER);
    mockFetch((url, init) => {
      if (url === '/api/users' && init?.method === 'POST') {
        return { status: 409, body: { code: 'conflict', message: 'пользователь с таким username уже существует' } };
      }
      return backend(url, init);
    });
    const user = userEvent.setup();

    renderWithProviders(<UsersPage />);
    const { input, submit } = await openCreate(user);
    await user.type(input, 'user-1');
    await submit();

    expect(
      await within(document.body).findByText('пользователь с таким username уже существует'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/не мастер/)).not.toBeInTheDocument();
    expect(input).toHaveValue('user-1');
  });

  it('400 от бэкенда - текст сервера', async () => {
    const backend = usersBackend(1, MASTER);
    mockFetch((url, init) => {
      if (url === '/api/users' && init?.method === 'POST') {
        return { status: 400, body: { code: 'bad_username', message: 'логин содержит недопустимые символы' } };
      }
      return backend(url, init);
    });
    const user = userEvent.setup();

    renderWithProviders(<UsersPage />);
    const { input, submit } = await openCreate(user);
    await user.type(input, 'bad$name');
    await submit();

    expect(await within(document.body).findByText('логин содержит недопустимые символы')).toBeInTheDocument();
  });
});

describe('UsersPage: включение и выключение', () => {
  it('выключение - только после подтверждения, затем POST /disable', async () => {
    const backend = usersBackend(1, MASTER);
    const fetchFn = mockFetch((url, init) => {
      if (url === '/api/users/user-1/disable' && init?.method === 'POST') return { body: { ok: true } };
      return backend(url, init);
    });
    const user = userEvent.setup();

    renderWithProviders(<UsersPage />);
    const sw = await screen.findByRole('switch', { name: ru.users.enabled });
    await waitFor(() => expect(sw).toBeEnabled());
    await user.click(sw);

    // Клик по переключателю только спрашивает: запроса ещё нет, карточка не открылась.
    const confirm = await screen.findByText(ru.users.disableConfirm.replace('{{name}}', 'user-1'));
    expect(fetchFn.mock.calls.some(([u]) => u === '/api/users/user-1/disable')).toBe(false);
    expect(screen.queryByTestId('user-drawer')).not.toBeInTheDocument();
    const popover = confirm.closest<HTMLElement>('.ant-popover, .ant-popconfirm')!;
    await user.click(within(popover).getByRole('button', { name: ru.users.disable }));

    expect(await screen.findByText(ru.common.saved)).toBeInTheDocument();
    expect(fetchFn.mock.calls.some(([u]) => u === '/api/users/user-1/disable')).toBe(true);
  });

  it('отмена подтверждения - пользователь остаётся включён, запроса нет', async () => {
    const fetchFn = mockFetch(usersBackend(1, MASTER));
    const user = userEvent.setup();

    renderWithProviders(<UsersPage />);
    const sw = await screen.findByRole('switch', { name: ru.users.enabled });
    await waitFor(() => expect(sw).toBeEnabled());
    await user.click(sw);
    const confirm = await screen.findByText(ru.users.disableConfirm.replace('{{name}}', 'user-1'));
    await user.click(within(confirm.closest<HTMLElement>('.ant-popover, .ant-popconfirm')!).getByRole('button', { name: ru.common.cancel }));

    expect(sw).toBeChecked();
    expect(fetchFn.mock.calls.some(([, i]) => i?.method === 'POST')).toBe(false);
  });

  it('включение - сразу, без подтверждения: POST /enable', async () => {
    const backend = usersBackend(1, MASTER, { enabled: false });
    const fetchFn = mockFetch((url, init) => {
      if (url === '/api/users/user-1/enable' && init?.method === 'POST') return { body: { ok: true } };
      return backend(url, init);
    });
    const user = userEvent.setup();

    renderWithProviders(<UsersPage />);
    const sw = await screen.findByRole('switch', { name: ru.users.enabled });
    await waitFor(() => expect(sw).toBeEnabled());
    expect(sw).not.toBeChecked();
    await user.click(sw);

    expect(await screen.findByText(ru.common.saved)).toBeInTheDocument();
    expect(fetchFn.mock.calls.some(([u]) => u === '/api/users/user-1/enable')).toBe(true);
    expect(screen.queryByText(ru.users.disableConfirm.replace('{{name}}', 'user-1'))).not.toBeInTheDocument();
  });

  it('в карточке выключение тоже через подтверждение', async () => {
    const backend = usersBackend(1, MASTER);
    const fetchFn = mockFetch((url, init) => {
      if (url === '/api/users/user-1/disable' && init?.method === 'POST') return { body: { ok: true } };
      if (url.startsWith('/api/v1/connections')) return { body: { data: [], paging: { total: 0, limit: 20, offset: 0 } } };
      return backend(url, init);
    });
    const user = userEvent.setup();

    renderWithProviders(<UsersPage />);
    await user.click(await screen.findByText('user-1'));
    const drawer = await screen.findByTestId('user-drawer');
    const sw = within(drawer).getByRole('switch', { name: ru.users.enabled });
    await waitFor(() => expect(sw).toBeEnabled());
    await user.click(sw);

    const confirm = await screen.findByText(ru.users.disableConfirm.replace('{{name}}', 'user-1'));
    expect(fetchFn.mock.calls.some(([u]) => u === '/api/users/user-1/disable')).toBe(false);
    await user.click(within(confirm.closest<HTMLElement>('.ant-popover, .ant-popconfirm')!).getByRole('button', { name: ru.users.disable }));
    await waitFor(() => expect(fetchFn.mock.calls.some(([u]) => u === '/api/users/user-1/disable')).toBe(true));
  });
});

describe('UsersPage: онлайн и подключения по всем машинам', () => {
  // usersBackend + /api/v1/connections/by-user: у user-1 5 подключений на 2 машинах.
  function withConns(total: number, byUser?: (url: string) => { status?: number; body?: unknown }) {
    const base = usersBackend(total, MASTER);
    return (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/v1/connections/by-user')) {
        if (byUser) return byUser(url);
        const users = new URL(url, 'http://x').searchParams.getAll('user');
        return {
          body: {
            data: users.map((key) =>
              key === 'user-1'
                ? { key, connections: 5, machines: 2, online: true, seen_at: new Date().toISOString() }
                : { key, connections: 0, machines: 0, online: false, seen_at: null },
            ),
          },
        };
      }
      return base(url, init);
    };
  }

  it('онлайн и число подключений - одним запросом на страницу', async () => {
    const fetchFn = mockFetch(withConns(3));

    renderWithProviders(<UsersPage />);

    expect(await screen.findByTestId('active-user-1')).toHaveTextContent('5');
    expect(screen.getByTestId('active-user-2')).toHaveTextContent('0');
    const row1 = screen.getByTestId('active-user-1').closest('tr') as HTMLElement;
    expect(within(row1).getByText(ru.status.online)).toBeInTheDocument();
    const row2 = screen.getByTestId('active-user-2').closest('tr') as HTMLElement;
    expect(within(row2).getByText(ru.users.offline)).toBeInTheDocument();

    const calls = fetchFn.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('/api/v1/connections/by-user'));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toBe('/api/v1/connections/by-user?user=user-1&user=user-2&user=user-3');
  });

  it('пустой список пользователей - запроса подключений нет', async () => {
    const fetchFn = mockFetch(withConns(0));

    renderWithProviders(<UsersPage />);
    await waitFor(() => expect(fetchFn.mock.calls.some(([u]) => String(u).startsWith('/api/users'))).toBe(true));

    expect(fetchFn.mock.calls.some(([u]) => String(u).startsWith('/api/v1/connections/by-user'))).toBe(false);
  });

  it('ошибка подключений (500) - отдельный баннер, список пользователей виден', async () => {
    mockFetch(withConns(2, () => ({ status: 500, body: { code: 'internal', message: 'pq: boom' } })));

    renderWithProviders(<UsersPage />);

    expect(await screen.findByText(ru.users.connsFailed)).toBeInTheDocument();
    expect(screen.getByText('user-1')).toBeInTheDocument();
    expect(screen.queryByText(/pq: boom/)).not.toBeInTheDocument();
  });

  it('401 у подключений - «сессия истекла»', async () => {
    mockFetch(withConns(2, () => ({ status: 401, body: { code: 'unauthorized', message: 'unauthorized' } })));

    renderWithProviders(<UsersPage />);

    expect(await screen.findByText(ru.errors.unauthorized)).toBeInTheDocument();
  });
});

describe('renewedExpiration', () => {
  const now = new Date('2026-06-01T12:00:00Z');
  const DAY = 24 * 3600 * 1000;

  it.each([
    {
      name: 'срок в будущем - продлеваем от срока',
      current: '2026-06-10T12:00:00Z',
      want: new Date(Date.parse('2026-06-10T12:00:00Z') + 30 * DAY),
    },
    { name: 'срок прошёл - от сейчас', current: '2026-05-01T12:00:00Z', want: new Date(now.getTime() + 30 * DAY) },
    { name: 'срок ровно сейчас - от сейчас', current: now.toISOString(), want: new Date(now.getTime() + 30 * DAY) },
    { name: 'бессрочный (null) - от сейчас', current: null, want: new Date(now.getTime() + 30 * DAY) },
  ])('$name', ({ current, want }) => {
    expect(renewedExpiration(current, 30, now)).toBe(want.toISOString());
  });

  it('возвращает ISO-строку', () => {
    expect(renewedExpiration(null, 1, now)).toBe('2026-06-02T12:00:00.000Z');
  });
});
