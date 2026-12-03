// Тесты «Обзора»: плитки итогов, список проблем, карточка машины по клику,
// пустой флот, ошибки 401 и 500, флот больше 500 машин, сертификаты выключены.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { FLEET_REFRESH_MS, qk } from '@/api/queries';
import type { ExitProbeResult, Machine, Pair } from '@/api/types';
import ru from '@/i18n/ru.json';
import OverviewPage, { fleetProblems } from '@/pages/overview/OverviewPage';
import { NOW_ISO, machine, machineRuntime, overviewOf, pageOf, pairMachine, runtimeMachine, urlPath } from './fleet-fixtures';
import { mockFetch, renderWithProviders } from './test-utils';

afterEach(() => {
  vi.unstubAllGlobals();
});

const MACHINES: Machine[] = [
  runtimeMachine('relay-a', { kind: 'relay', agent_version: '0.7.0', mtg_version: '2.1.7' }),
  runtimeMachine('exit-a1', {
    runtime_status: 'degraded',
    telemt_api_ok: false,
    host: { cpu_pct: 95, mem_pct: 80, disk_pct: 10, load1: 3.5, net_rx_mbps: 0, net_tx_mbps: 0, uptime_s: 7200 },
    connections: 3,
    users_online: 2,
  }),
  machine('exit-new', { runtime_status: 'offline', seen_at: null, agent_version: undefined }),
];

const problemRow = (code: string, kind: string) => {
  const el = within(screen.getByTestId('overview-problems'))
    .getAllByRole('row')
    .find((r) => r.getAttribute('data-row-key')?.startsWith(`${code}/${kind}/`));
  if (!el) throw new Error(`нет проблемы ${code}/${kind}`);
  return el;
};

describe('fleetProblems', () => {
  it('молчит, нет агента, продукт не отвечает, ревизия упала или не дошла; выключенные - нет', () => {
    const ms: Machine[] = [
      runtimeMachine('ok'),
      machine('silent', { runtime_status: 'offline' }),
      machine('fresh', { seen_at: null }),
      runtimeMachine('deg', { runtime_status: 'degraded', telemt_api_ok: false }),
      machine('fail', { observed: [{ resource: 'mtg.config', revision: 3, status: 'failed', error: 'bad', seen_at: NOW_ISO() }] }),
      machine('late', { observed: [{ resource: 'telemt.users', revision: 3, status: 'applied', seen_at: NOW_ISO(), desired_revision: 5 }] }),
      machine('off', { enabled: false, runtime_status: 'offline' }),
    ];
    expect(fleetProblems(ms).map((p) => `${p.machine.code}:${p.kind}:${p.detail ?? ''}`)).toEqual([
      'silent:silent:',
      'fresh:no_agent:',
      'deg:degraded:telemt',
      'fail:apply_failed:bad',
      'late:behind:3 → 5',
    ]);
  });
});

const entryProbe = (over: Partial<ExitProbeResult> = {}): ExitProbeResult => ({
  id: 'p-4-ee',
  name: 'aeza2-ee',
  kind: 'relay_entry',
  target: '1.2.3.4:443',
  sni: 'ee.example.com',
  relay_code: 'aeza2',
  server_no: 4,
  ok: false,
  error: 'TLS timeout',
  ms: 5000,
  at: NOW_ISO(),
  ...over,
});
const tgProbe = (over: Partial<ExitProbeResult> = {}): ExitProbeResult => ({
  id: 'telegram',
  name: 'telegram',
  kind: 'telegram',
  target: '149.154.167.51:443',
  ok: true,
  error: '',
  ms: 40,
  at: NOW_ISO(),
  ...over,
});
const relay = (code: string, over: Partial<Machine> = {}) => runtimeMachine(code, { kind: 'relay', ...over });
const pairOf = (relayCode: string, status: Pair['status'], exits: string[] = []): Pair => ({
  relay: pairMachine(relayCode, { kind: 'relay' }),
  status,
  exits: exits.map((c) => pairMachine(c, { relay_code: relayCode })),
});
const brief = (ps: ReturnType<typeof fleetProblems>) =>
  ps.map((p) => `${p.machine.code}:${p.kind}:${p.entry ? `${p.entry.name}@${p.entry.node} ${p.entry.error}` : (p.detail ?? '')}`);

describe('fleetProblems - аварии пути', () => {
  it('проваленный вход релея с ноды - path_down с входом, нодой и ошибкой', () => {
    const ms = [relay('aeza2'), runtimeMachine('ps4', { relay_code: 'aeza2', probes: [entryProbe(), tgProbe()] })];
    expect(brief(fleetProblems(ms))).toEqual(['ps4:path_down:aeza2-ee@ps4 TLS timeout']);
  });

  it('несколько проваленных входов - отдельные проблемы с разными ключами', () => {
    const ms = [
      relay('aeza2'),
      runtimeMachine('ps4', { probes: [entryProbe(), entryProbe({ id: 'p-5-dd', name: 'aeza2-dd', error: 'connection refused' })] }),
    ];
    const ps = fleetProblems(ms);
    expect(brief(ps)).toEqual(['ps4:path_down:aeza2-ee@ps4 TLS timeout', 'ps4:path_down:aeza2-dd@ps4 connection refused']);
    expect(new Set(ps.map((p) => p.key)).size).toBe(2);
  });

  it('нода не видит Telegram - проблема; недоступные DC при ok - нет', () => {
    const ms = [
      runtimeMachine('ps4', { probes: [tgProbe({ ok: false, error: 'все DC недоступны' })] }),
      runtimeMachine('ps8', { probes: [tgProbe({ ok: true, error: 'DC5' })] }),
    ];
    expect(brief(fleetProblems(ms))).toEqual(['ps4:telegram_down:все DC недоступны']);
  });

  it('выключенная или выведенная машина с провалом - не проблема', () => {
    const ms = [
      relay('aeza2'),
      runtimeMachine('off', { enabled: false, probes: [entryProbe(), tgProbe({ ok: false, error: 'x' })] }),
      runtimeMachine('old', { probes: [entryProbe(), tgProbe({ ok: false, error: 'x' })] }),
    ];
    expect(fleetProblems(ms, (c) => c === 'old')).toEqual([]);
  });

  it('вход выключенного релея не тревожит', () => {
    const ms = [relay('aeza2', { enabled: false }), runtimeMachine('ps4', { probes: [entryProbe()] })];
    expect(fleetProblems(ms)).toEqual([]);
  });

  it('пробы молчащей ноды не учитываются - есть только silent', () => {
    const ms = [relay('aeza2'), machine('ps4', { runtime_status: 'offline', probes: [entryProbe()] })];
    expect(brief(fleetProblems(ms))).toEqual(['ps4:silent:']);
  });

  it('пары: релей упал, без своих нод; выключенный релей и пара ok - нет', () => {
    const ms = [relay('r-down'), relay('r-lone'), relay('r-ok'), relay('r-off', { enabled: false })];
    const pairs: Pair[] = [
      pairOf('r-down', 'down', ['e1']),
      pairOf('r-lone', 'no_exit'),
      pairOf('r-ok', 'ok', ['e2']),
      pairOf('r-off', 'down', ['e3']),
      { exits: [pairMachine('orphan')], relay: null },
    ];
    expect(brief(fleetProblems(ms, undefined, pairs))).toEqual(['r-down:pair_down:', 'r-lone:no_exit:']);
  });

  it('релей пришёл через чужой мост - foreign_bridge', () => {
    const ms = [relay('aeza2', { foreign_bridge: true, relay_via: 'ps9' })];
    expect(brief(fleetProblems(ms))).toEqual(['aeza2:foreign_bridge:ps9']);
  });
});

describe('OverviewPage', () => {
  it('аварии пути - в «Требует внимания» и в плитке проблем', async () => {
    const ms = [relay('aeza2'), runtimeMachine('ps4', { relay_code: 'aeza2', probes: [entryProbe(), tgProbe({ ok: false, error: 'DC down' })] })];
    mockFetch((url) => {
      if (url === '/api/v1/overview') return { body: overviewOf(ms) };
      if (urlPath(url) === '/api/v1/pairs') return { body: pageOf([pairOf('aeza2', 'down', ['ps4'])], url) };
      return undefined;
    });

    renderWithProviders(<OverviewPage />);

    await within(screen.getByTestId('overview-problems')).findByText(ru.overview.problemKind.pair_down);
    expect(within(problemRow('aeza2', 'pair_down')).getByText(ru.overview.problemKind.pair_down)).toBeInTheDocument();
    expect(within(problemRow('ps4', 'path_down')).getByText('вход aeza2-ee с ps4: TLS timeout')).toBeInTheDocument();
    expect(within(problemRow('ps4', 'telegram_down')).getByText('DC down')).toBeInTheDocument();
    expect(within(screen.getByTestId('tile-problems')).getByText(ru.overview.problemsOpen).closest('.ant-statistic')).toHaveTextContent('3');
    expect(screen.queryByText(ru.overview.noProblems)).not.toBeInTheDocument();
  });

  it('плитки: машины, подключения, проблемы, сертификаты', async () => {
    mockFetch((url) => (url === '/api/v1/overview' ? { body: overviewOf(MACHINES) } : undefined));

    renderWithProviders(<OverviewPage />);

    const machines = await screen.findByTestId('tile-machines');
    expect(within(machines).getByText(ru.overview.agentsOnline).closest('.ant-statistic')).toHaveTextContent('2');
    expect(within(machines).getByText(ru.overview.agentsSilent).closest('.ant-statistic')).toHaveTextContent('1');
    expect(within(machines).getByText(ru.overview.total).closest('.ant-statistic')).toHaveTextContent('3');

    const conns = screen.getByTestId('tile-connections');
    expect(within(conns).getByText(ru.overview.total).closest('.ant-statistic')).toHaveTextContent('43');
    expect(within(conns).getByText(ru.overview.usersOnline).closest('.ant-statistic')).toHaveTextContent('9');

    expect(within(screen.getByTestId('tile-problems')).getByText(ru.overview.problemsOpen).closest('.ant-statistic')).toHaveTextContent('2');

    const certs = screen.getByTestId('tile-certs');
    expect(within(certs).getByText('истекают за 14 дней').closest('.ant-statistic')).toHaveTextContent('1');
    expect(within(certs).getByText(ru.overview.certsMissing).closest('.ant-statistic')).toHaveTextContent('1');
  });

  it('список проблем вместо таблицы машин; клик - карточка машины', async () => {
    const fetchFn = mockFetch((url) => {
      if (url === '/api/v1/overview') return { body: overviewOf(MACHINES) };
      if (urlPath(url) === '/api/v1/machines/exit-a1/runtime') return { body: machineRuntime('exit-a1') };
      return undefined;
    });
    const user = userEvent.setup();

    renderWithProviders(<OverviewPage />);
    await within(screen.getByTestId('overview-problems')).findByText(ru.overview.problemKind.degraded);
    expect(within(problemRow('exit-a1', 'degraded')).getByText('telemt')).toBeInTheDocument();
    expect(within(problemRow('exit-new', 'no_agent')).getByText(ru.overview.problemKind.no_agent)).toBeInTheDocument();
    expect(screen.queryByTestId('overview-machines')).not.toBeInTheDocument();

    await user.click(problemRow('exit-a1', 'degraded'));
    await screen.findByTestId('machine-state');
    expect(screen.getByText('Машина exit-a1')).toBeInTheDocument();
    expect(fetchFn.mock.calls.map(([u]) => String(u))).toContain('/api/v1/machines/exit-a1/runtime');
  });

  it('проблем нет', async () => {
    mockFetch((url) =>
      url === '/api/v1/overview'
        ? { body: overviewOf([runtimeMachine('relay-a')], { connections: { total: 0, users_online: 0 } }) }
        : undefined,
    );

    renderWithProviders(<OverviewPage />);

    expect(await screen.findByText(ru.overview.noProblems)).toBeInTheDocument();
    expect(screen.getByTestId('tile-machines')).toBeInTheDocument();
  });

  it('сертификаты выключены - плитка так и говорит', async () => {
    mockFetch((url) => (url === '/api/v1/overview' ? { body: overviewOf(MACHINES, { certs: null }) } : undefined));

    renderWithProviders(<OverviewPage />);

    expect(await within(await screen.findByTestId('tile-certs')).findByText(ru.overview.certsOff)).toBeInTheDocument();
  });

  it('флот больше 500 машин - предупреждение', async () => {
    mockFetch((url) =>
      url === '/api/v1/overview'
        ? { body: overviewOf(MACHINES, { truncated: true, machines: { total: 812, online: 800, silent: 2 } }) }
        : undefined,
    );

    renderWithProviders(<OverviewPage />);

    expect(await screen.findByText('Показаны первые 3 из 812 машин')).toBeInTheDocument();
  });

  it('401 - «сессия истекла»', async () => {
    mockFetch((url) =>
      url === '/api/v1/overview' ? { status: 401, body: { code: 'unauthorized', message: 'unauthorized' } } : undefined,
    );

    renderWithProviders(<OverviewPage />);

    expect(await screen.findByText(ru.errors.unauthorized)).toBeInTheDocument();
  });

  it('500 - понятный текст без деталей базы', async () => {
    mockFetch((url) => (url === '/api/v1/overview' ? { status: 500, body: { code: 'internal', message: 'pq: boom' } } : undefined));

    renderWithProviders(<OverviewPage />);

    expect(await screen.findByText('Ошибка сервера (500). Подробности - в журнале демона.')).toBeInTheDocument();
    expect(screen.queryByText(/pq: boom/)).not.toBeInTheDocument();
  });

  it('обновляется раз в 30 секунд', async () => {
    mockFetch((url) => (url === '/api/v1/overview' ? { body: overviewOf(MACHINES) } : undefined));

    const { queryClient } = renderWithProviders(<OverviewPage />);
    await screen.findByTestId('tile-machines');

    const q = queryClient.getQueryCache().find({ queryKey: qk.overview });
    expect((q?.options as { refetchInterval?: unknown }).refetchInterval).toBe(FLEET_REFRESH_MS);
  });
});
