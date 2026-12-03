// Пробы выхода (спецификация relay-via-exit, R10): вкладка «Пробы» карточки машины,
// сводка entry_checks у релея в таблице машин и события path_*/telegram_* в ленте.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';

import type { ExitProbeResult, Pair } from '@/api/types';
import ru from '@/i18n/ru.json';
import { ProbesTab, probesSummary, sortProbes } from '@/components/ExitProbes';
import MachineDrawer from '@/components/MachineDrawer';
import { RelayPathCell, relayPaths } from '@/components/RelayPath';
import { EventKindTag, filterEvents } from '@/pages/events/EventsPage';
import { NOW_ISO, machine, pairMachine, runtimeMachine } from './fleet-fixtures';
import { mockFetch, renderWithProviders } from './test-utils';

afterEach(() => {
  vi.unstubAllGlobals();
});

function probe(id: string, over: Partial<ExitProbeResult> = {}): ExitProbeResult {
  return {
    id,
    name: `pr2-${id}`,
    kind: 'relay_entry',
    target: 'relay.example.org:443',
    sni: 'cdn.example.org',
    relay_code: 'pr2',
    server_no: 3,
    ok: true,
    error: '',
    ms: 42,
    at: NOW_ISO(),
    ...over,
  };
}

const probes: ExitProbeResult[] = [
  probe('ep1', { name: 'pr2-ee' }),
  probe('ep2', { name: 'pr2-web', ok: false, error: 'tls handshake: connection reset by peer', ms: 5000 }),
  probe('telegram', {
    name: 'telegram',
    kind: 'telegram',
    target: '149.154.175.50:443,91.108.56.130:443',
    sni: undefined,
    relay_code: undefined,
    server_no: undefined,
    ok: true,
    error: '91.108.56.130:443',
    ms: 31,
  }),
];

describe('probesSummary / sortProbes', () => {
  it('считает входы и Telegram отдельно', () => {
    expect(probesSummary(probes)).toEqual({ entryOk: 1, entryTotal: 2, telegramOk: true });
    expect(probesSummary([probe('ep1')])).toEqual({ entryOk: 1, entryTotal: 1, telegramOk: undefined });
  });

  it('провалы первыми, Telegram в конце', () => {
    expect(sortProbes(probes).map((p) => p.id)).toEqual(['ep2', 'ep1', 'telegram']);
  });
});

describe('ProbesTab', () => {
  it('успех и провал: результат, мс, текст ошибки, сводка', () => {
    renderWithProviders(<ProbesTab m={runtimeMachine('ps2', { probes })} />);
    const table = screen.getByTestId('exit-probes');
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(3);

    // Провал - первая строка: красный результат и причина.
    expect(within(rows[0]).getByText('pr2-web')).toBeInTheDocument();
    expect(within(rows[0]).getByText(ru.probes.failed)).toBeInTheDocument();
    expect(within(rows[0]).getByText('tls handshake: connection reset by peer')).toBeInTheDocument();
    expect(within(rows[0]).getByText('5000')).toBeInTheDocument();

    expect(within(rows[1]).getByText('pr2-ee')).toBeInTheDocument();
    expect(within(rows[1]).getByText(ru.probes.ok)).toBeInTheDocument();
    expect(within(rows[1]).getByText('relay.example.org:443')).toBeInTheDocument();
    expect(within(rows[1]).getByText('SNI cdn.example.org')).toBeInTheDocument();
    expect(within(rows[1]).getByText('42')).toBeInTheDocument();

    // Telegram прошёл, недоступный DC виден, но не как провал.
    expect(within(rows[2]).getByText(ru.probes.telegram)).toBeInTheDocument();
    expect(within(rows[2]).getByText(ru.probes.dcDown.replace('{{error}}', '91.108.56.130:443'))).toBeInTheDocument();

    expect(screen.getByText(ru.probes.summary.replace('{{ok}}', '1').replace('{{total}}', '2'))).toBeInTheDocument();
    expect(screen.queryByText(ru.probes.stale)).not.toBeInTheDocument();
  });

  it('проб нет - пояснение', () => {
    renderWithProviders(<ProbesTab m={runtimeMachine('ps2')} />);
    expect(screen.getByText(ru.probes.empty)).toBeInTheDocument();
  });

  it('нода молчит - предупреждение об устаревших результатах', () => {
    renderWithProviders(<ProbesTab m={runtimeMachine('ps2', { probes, runtime_status: 'offline' })} />);
    expect(screen.getByText(ru.probes.stale)).toBeInTheDocument();
  });

  it('вкладка «Пробы» в карточке выхода, у релея её нет', () => {
    mockFetch(() => undefined);
    const { unmount } = renderWithProviders(
      <MachineDrawer machine={runtimeMachine('ps2', { probes })} onClose={() => {}} initialTab="probes" />,
    );
    expect(screen.getByRole('tab', { name: ru.drawer.tabs.probes })).toBeInTheDocument();
    expect(screen.getByText('pr2-web')).toBeInTheDocument();
    unmount();

    renderWithProviders(<MachineDrawer machine={machine('pr2', { kind: 'relay' })} onClose={() => {}} />);
    expect(screen.queryByRole('tab', { name: ru.drawer.tabs.probes })).not.toBeInTheDocument();
  });
});

describe('entry_checks у релея', () => {
  const at = '2026-12-03T10:00:00Z';
  const pairs: Pair[] = [
    {
      relay: pairMachine('pr2', { kind: 'relay' }),
      exits: [pairMachine('ps2', { relay_code: 'pr2', relay_status: 'ok' })],
      relay_down: false,
      foreign_bridge: false,
      status: 'ok',
      entry_checks: [
        { exit: 'ps2', ok: 3, total: 3, failed: [], at, stale: false },
        { exit: 'ps7', ok: 1, total: 3, failed: ['pr2-ee', 'pr2-web'], at, stale: false },
        { exit: 'ps9', ok: 0, total: 2, failed: ['pr2-s4-ee'], at, stale: true },
      ],
    },
  ];
  const label = (exit: string, ok: number, total: number) =>
    ru.fleet.entryChecked.replace('{{exit}}', exit).replace('{{ok}}', String(ok)).replace('{{total}}', String(total));

  it('relayPaths переносит entry_checks на релей', () => {
    expect(relayPaths(pairs).get('pr2')?.entryChecks).toHaveLength(3);
  });

  it('ok/total, провалы красным со списком, устаревшее - серым', () => {
    renderWithProviders(<RelayPathCell m={machine('pr2', { kind: 'relay' })} path={relayPaths(pairs).get('pr2')} />);

    const ok = screen.getByText(label('ps2', 3, 3));
    expect(ok.closest('.ant-tag')).toHaveClass('ant-tag-success');

    const bad = screen.getByText(label('ps7', 1, 3));
    expect(bad.closest('.ant-tag')).toHaveClass('ant-tag-error');
    const failed = within(screen.getByTestId('entry-check-ps7')).getByText(
      ru.fleet.entryFailed.replace('{{names}}', 'pr2-ee, pr2-web'),
    );
    expect(failed.closest('.ant-typography')).toHaveClass('ant-typography-danger');

    const stale = screen.getByText(label('ps9', 0, 2));
    expect(stale.closest('.ant-tag')).not.toHaveClass('ant-tag-error');
    expect(stale.closest('.ant-tag')).not.toHaveClass('ant-tag-success');
    const staleFailed = within(screen.getByTestId('entry-check-ps9')).getByText(
      ru.fleet.entryFailed.replace('{{names}}', 'pr2-s4-ee'),
    );
    expect(staleFailed.closest('.ant-typography')).toHaveClass('ant-typography-secondary');
  });

  it('без entry_checks у релея в порядке - прочерк', () => {
    renderWithProviders(<RelayPathCell m={machine('pr4', { kind: 'relay' })} path={{ pairStatus: 'ok' }} />);
    expect(screen.getByText('-')).toBeInTheDocument();
  });
});

describe('события проб R10', () => {
  it.each(['path_down', 'path_up', 'telegram_down', 'telegram_up'] as const)('%s подписан', (kind) => {
    renderWithProviders(<EventKindTag kind={kind} />);
    const tag = screen.getByText(ru.events.kinds[kind]);
    expect(tag.closest('.ant-tag')).toHaveClass(kind.endsWith('_down') ? 'ant-tag-error' : 'ant-tag-success');
  });

  it('фильтр по виду: path_down у релея с нодой в exit', () => {
    const events = [
      { id: 1, at: NOW_ISO(), machine: 'pr2', kind: 'path_down' as const, detail: 'pr2-ee: timeout', exit: 'ps2' },
      { id: 2, at: NOW_ISO(), machine: 'ps2', kind: 'telegram_down' as const, detail: '' },
    ];
    expect(filterEvents(events, undefined, 'path_down').map((e) => e.id)).toEqual([1]);
    expect(filterEvents(events, 'ps2').map((e) => e.id)).toEqual([2]);
  });
});
