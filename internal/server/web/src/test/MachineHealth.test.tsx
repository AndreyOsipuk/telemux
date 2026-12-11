// Итоговый статус машины (utils/health.ts): «в сети» - лишь «агент шлёт отчёты», а нода с
// аварией пути тоже шлёт. Итог в таблице машин, шапке карточки и на карте; на карте ещё
// красная линия аварийного пути, серые цифры молчащей машины и свой штрих «теста»;
// графики нагрузки - пороги 75/90% и подписи оси Y в HTML-колонке.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { TFunction } from 'i18next';

import type { ExitProbeResult, Machine } from '@/api/types';
import { i18n } from '@/i18n';
import ru from '@/i18n/ru.json';
import LineChart, { axisWidth } from '@/components/LineChart';
import { HealthStatusCell } from '@/components/MachineCells';
import MachineDrawer from '@/components/MachineDrawer';
import MapPage, { buildMap, downPaths, pathDown, relayServersLabel } from '@/pages/map/MapPage';
import { healthText, machineHealth } from '@/utils/health';
import { fleetProblems } from '@/utils/problems';
import { machine, machineRuntime, overviewOf, runtimeMachine, urlPath } from './fleet-fixtures';
import { endpoint, server } from './server-fixtures';
import { mockFetch, renderWithProviders } from './test-utils';

afterEach(() => {
  vi.unstubAllGlobals();
});

function probe(over: Partial<ExitProbeResult> = {}): ExitProbeResult {
  return {
    id: 'ep1',
    name: 'pr1-ee',
    kind: 'relay_entry',
    target: 'pr1.example.org:443',
    relay_code: 'pr1',
    server_no: 1,
    ok: false,
    error: 'connection refused',
    ms: 5000,
    at: new Date().toISOString(),
    ...over,
  };
}

// Нода в сети, но её проба на вход релея pr1 не проходит - как ps2 на проде.
const broken = () => runtimeMachine('ps1', { probes: [probe()] });
const t = i18n.getFixedT('ru') as unknown as TFunction;
const dur = (s: number) => `${Math.floor(s / 3600)} ч`;

describe('machineHealth', () => {
  const health = (m: Machine, all: Machine[] = [m]) => machineHealth(m, fleetProblems(all));

  it('авария пути при агенте «в сети» - error, а не ok', () => {
    const h = health(broken());
    expect(h.runtime).toBe('online');
    expect(h.level).toBe('error');
    expect(h.primary?.kind).toBe('path_down');
    expect(healthText(h, t, dur)).toBe('авария: вход pr1');
  });

  it('молчание перекрывает остальное: off и «молчит 6 ч»', () => {
    const seen = new Date(Date.now() - 6 * 3600_000).toISOString();
    const m = machine('ps1', {
      runtime_status: 'offline',
      runtime_seen_at: seen,
      observed: [{ resource: 'telemt.users', revision: 7, status: 'failed', seen_at: seen, error: 'boom' }],
    });
    const h = health(m);
    expect(h.level).toBe('off');
    expect(h.primary?.kind).toBe('silent');
    expect(h.reasons.map((p) => p.kind)).toEqual(['silent', 'apply_failed']);
    expect(healthText(h, t, dur)).toBe('молчит 6 ч');
  });

  it('веса: продукт не отвечает важнее отстающей ревизии, оба - warn', () => {
    const m = runtimeMachine('ps1', {
      runtime_status: 'degraded',
      telemt_api_ok: false,
      observed: [{ resource: 'telemt.users', revision: 7, status: 'applied', seen_at: new Date().toISOString(), desired_revision: 8 }],
    });
    const h = health(m);
    expect(h.level).toBe('warn');
    expect(h.primary?.kind).toBe('degraded');
    expect(h.reasons).toHaveLength(2);
  });

  it('без проблем - по статусу агента', () => {
    expect(health(runtimeMachine('a')).level).toBe('ok');
    expect(health(runtimeMachine('a', { runtime_status: 'stale' })).level).toBe('warn');
    expect(health(machine('a', { enabled: false, runtime_status: 'offline' })).level).toBe('off');
    expect(health(machine('a')).level).toBe('unknown');
    expect(healthText(health(runtimeMachine('a')), t, dur)).toBe(ru.status.online);
  });
});

describe('HealthStatusCell', () => {
  it('итог из обзора, статус агента второй строкой, причины в подсказке', async () => {
    const m = broken();
    mockFetch((url) => (urlPath(url) === '/api/v1/overview' ? { body: overviewOf([m]) } : undefined));
    renderWithProviders(<HealthStatusCell m={m} />);
    expect(await screen.findByText('авария: вход pr1')).toBeInTheDocument();
    expect(screen.getByText('агент: в сети')).toBeInTheDocument();
    await userEvent.setup().hover(screen.getByText('авария: вход pr1'));
    expect(await screen.findByTestId('health-reasons')).toHaveTextContent('вход pr1-ee с ps1: connection refused');
  });

  it('обзор не загрузился - итог по самой машине', async () => {
    mockFetch(() => undefined);
    renderWithProviders(<HealthStatusCell m={broken()} />);
    expect(await screen.findByText('авария: вход pr1')).toBeInTheDocument();
  });
});

describe('MachineDrawer: итог в шапке и причины', () => {
  it('клик по причине открывает вкладку, где её видно', async () => {
    const m = broken();
    mockFetch((url) => {
      const path = urlPath(url);
      if (path === '/api/v1/overview') return { body: overviewOf([m]) };
      if (path === '/api/v1/machines/ps1/runtime') return { body: machineRuntime('ps1') };
      return undefined;
    });
    renderWithProviders(<MachineDrawer machine={m} onClose={() => {}} />);
    const reasons = await screen.findByTestId('machine-health-reasons');
    const drawer = screen.getByTestId('machine-drawer');
    expect(within(drawer).getAllByText('авария: вход pr1').length).toBeGreaterThan(0);
    expect(screen.getByRole('tab', { name: ru.drawer.tabs.state })).toHaveAttribute('aria-selected', 'true');
    await userEvent.setup().click(within(reasons).getByTestId('health-reason-path_down'));
    await waitFor(() => expect(screen.getByRole('tab', { name: ru.drawer.tabs.probes })).toHaveAttribute('aria-selected', 'true'));
  });

  it('без проблем - причин нет, в шапке статус агента', async () => {
    const m = runtimeMachine('ps1');
    mockFetch((url) => {
      const path = urlPath(url);
      if (path === '/api/v1/overview') return { body: overviewOf([m]) };
      if (path === '/api/v1/machines/ps1/runtime') return { body: machineRuntime('ps1') };
      return undefined;
    });
    renderWithProviders(<MachineDrawer machine={m} onClose={() => {}} />);
    expect(await screen.findByTestId('machine-state')).toBeInTheDocument();
    expect(screen.queryByTestId('machine-health-reasons')).not.toBeInTheDocument();
    expect(within(screen.getByTestId('machine-drawer')).getByText(ru.status.online)).toBeInTheDocument();
  });
});

describe('Карта: итог, авария пути, несвежие цифры, «тест»', () => {
  it('relayServersLabel группирует номера по продукту', () => {
    expect(relayServersLabel([server(1), server(2), server(3), server(5, { engine: 'mtg' })])).toBe('telemt 1, 2, 3 · mtg-multi 5');
  });

  it('downPaths: путь сервера с аварией; проба без номера сервера - любой сервер релея', () => {
    const model = buildMap([
      server(1, { relay_code: 'pr1', node_code: 'ps1', endpoints: [endpoint('ee')] }),
      server(2, { relay_code: 'pr1', node_code: 'ps1', endpoints: [endpoint('ee')] }),
    ]);
    const exact = downPaths(fleetProblems([broken()]));
    expect(model.paths.map((p) => !!pathDown(exact, p))).toEqual([true, false]);
    const any = downPaths(fleetProblems([runtimeMachine('ps1', { probes: [probe({ server_no: undefined })] })]));
    expect(model.paths.map((p) => !!pathDown(any, p))).toEqual([true, true]);
  });

  it('линия аварии красная, «тест» - точками, у молчащей машины цифры серые с «назад»', async () => {
    const ps2 = machine('ps2', { runtime_status: 'offline', runtime_seen_at: new Date(Date.now() - 2 * 3600_000).toISOString(), connections: 40, users_online: 6 });
    mockFetch((url) => {
      if (urlPath(url) === '/api/v1/servers')
        return {
          body: {
            data: [
              server(1, { relay_code: 'pr1', node_code: 'ps1', endpoints: [endpoint('ee')] }),
              server(2, { relay_code: 'pr1', node_code: 'ps2', endpoints: [endpoint('ee')], state: 'test' }),
            ],
            paging: { total: 2, limit: 100, offset: 0 },
          },
        };
      if (urlPath(url) === '/api/v1/overview') return { body: overviewOf([runtimeMachine('pr1', { kind: 'relay' }), broken(), ps2]) };
      return undefined;
    });
    renderWithProviders(<MapPage />);
    const down = await screen.findByTestId('map-path-1:pr1:ps1');
    await waitFor(() => expect(down).toHaveAttribute('data-down', 'true'));
    expect(down).toHaveAttribute('stroke-dasharray', '7 4');
    const test = screen.getByTestId('map-path-2:pr1:ps2');
    expect(test).not.toHaveAttribute('data-down');
    expect(test).toHaveAttribute('stroke-dasharray', '1 5');
    // Узел: итог, а не «в сети».
    expect(within(screen.getByTestId('map-node-ps1')).getByText('авария: вход pr1')).toBeInTheDocument();
    // Молчащая машина: цифры - прошлые.
    const load = screen.getByTestId('map-load-ps2');
    expect(load).toHaveAttribute('data-stale', 'true');
    expect(load).toHaveTextContent('40 подкл. · 6 онлайн · 2 часа назад');
    expect(screen.getByTestId('map-load-ps1')).not.toHaveAttribute('data-stale');
    expect(screen.getByText(ru.map.legendDown)).toBeInTheDocument();
  });
});

describe('LineChart: пороги и ось Y', () => {
  it('пунктир порогов ниже верха шкалы; подписи Y - в HTML-колонке по ширине подписи', () => {
    render(
      <LineChart
        times={[0, 60_000]}
        series={[{ key: 'a', label: 'a', color: 'red', values: [10, 95] }]}
        format={(v) => `${v} Мбит/с`}
        yMax={100}
        thresholds={[
          { value: 75, color: 'orange' },
          { value: 90, color: 'red' },
          { value: 150, color: 'red' },
        ]}
        testId="c"
      />,
    );
    expect(screen.getByTestId('chart-threshold-75')).toHaveAttribute('stroke-dasharray', '4 4');
    expect(screen.getByTestId('chart-threshold-90')).toBeInTheDocument();
    expect(screen.queryByTestId('chart-threshold-150')).not.toBeInTheDocument();
    const axis = screen.getByTestId('chart-y-axis');
    expect(within(axis).getByText('100 Мбит/с').tagName).toBe('SPAN');
    expect(axis.style.width).toBe(`${axisWidth(['0 Мбит/с', '50 Мбит/с', '100 Мбит/с'])}px`);
    expect(axisWidth(['12.3 Мбит/с'])).toBeGreaterThan(axisWidth(['50%']));
  });
});
