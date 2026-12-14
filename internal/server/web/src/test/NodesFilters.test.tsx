// Экран «Машины»: сортировка, поиск, фильтры и вкладки в адресе, карточка машины по
// ?machine=, меню «⋯» строки, компактные итоги ресурсов и карточки на телефоне.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLocation } from 'react-router';

import { qk } from '@/api/queries';
import type { Machine } from '@/api/types';
import { ResourceSummary, observedDesired, resourceRows } from '@/components/FleetTags';
import ru from '@/i18n/ru.json';
import NodesPage from '@/pages/nodes/NodesPage';
import { machine, machineRuntime, overviewOf, pageOf, runtimeMachine, urlParam, urlPath } from './fleet-fixtures';
import { mockFetch, renderWithProviders } from './test-utils';

const host = (cpu: number) => ({ cpu_pct: cpu, mem_pct: 40, disk_pct: 55, load1: 0, net_rx_mbps: 0, net_tx_mbps: 0, uptime_s: 1 });

const FLEET: Machine[] = [
  runtimeMachine('ps2', { host: host(50), connections: 10 }),
  runtimeMachine('ps10', { host: host(90), connections: 3 }),
  runtimeMachine('pr1', { kind: 'relay', host: host(5), connections: 70 }),
  // Агент молчит - проблема.
  machine('ps3', { runtime_status: 'offline' }),
];
// Выключенная: на странице её нет (enabled=true), но в обзоре есть.
const OFF = machine('ps9', { enabled: false });

function backend(ms: Machine[] = FLEET, extra?: (url: string, init?: RequestInit) => { status?: number; body?: unknown } | undefined) {
  return (url: string, init?: RequestInit) => {
    const hit = extra?.(url, init);
    if (hit) return hit;
    const path = urlPath(url);
    if (url === '/api/role') return { body: { role: 'master', is_master: true } };
    if (path === '/api/v1/machines') {
      const en = urlParam(url, 'enabled');
      return { body: pageOf(en === null ? ms : ms.filter((m) => String(m.enabled) === en), url) };
    }
    if (path === '/api/v1/overview') return { body: overviewOf([...ms, OFF]) };
    if (path === '/api/v1/pairs') return { body: pageOf([], url) };
    if (url === '/api/nodes') return { body: { nodes: [] } };
    const rt = /^\/api\/v1\/machines\/([^/]+)\/runtime$/.exec(path);
    if (rt) return { body: machineRuntime(rt[1]) };
    return undefined;
  };
}

// Строка адреса - чтобы проверить, что фильтры и карточка попадают в URL.
function Location() {
  const loc = useLocation();
  return <div data-testid="location">{loc.search}</div>;
}
const search = () => new URLSearchParams(screen.getByTestId('location').textContent ?? '');

function renderPage(route = '/nodes') {
  return renderWithProviders(
    <>
      <NodesPage />
      <Location />
    </>,
    { route },
  );
}

const fleet = () => screen.getByTestId('fleet-machines');
// Заголовок колонки с сортировкой (antd рисует ещё скрытую строку замеров - её мимо).
const header = (text: string) => {
  const th = within(fleet())
    .getAllByRole('columnheader')
    .find((h) => h.classList.contains('ant-table-column-has-sorters') && h.textContent === text);
  if (!th) throw new Error(`нет заголовка ${text}`);
  return th;
};
const rowCodes = () =>
  within(fleet())
    .getAllByRole('row')
    .map((r) => r.getAttribute('data-row-key'))
    .filter(Boolean);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Машины: сортировка', () => {
  it('клик по заголовку CPU - по возрастанию, ещё клик - по убыванию, в адресе sort', async () => {
    mockFetch(backend());
    const user = userEvent.setup();
    renderPage();
    await within(fleet()).findByText('ps10');
    expect(rowCodes()).toEqual(['ps2', 'ps10', 'pr1', 'ps3']);

    await user.click(header(ru.runtime.cpu));
    expect(rowCodes()).toEqual(['ps3', 'pr1', 'ps2', 'ps10']);
    expect(search().get('sort')).toBe('cpu');

    await user.click(header(ru.runtime.cpu));
    expect(rowCodes()).toEqual(['ps10', 'ps2', 'pr1', 'ps3']);
    expect(search().get('sort')).toBe('-cpu');

    // Третий клик снимает сортировку - порядок мастера, параметра нет.
    await user.click(header(ru.runtime.cpu));
    expect(rowCodes()).toEqual(['ps2', 'ps10', 'pr1', 'ps3']);
    expect(search().has('sort')).toBe(false);
  });

  it('сортировка из адреса: по подключениям по убыванию', async () => {
    mockFetch(backend());
    renderPage('/nodes?sort=-connections');
    await within(fleet()).findByText('ps10');
    expect(rowCodes()).toEqual(['pr1', 'ps2', 'ps10', 'ps3']);
    expect(header(ru.nodes.connShort)).toHaveAttribute('aria-sort', 'descending');
  });

  it('по коду - ps2 раньше ps10', async () => {
    mockFetch(backend());
    const user = userEvent.setup();
    renderPage();
    await within(fleet()).findByText('ps10');
    await user.click(header(ru.nodes.code));
    expect(rowCodes()).toEqual(['pr1', 'ps2', 'ps3', 'ps10']);
  });
});

describe('Машины: поиск и фильтры', () => {
  it('поиск по коду: в адрес q, счётчик «показано», очистка возвращает всё', async () => {
    const fn = mockFetch(backend());
    const user = userEvent.setup();
    renderPage();
    await within(fleet()).findByText('ps10');
    const before = fn.mock.calls.filter(([u]) => urlPath(String(u)) === '/api/v1/machines').length;

    await user.type(within(fleet()).getByRole('textbox', { name: ru.nodes.searchCode }), 'ps1');
    expect(rowCodes()).toEqual(['ps10']);
    expect(search().get('q')).toBe('ps1');
    expect(within(fleet()).getByTestId('filtered-count')).toHaveTextContent('показано 1 из 4 на странице');
    // Фильтр на клиенте - мастер заново не спрашиваем.
    expect(fn.mock.calls.filter(([u]) => urlPath(String(u)) === '/api/v1/machines')).toHaveLength(before);

    await user.clear(within(fleet()).getByRole('textbox', { name: ru.nodes.searchCode }));
    expect(rowCodes()).toEqual(['ps2', 'ps10', 'pr1', 'ps3']);
    expect(search().has('q')).toBe(false);
    expect(within(fleet()).queryByTestId('filtered-count')).not.toBeInTheDocument();
  });

  it('ничего не нашлось - «под фильтр ничего не попало», а не «машин пока нет»', async () => {
    mockFetch(backend());
    renderPage('/nodes?q=zzz');
    expect(await within(fleet()).findByText(ru.nodes.filteredEmpty)).toBeInTheDocument();
    expect(within(fleet()).queryByText(ru.nodes.fleetEmpty)).not.toBeInTheDocument();
    expect(within(fleet()).getByRole('textbox', { name: ru.nodes.searchCode })).toHaveValue('zzz');
  });

  it('вид из адреса; чужой вид игнорируется', async () => {
    mockFetch(backend());
    renderPage('/nodes?kind=relay');
    await within(fleet()).findByText('pr1');
    expect(rowCodes()).toEqual(['pr1']);
  });

  it('чужой вид в адресе - фильтра нет', async () => {
    mockFetch(backend());
    renderPage('/nodes?kind=bogus');
    await within(fleet()).findByText('pr1');
    expect(rowCodes()).toEqual(['ps2', 'ps10', 'pr1', 'ps3']);
  });

  it('выбор вида в списке пишет kind в адрес', async () => {
    mockFetch(backend());
    const user = userEvent.setup();
    renderPage();
    await within(fleet()).findByText('pr1');
    await user.click(within(fleet()).getByRole('combobox', { name: ru.nodes.kindFilter }));
    await user.click(await screen.findByTitle(ru.kinds.relay));
    expect(rowCodes()).toEqual(['pr1']);
    expect(search().get('kind')).toBe('relay');
  });

  it('«только с проблемами» - машины с проблемами, флажок в адресе', async () => {
    mockFetch(backend());
    const user = userEvent.setup();
    renderPage();
    await within(fleet()).findByText('ps3');

    await user.click(within(fleet()).getByRole('checkbox', { name: ru.nodes.onlyProblems }));
    expect(rowCodes()).toEqual(['ps3']);
    expect(search().get('problems')).toBe('1');

    await user.click(within(fleet()).getByRole('checkbox', { name: ru.nodes.onlyProblems }));
    expect(rowCodes()).toHaveLength(4);
    expect(search().has('problems')).toBe(false);
  });
});

describe('Машины: вкладки и карточка машины в адресе', () => {
  it('?tab=stack - сразу «Версии и обновления», переход на «Машины» убирает tab', async () => {
    mockFetch(backend());
    const user = userEvent.setup();
    renderPage('/nodes?tab=stack');
    expect(screen.getByRole('tab', { name: ru.nodes.tabs.stack })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('stack-card')).toBeInTheDocument();
    expect(screen.queryByTestId('fleet-machines')).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: ru.nodes.tabs.machines }));
    expect(await within(fleet()).findByText('ps10')).toBeInTheDocument();
    expect(search().has('tab')).toBe(false);

    await user.click(screen.getByRole('tab', { name: ru.nodes.tabs.cluster }));
    expect(search().get('tab')).toBe('cluster');
  });

  it('?machine=ps2&mtab=resources - карточка открыта на вкладке ресурсов; закрытие убирает параметры', async () => {
    mockFetch(backend());
    const user = userEvent.setup();
    renderPage('/nodes?machine=ps2&mtab=resources');

    const drawer = await screen.findByTestId('machine-drawer');
    expect(await within(drawer).findByText(ru.drawer.title.replace('{{code}}', 'ps2'))).toBeInTheDocument();
    expect(within(drawer).getByRole('tab', { name: ru.drawer.tabs.resources })).toHaveAttribute('aria-selected', 'true');

    await user.click(within(drawer).getByRole('button', { name: /close|закрыть/i }));
    await waitFor(() => expect(search().has('machine')).toBe(false));
    expect(search().has('mtab')).toBe(false);
  });

  it('клик по строке - ?machine= в адресе', async () => {
    mockFetch(backend());
    const user = userEvent.setup();
    renderPage();
    await within(fleet()).findByText('ps10');
    await user.click(within(fleet()).getByText('ps10'));
    expect(search().get('machine')).toBe('ps10');
    expect(await screen.findByText(ru.drawer.title.replace('{{code}}', 'ps10'))).toBeInTheDocument();
  });

  it('машины нет на странице (выключена) - карточка из обзора', async () => {
    mockFetch(backend());
    renderPage('/nodes?machine=ps9');
    expect(await screen.findByText(ru.drawer.title.replace('{{code}}', 'ps9'))).toBeInTheDocument();
  });

  it('чужая вкладка карточки в адресе - «Состояние»', async () => {
    mockFetch(backend());
    renderPage('/nodes?machine=ps2&mtab=bogus');
    const drawer = await screen.findByTestId('machine-drawer');
    await within(drawer).findByText(ru.drawer.title.replace('{{code}}', 'ps2'));
    expect(within(drawer).getByRole('tab', { name: ru.drawer.tabs.state })).toHaveAttribute('aria-selected', 'true');
  });
});

describe('Машины: меню «⋯» строки', () => {
  const more = (code: string) => ru.machine.moreActions.replace('{{code}}', code);

  it('включённую удалить нельзя; переключатель «включена» - на виду', async () => {
    mockFetch(backend());
    const user = userEvent.setup();
    const { queryClient } = renderPage();
    await waitFor(() => expect(queryClient.getQueryData(qk.role)).toBeDefined());
    const row = await within(fleet()).findByText('ps2');
    const tr = row.closest('tr') as HTMLElement;
    expect(within(tr).getByRole('switch', { name: ru.machine.enabledAria.replace('{{code}}', 'ps2') })).toBeChecked();

    await user.click(within(tr).getByRole('button', { name: more('ps2') }));
    const del = await screen.findByRole('menuitem', { name: new RegExp(ru.common.delete) });
    expect(del).toHaveAttribute('aria-disabled', 'true');
    // Клик по меню не открывает карточку строки.
    expect(search().has('machine')).toBe(false);
  });

  it('выключенную - удаление с подтверждением окном', async () => {
    const fn = mockFetch(
      backend([machine('ps9', { enabled: false })], (url, init) =>
        init?.method === 'DELETE' && urlPath(url) === '/api/v1/targets/ps9' ? { status: 204 } : undefined,
      ),
    );
    const user = userEvent.setup();
    const { queryClient } = renderPage();
    await waitFor(() => expect(queryClient.getQueryData(qk.role)).toBeDefined());
    await user.click(screen.getByTestId('show-disabled'));
    await within(fleet()).findByText('ps9');

    await user.click(within(fleet()).getByRole('button', { name: more('ps9') }));
    await user.click(await screen.findByRole('menuitem', { name: new RegExp(ru.common.delete) }));
    const [confirm] = await screen.findAllByText(ru.machine.deleteConfirm.replace('{{code}}', 'ps9'));
    const dialog = confirm.closest('.ant-modal') as HTMLElement;
    expect(within(dialog).getByText(ru.machine.deleteEffect)).toBeInTheDocument();
    expect(fn.mock.calls.some(([, i]) => i?.method === 'DELETE')).toBe(false);
    await user.click(within(dialog).getByRole('button', { name: ru.common.delete }));

    await waitFor(() => expect(fn.mock.calls.some(([u, i]) => i?.method === 'DELETE' && urlPath(String(u)) === '/api/v1/targets/ps9')).toBe(true));
    expect(await screen.findByText(ru.machine.deleted.replace('{{code}}', 'ps9'))).toBeInTheDocument();
  });
});

describe('ResourceSummary: итог одной плашкой', () => {
  const at = new Date().toISOString();
  it.each([
    {
      name: 'всё применено',
      observed: [{ resource: 'a', revision: 3, status: 'applied' as const, seen_at: at }],
      state: 'applied',
      text: '1 ✓',
    },
    {
      name: 'отстаёт',
      observed: [
        { resource: 'a', revision: 3, status: 'applied' as const, seen_at: at, desired_revision: 4 },
        { resource: 'b', revision: 3, status: 'applied' as const, seen_at: at, desired_revision: 5 },
      ],
      state: 'behind',
      text: '2 отстают',
    },
    {
      name: 'сбой важнее отставания',
      observed: [
        { resource: 'a', revision: 3, status: 'applied' as const, seen_at: at, desired_revision: 4 },
        { resource: 'b', revision: 3, status: 'failed' as const, seen_at: at, error: 'boom' },
      ],
      state: 'failed',
      text: '1 ошибка',
    },
  ])('$name', ({ observed, state, text }) => {
    const resources = observed.map((o) => o.resource);
    renderWithProviders(<ResourceSummary rows={resourceRows(resources, observed, observedDesired(observed))} />);
    const tag = screen.getByTestId('res-summary');
    expect(tag).toHaveAttribute('data-state', state);
    expect(tag).toHaveTextContent(text);
  });

  it('без ресурсов - «без ресурсов»', () => {
    renderWithProviders(<ResourceSummary rows={[]} />);
    expect(screen.getByText(ru.fleet.noResources)).toBeInTheDocument();
  });
});

describe('Машины на телефоне', () => {
  it('вместо таблицы - карточки; клик открывает карточку машины', async () => {
    // Узкий экран: срабатывает только запрос xs (max-width: 575px).
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('max-width: 575'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    mockFetch(backend());
    const user = userEvent.setup();
    renderPage('/nodes?sort=-cpu');

    const card = await screen.findByTestId('machine-card-ps10');
    expect(within(fleet()).queryByRole('table')).not.toBeInTheDocument();
    // Сортировка из адреса действует и на карточки.
    const order = within(screen.getByTestId('machine-cards'))
      .getAllByTestId(/^machine-card-/)
      .map((c) => c.getAttribute('data-testid'));
    expect(order).toEqual(['machine-card-ps10', 'machine-card-ps2', 'machine-card-pr1', 'machine-card-ps3']);
    expect(within(card).getByText('90%')).toBeInTheDocument();
    expect(within(card).getByText('40%')).toBeInTheDocument();
    expect(within(card).getByText('3')).toBeInTheDocument();
    // Статус в карточке - итоговый, как в таблице: молчащая ps3 не «в сети».
    const silent = screen.getByTestId('machine-card-ps3');
    expect(await within(silent).findByText(/молчит/)).toBeInTheDocument();
    expect(within(silent).queryByText(ru.status.online)).not.toBeInTheDocument();

    await user.click(card);
    expect(search().get('machine')).toBe('ps10');
    expect(await screen.findByText(ru.drawer.title.replace('{{code}}', 'ps10'))).toBeInTheDocument();
  });
});
