// Тесты экрана «Машины»: вкладка «Машины» (/api/v1/machines, постранично) и вкладка
// «Узлы кластера» (/api/nodes) со статусом по последнему heartbeat.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { FLEET_REFRESH_MS, qk } from '@/api/queries';
import type { ClusterNode, Machine } from '@/api/types';
import ru from '@/i18n/ru.json';
import NodesPage, { NODE_STALE_SECONDS, fleetCounts, nodeStatus } from '@/pages/nodes/NodesPage';
import { cert, connection, logEntry, machine, machineRuntime, overviewOf, pageOf, runtimeMachine, urlParam, urlPath } from './fleet-fixtures';
import { mockFetch, renderWithProviders } from './test-utils';

function node(code: string, last_seen_at: string | null, enabled = true): ClusterNode {
  return {
    code,
    name: code,
    address: 'srv-1.example.net',
    telemt_api_url: '',
    role: 'replica',
    enabled,
    last_seen_at,
  };
}

const NOW = Date.parse('2026-06-01T12:00:00Z');
const ago = (sec: number) => new Date(NOW - sec * 1000).toISOString();

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('nodeStatus', () => {
  it.each([
    { name: 'никогда не видели (null)', seen: null, want: 'unknown' },
    { name: 'битая дата', seen: 'not-a-date', want: 'unknown' },
    { name: 'только что', seen: ago(0), want: 'online' },
    { name: 'свежий heartbeat', seen: ago(10), want: 'online' },
    { name: 'ровно на пороге', seen: ago(NODE_STALE_SECONDS), want: 'online' },
    { name: 'старше порога на секунду', seen: ago(NODE_STALE_SECONDS + 1), want: 'offline' },
    { name: 'час молчания', seen: ago(3600), want: 'offline' },
    { name: 'время в будущем (сбитые часы)', seen: ago(-120), want: 'online' },
  ])('$name -> $want', ({ seen, want }) => {
    expect(nodeStatus(node('n', seen), NOW)).toBe(want);
  });
});

const MACHINES: Machine[] = [
  machine('relay-a', {
    kind: 'relay',
    via: 'exit-a1',
    agent_version: '0.6.1',
    resources: ['telemt.users', 'mtg.config'],
    observed: [
      { resource: 'telemt.users', revision: 9, status: 'applied', seen_at: new Date().toISOString() },
      { resource: 'mtg.config', revision: 2, status: 'failed', error: 'mtg: bad secret', seen_at: new Date().toISOString() },
    ],
  }),
  machine('exit-a1', {
    relay_code: 'relay-a',
    resources: [],
    observed: [],
    checks: [{ name: 'bridge', ok: false, error: 'tunnel down' }],
  }),
  machine('exit-new', { relay_code: 'relay-a', seen_at: null, agent_version: undefined, observed: [], enabled: false }),
];

// Список машин как у мастера: enabled=true/false фильтрует по включённости.
function machinesPage(all: Machine[], url: string) {
  const en = urlParam(url, 'enabled');
  return pageOf(en === null ? all : all.filter((m) => String(m.enabled) === en), url);
}

function backend(machines: Machine[], nodes: ClusterNode[] = []) {
  return (url: string) => {
    if (urlPath(url) === '/api/v1/machines') return { body: machinesPage(machines, url) };
    if (url === '/api/nodes') return { body: { nodes } };
    return undefined;
  };
}

const fleetRow = (code: string) => {
  const el = within(screen.getByTestId('fleet-machines'))
    .getAllByRole('row')
    .find((r) => r.getAttribute('data-row-key') === code);
  if (!el) throw new Error(`нет строки ${code}`);
  return el;
};

describe('NodesPage: машины флота', () => {
  it('код, вид, релей, агент и мост, видели, проверки, ресурсы', async () => {
    const fetchFn = mockFetch(backend(MACHINES));
    const user = userEvent.setup();

    renderWithProviders(<NodesPage />);
    await within(screen.getByTestId('fleet-machines')).findByText('0.6.1');

    expect(screen.getByRole('tab', { name: ru.nodes.tabs.machines })).toHaveAttribute('aria-selected', 'true');
    const relay = fleetRow('relay-a');
    expect(within(relay).getByText(ru.kinds.relay)).toBeInTheDocument();
    expect(within(relay).getByText('0.6.1')).toBeInTheDocument();
    expect(within(relay).getByText(/^\d+ секунд\S* назад$/)).toBeInTheDocument();
    // Мост отчёта - в подсказке у «видели», чтобы не обрезался в узкой колонке.
    expect(within(relay).queryByText('через exit-a1')).not.toBeInTheDocument();
    await user.hover(within(relay).getByTestId('seen-relay-a'));
    expect(await screen.findByText('через exit-a1')).toBeInTheDocument();
    expect(screen.getByText('агент 0.6.1')).toBeInTheDocument();
    await user.unhover(within(relay).getByTestId('seen-relay-a'));

    // Ресурсы - одной плашкой худшего состояния, полный список с ревизиями - по наведению.
    const res = within(relay).getByTestId('res-summary');
    expect(res).toHaveTextContent('1 ошибка');
    expect(res).toHaveAttribute('data-state', 'failed');
    expect(within(relay).queryByTestId('res-telemt.users')).not.toBeInTheDocument();
    await user.hover(res);
    const resPop = await screen.findByTestId('res-popover');
    expect(within(resPop).getByTestId('res-telemt.users')).toHaveTextContent('telemt.users 9');
    expect(within(resPop).getByTestId('res-telemt.users')).toHaveAttribute('data-state', 'applied');
    expect(within(resPop).getByTestId('res-mtg.config')).toHaveAttribute('data-state', 'failed');
    expect(within(resPop).getByText('mtg.config: mtg: bad secret')).toBeInTheDocument();
    await user.unhover(res);

    const exit = fleetRow('exit-a1');
    expect(within(exit).getByText(ru.kinds.exit)).toBeInTheDocument();
    expect(within(exit).getByText('relay-a')).toBeInTheDocument();
    expect(within(exit).getByText(ru.fleet.noResources)).toBeInTheDocument();
    // Проверки - плашкой с именами непрошедших, ошибка - по наведению.
    const checks = within(exit).getByTestId('checks-summary');
    expect(checks).toHaveTextContent('bridge');
    expect(checks).toHaveAttribute('data-failed', '1');
    await user.hover(checks);
    const checksPop = await screen.findByTestId('checks-popover');
    expect(within(checksPop).getByTestId('check-bridge')).toHaveTextContent(`bridge: ${ru.fleet.checkFailed}`);
    expect(within(checksPop).getByText('tunnel down')).toBeInTheDocument();

    // Выключенная машина по умолчанию скрыта, мастеру уходит enabled=true.
    expect(within(screen.getByTestId('fleet-machines')).queryByText('exit-new')).not.toBeInTheDocument();
    const calls = () => fetchFn.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('/api/v1/machines'));
    expect(calls()[0]).toBe('/api/v1/machines?enabled=true&limit=50&offset=0');

    await user.click(screen.getByTestId('show-disabled'));
    await within(screen.getByTestId('fleet-machines')).findByText('exit-new');
    const fresh = fleetRow('exit-new');
    expect(within(fresh).getByText(ru.fleet.noAgent)).toBeInTheDocument();
    // «выключена» - под кодом, а не рядом с ним (иначе код сжимается в столбик).
    const code = within(fresh).getByTestId('code-exit-new');
    expect(code.querySelector('.machine-code-line')).toHaveTextContent('exit-new');
    expect(code.querySelector('.machine-code-line')).not.toHaveTextContent(ru.nodes.disabled);
    expect(code.querySelector('.machine-code-tags')).toHaveTextContent(ru.nodes.disabled);
    expect(calls()).toContain('/api/v1/machines?limit=50&offset=0');
  });

  it('колонок с версиями telemt и mtg-multi в таблице машин нет; колонка пути подписана', async () => {
    mockFetch(backend([runtimeMachine('ps5', { telemt_version: '3.5.17', mtg_version: '1.15.0-webalias' })]));

    renderWithProviders(<NodesPage />);
    const fleet = screen.getByTestId('fleet-machines');
    await within(fleet).findByText('ps5');

    const headers = within(fleet)
      .getAllByRole('columnheader')
      .map((h) => h.textContent);
    expect(headers).not.toContain('telemt');
    expect(headers).not.toContain('mtg-multi');
    expect(headers).toContain(ru.fleet.pathColumn);
    expect(within(fleet).queryByText('3.5.17')).not.toBeInTheDocument();
    expect(within(fleet).queryByText('1.15.0-webalias')).not.toBeInTheDocument();
  });

  it('пустой флот - «Машин флота пока нет»', async () => {
    mockFetch(backend([]));

    renderWithProviders(<NodesPage />);

    expect(await screen.findByText(ru.nodes.fleetEmpty)).toBeInTheDocument();
  });

  it('пагинация: страница по 50, вторая - offset=50', async () => {
    const many = Array.from({ length: 53 }, (_, i) => machine(`m-${String(i + 1).padStart(2, '0')}`));
    const fetchFn = mockFetch(backend(many));
    const user = userEvent.setup();

    renderWithProviders(<NodesPage />);
    const fleet = screen.getByTestId('fleet-machines');
    await within(fleet).findByText('m-01');
    expect(within(fleet).getByText('Всего 53')).toBeInTheDocument();
    expect(within(fleet).getByText('m-50')).toBeInTheDocument();

    await user.click(within(fleet).getByRole('button', { name: 'Страница 2' }));

    expect(await within(fleet).findByText('m-51')).toBeInTheDocument();
    expect(within(fleet).queryByText('m-01')).not.toBeInTheDocument();
    expect(fetchFn.mock.calls.map(([u]) => String(u))).toContain('/api/v1/machines?enabled=true&limit=50&offset=50');
  });

  it('500 у машин флота - понятный текст, реестр узлов при этом виден', async () => {
    mockFetch((url) => {
      if (urlPath(url) === '/api/v1/machines') return { status: 500, body: { code: 'internal', message: 'pq: boom' } };
      if (url === '/api/nodes') return { body: { nodes: [node('master-1', new Date().toISOString())] } };
      return undefined;
    });

    const user = userEvent.setup();

    renderWithProviders(<NodesPage />);

    const fleet = screen.getByTestId('fleet-machines');
    expect(await within(fleet).findByText('Ошибка сервера (500). Подробности - в журнале демона.')).toBeInTheDocument();
    expect(screen.queryByText(/pq: boom/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: ru.nodes.tabs.cluster }));
    expect(await within(screen.getByTestId('cluster-nodes')).findByText('master-1')).toBeInTheDocument();
  });

  it('401 - «сессия истекла»', async () => {
    mockFetch((url) =>
      urlPath(url) === '/api/v1/machines' ? { status: 401, body: { code: 'unauthorized', message: 'unauthorized' } } : undefined,
    );

    renderWithProviders(<NodesPage />);

    expect(await within(screen.getByTestId('fleet-machines')).findByText(ru.errors.unauthorized)).toBeInTheDocument();
  });

  it('машины флота обновляются раз в 30 секунд', async () => {
    mockFetch(backend(MACHINES));

    const { queryClient } = renderWithProviders(<NodesPage />);
    await within(screen.getByTestId('fleet-machines')).findByText('0.6.1');

    const q = queryClient.getQueryCache().find({ queryKey: qk.machines(50, 0, true) });
    expect((q?.options as { refetchInterval?: unknown }).refetchInterval).toBe(FLEET_REFRESH_MS);
  });
});

describe('NodesPage: узлы управления кластером', () => {
  it('вкладка из адреса: подпись, статусы, «выключена» и порог 90 с в подсказке', async () => {
    const now = Date.now();
    const iso = (sec: number) => new Date(now - sec * 1000).toISOString();
    mockFetch((url) =>
      url === '/api/nodes'
        ? {
            body: {
              nodes: [
                node('fresh', iso(5)),
                node('stale', iso(NODE_STALE_SECONDS * 10)),
                node('never', null),
                node('off', iso(5), false),
              ],
            },
          }
        : undefined,
    );

    const user = userEvent.setup();

    renderWithProviders(<NodesPage />, { route: '/nodes?tab=cluster' });

    const cluster = screen.getByTestId('cluster-nodes');
    expect(screen.queryByTestId('fleet-machines')).not.toBeInTheDocument();
    expect(await within(cluster).findByText('fresh')).toBeInTheDocument();
    expect(within(cluster).getByText(ru.nodes.clusterTitle)).toBeInTheDocument();
    expect(within(cluster).getByText(ru.nodes.clusterHint)).toBeInTheDocument();
    expect(within(cluster).getByText(ru.status.online)).toBeInTheDocument();
    expect(within(cluster).getByText(ru.status.offline)).toBeInTheDocument();
    expect(within(cluster).getByText(ru.status.unknown)).toBeInTheDocument();
    expect(within(cluster).getByText(ru.nodes.disabled)).toBeInTheDocument();

    // «не в сети» рядом с «видели 15 минут назад» объяснён порогом heartbeat.
    const hint = ru.nodes.staleHint.replace('{{seconds}}', String(NODE_STALE_SECONDS));
    expect(screen.queryByText(hint)).not.toBeInTheDocument();
    await user.hover(within(cluster).getByTestId('node-offline-stale'));
    expect(await screen.findByText(hint)).toBeInTheDocument();
    // У «в сети» отдельной подсказки нет.
    expect(within(cluster).queryByTestId('node-offline-fresh')).not.toBeInTheDocument();
  });

  it('ошибка сети - баннер с понятным текстом', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))));

    const user = userEvent.setup();

    renderWithProviders(<NodesPage />);

    // Каждая вкладка (машины, версии, кластер) - со своим баннером; скрытые не рендерятся.
    await screen.findAllByText(ru.errors.network, {}, { timeout: 5000 });
    expect(within(screen.getByTestId('fleet-machines')).getAllByText(ru.errors.network)).toHaveLength(1);
    expect(screen.getAllByText(ru.errors.network)).toHaveLength(1);

    await user.click(screen.getByRole('tab', { name: ru.nodes.tabs.stack }));
    expect(await within(screen.getByTestId('stack-card')).findByText(ru.errors.network, {}, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.queryByTestId('fleet-machines')).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: ru.nodes.tabs.cluster }));
    expect(await within(screen.getByTestId('cluster-nodes')).findByText(ru.errors.network, {}, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.queryByTestId('stack-card')).not.toBeInTheDocument();
  });
});

describe('NodesPage: runtime машин и карточка машины', () => {
  const RT: Machine[] = [
    runtimeMachine('relay-a', {
      kind: 'relay',
      mtg_version: '2.1.7',
      agent_version: '0.7.0',
      observed: [
        { resource: 'telemt.users', revision: 7, status: 'applied', seen_at: new Date().toISOString(), desired_revision: 9 },
      ],
      checks: [{ name: 'bridge', ok: true }],
    }),
    runtimeMachine('exit-a1', { relay_code: 'relay-a', runtime_status: 'degraded', telemt_api_ok: false }),
    machine('exit-old', { relay_code: 'relay-a', runtime_status: 'offline' }),
  ];

  function rtBackend() {
    return (url: string) => {
      const path = urlPath(url);
      if (path === '/api/v1/machines') return { body: pageOf(RT, url) };
      if (path === '/api/v1/overview') return { body: overviewOf(RT) };
      if (url === '/api/nodes') return { body: { nodes: [] } };
      if (path === '/api/v1/machines/relay-a/runtime') return { body: machineRuntime('relay-a') };
      if (path === '/api/v1/connections') return { body: pageOf([connection('relay-a', 'alice_1')], url) };
      if (path === '/api/v1/log-errors')
        return { body: pageOf([{ machine: 'relay-a', key: 'alice_1', kind: 'limit', count: 17 }], url) };
      if (path === '/api/v1/targets/relay-a/apply-log') return { body: pageOf([logEntry(0, { error: 'apply boom', status: 'failed' })], url) };
      if (path === '/api/v1/certs') return { body: pageOf([cert('relay-a', 'web.example.com')], url) };
      return undefined;
    };
  }

  it('карточки считают только включённые машины, выключенные - подписью', async () => {
    const ms: Machine[] = [
      runtimeMachine('ps2'),
      runtimeMachine('ps3', { runtime_status: 'degraded' }),
      machine('ps4', { runtime_status: 'offline' }),
      // Выключенные: одна ещё шлёт отчёты - в «Агент в сети» её тоже не считаем.
      runtimeMachine('pr2', { enabled: false }),
      machine('pr3', { enabled: false, runtime_status: 'offline' }),
    ];
    // Мастер считает total и online по всем машинам, silent - по включённым.
    mockFetch((url) => {
      const path = urlPath(url);
      if (path === '/api/v1/machines') return { body: machinesPage(ms, url) };
      if (path === '/api/v1/overview') return { body: overviewOf(ms, { machines: { total: 5, online: 3, silent: 1 } }) };
      if (url === '/api/nodes') return { body: { nodes: [] } };
      return undefined;
    });

    renderWithProviders(<NodesPage />);

    const counters = await screen.findByTestId('fleet-counters');
    expect(within(counters).getByText(ru.nodes.total).closest('.ant-statistic')).toHaveTextContent('3');
    expect(within(counters).getByText(ru.nodes.online).closest('.ant-statistic')).toHaveTextContent('2');
    expect(within(counters).getByText(ru.nodes.offline).closest('.ant-statistic')).toHaveTextContent('1');
    expect(within(counters).getByTestId('fleet-disabled-count')).toHaveTextContent('ещё 2 выключены');
  });

  it('обрезанный обзор - итоги мастера как есть, без подписи о выключенных', () => {
    const ms = [runtimeMachine('a'), machine('b', { enabled: false })];
    expect(fleetCounts(overviewOf(ms, { truncated: true, machines: { total: 900, online: 700, silent: 5 } }))).toEqual({
      total: 900,
      online: 700,
      silent: 5,
      disabled: 0,
    });
  });

  it('карточки «всего / в сети / не в сети» и runtime-колонки', async () => {
    mockFetch(rtBackend());

    renderWithProviders(<NodesPage />);

    const counters = await screen.findByTestId('fleet-counters');
    expect(within(counters).getByText(ru.nodes.total).closest('.ant-statistic')).toHaveTextContent('3');
    expect(within(counters).getByText(ru.nodes.online).closest('.ant-statistic')).toHaveTextContent('2');
    expect(within(counters).getByText(ru.nodes.offline).closest('.ant-statistic')).toHaveTextContent('1');
    expect(within(counters).queryByTestId('fleet-disabled-count')).not.toBeInTheDocument();

    await within(screen.getByTestId('fleet-machines')).findAllByText('12.5%');
    const relay = fleetRow('relay-a');
    // Статус - итоговый: у релея ревизия не дошла, агент при этом в сети - второй строкой.
    expect(within(relay).getByText(ru.health.short.behind)).toBeInTheDocument();
    expect(within(relay).getByText('агент: в сети')).toBeInTheDocument();
    expect(within(relay).getByText('12.5%')).toBeInTheDocument();
    expect(within(relay).getByText('40%')).toBeInTheDocument();
    expect(within(relay).getByText('55%')).toBeInTheDocument();
    expect(within(relay).getByText('40')).toBeInTheDocument();
    // Аптайм - в карточке машины, в таблице ему места нет.
    expect(within(relay).queryByText('3 д')).not.toBeInTheDocument();
    expect(within(fleetRow('exit-a1')).getByText(ru.status.degraded)).toBeInTheDocument();
    expect(within(fleetRow('exit-old')).getByText(/^молчит /)).toBeInTheDocument();
  });

  it('клик по машине - карточка: состояние, ресурсы, подключения, журнал, история, сертификаты', async () => {
    const fetchFn = mockFetch(rtBackend());
    const user = userEvent.setup();
    const calls = () => fetchFn.mock.calls.map(([u]) => String(u));

    renderWithProviders(<NodesPage />);
    await within(screen.getByTestId('fleet-machines')).findAllByText('12.5%');
    await user.click(fleetRow('relay-a'));

    // «Состояние» - runtime целиком.
    const state = await screen.findByTestId('machine-state');
    expect(within(state).getByText('91%')).toHaveClass('ant-typography-danger');
    expect(within(state).getByText('10.3 Мбит/с')).toBeInTheDocument();
    expect(within(state).getByText('120')).toBeInTheDocument();
    expect(within(state).getByText('connection refused')).toBeInTheDocument();
    // Вкладки, которые не открывали, ничего не грузят.
    expect(calls().some((u) => urlPath(u) === '/api/v1/log-errors')).toBe(false);

    await user.click(screen.getByRole('tab', { name: ru.drawer.tabs.resources }));
    const drawer = screen.getByTestId('machine-drawer');
    const res = await within(drawer).findByTestId('res-telemt.users');
    expect(res).toHaveTextContent('telemt.users 7/9');
    expect(res).toHaveAttribute('data-state', 'behind');

    await user.click(screen.getByRole('tab', { name: ru.drawer.tabs.connections }));
    expect(await screen.findByText('alice_1')).toBeInTheDocument();
    const conn = calls().find((u) => urlPath(u) === '/api/v1/connections') ?? '';
    expect(urlParam(conn, 'machine')).toBe('relay-a');
    expect(urlParam(conn, 'min_connections')).toBe('0');

    await user.click(screen.getByRole('tab', { name: ru.drawer.tabs.logErrors }));
    expect(await screen.findByText('17')).toBeInTheDocument();
    const log = calls().find((u) => urlPath(u) === '/api/v1/log-errors') ?? '';
    expect(urlParam(log, 'machine')).toBe('relay-a');
    const since = Date.parse(urlParam(log, 'since') ?? '');
    expect(Math.abs(Date.now() - 24 * 3600_000 - since)).toBeLessThan(60_000);

    await user.click(screen.getByRole('tab', { name: ru.drawer.tabs.history }));
    expect(await screen.findByText('apply boom')).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: ru.drawer.tabs.certs }));
    expect(await screen.findByText('web.example.com')).toBeInTheDocument();
    await waitFor(() => expect(calls()).toContain('/api/v1/certs?machine=relay-a&limit=20&offset=0'));
  });

  it('машина без runtime-отчёта - «агент ещё не присылал»', async () => {
    mockFetch((url) => {
      if (urlPath(url) === '/api/v1/machines') return { body: pageOf([machine('exit-new', { runtime_status: 'offline' })], url) };
      if (urlPath(url) === '/api/v1/machines/exit-new/runtime')
        return { body: { code: 'exit-new', seen_at: null, stale: true, agent_version: '', host: null, telemt: null, mtg: null } };
      return undefined;
    });
    const user = userEvent.setup();

    renderWithProviders(<NodesPage />);
    await within(screen.getByTestId('fleet-machines')).findByText('exit-new');
    await user.click(fleetRow('exit-new'));

    expect(await screen.findByText(ru.drawer.noRuntime)).toBeInTheDocument();
  });

  it('карточка: 500 у runtime - понятный текст', async () => {
    mockFetch((url) => {
      if (urlPath(url) === '/api/v1/machines') return { body: pageOf(RT, url) };
      if (urlPath(url) === '/api/v1/machines/relay-a/runtime') return { status: 500, body: { code: 'internal', message: 'pq: boom' } };
      return undefined;
    });
    const user = userEvent.setup();

    renderWithProviders(<NodesPage />);
    await within(screen.getByTestId('fleet-machines')).findAllByText('relay-a');
    await user.click(fleetRow('relay-a'));

    expect(await screen.findByText('Ошибка сервера (500). Подробности - в журнале демона.')).toBeInTheDocument();
  });
});
