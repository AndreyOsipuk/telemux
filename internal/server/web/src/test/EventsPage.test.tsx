// Тесты «Событий»: по умолчанию инциденты (пара склеена в строку с длительностью,
// идущие сверху красным, конец без начала помечен), переключение на ленту, период,
// машина и вид - в адресе страницы и читаются из него, время относительное.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLocation } from 'react-router';

import type { MachineEvent } from '@/api/types';
import ru from '@/i18n/ru.json';
import EventsPage from '@/pages/events/EventsPage';
import { urlPath } from './fleet-fixtures';
import { mockFetch, renderWithProviders } from './test-utils';

afterEach(() => {
  vi.unstubAllGlobals();
});

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

const EVENTS: MachineEvent[] = [
  { id: 1, at: ago(3 * 60), machine: 'ps8', kind: 'down', detail: 'агент молчит' },
  { id: 2, at: ago(3 * 60 - 84), machine: 'ps8', kind: 'up', detail: 'снова отчитывается' },
  { id: 3, at: ago(125), machine: 'ps6', kind: 'down', detail: 'ps6 молчит' },
  { id: 4, at: ago(30), machine: 'ps4', kind: 'telegram_up', detail: 'Telegram снова доступен' },
  { id: 5, at: ago(10), machine: 'ps2', kind: 'apply_failed', detail: 'mtg.config: bad' },
  { id: 6, at: ago(3 * 24 * 60), machine: 'ps1', kind: 'apply_failed', detail: 'три дня назад' },
];

function backend(ev: MachineEvent[] = EVENTS) {
  return (url: string) =>
    urlPath(url) === '/api/v1/events' ? { body: { data: ev, paging: { total: ev.length, limit: 500, offset: 0 } } } : undefined;
}

// Текущий адрес страницы - проверить, что фильтры попали в URL.
function Location() {
  const loc = useLocation();
  return <div data-testid="location">{loc.search}</div>;
}

const rowOf = (text: string) => {
  const tr = screen.getByText(text).closest('tr');
  if (!tr) throw new Error(`нет строки с «${text}»`);
  return tr;
};
const rowKeys = () => [...document.querySelectorAll('tbody tr[data-row-key]')].map((r) => r.getAttribute('data-row-key'));

describe('EventsPage - инциденты', () => {
  it('по умолчанию: пара склеена, идущий сверху красным, одиночные как есть', async () => {
    mockFetch(backend());

    renderWithProviders(<EventsPage />, { route: '/events' });

    await screen.findByTestId('events-incidents');
    await screen.findByText('ps6 молчит');
    // ps6 идёт - первой строкой; дальше новыми первыми (период по умолчанию - 7 дней).
    expect(rowKeys()[0]).toBe('i3');
    const ongoing = within(rowOf('ps6 молчит')).getByTestId('ongoing');
    expect(ongoing).toHaveTextContent('идёт 2 ч 5 мин');
    expect(ongoing).toHaveClass('ant-typography-danger');

    // down + up ps8 - одна строка с длительностью; up отдельной строкой нет.
    const ps8 = rowOf('агент молчит');
    expect(ps8).toHaveTextContent('1 ч 24 мин');
    expect(ps8).toHaveTextContent('→');
    expect(screen.queryByText('снова отчитывается')).not.toBeInTheDocument();

    // Конец без начала - помечен.
    expect(within(rowOf('Telegram снова доступен')).getByTestId('start-unknown')).toHaveTextContent(ru.events.startUnknown);

    // Время - относительное.
    expect(within(rowOf('mtg.config: bad')).getByText('10 минут назад')).toBeInTheDocument();
    expect(rowKeys()).toHaveLength(5);
  });

  it('период «24 ч» убирает старое и пишется в адрес', async () => {
    mockFetch(backend());
    const user = userEvent.setup();

    renderWithProviders(
      <>
        <EventsPage />
        <Location />
      </>,
      { route: '/events' },
    );
    await screen.findByText('три дня назад');

    await user.click(screen.getByText(ru.events.periods['24h']));

    await waitFor(() => expect(screen.queryByText('три дня назад')).not.toBeInTheDocument());
    expect(screen.getByTestId('location')).toHaveTextContent('period=24h');
  });

  it('фильтры и режим читаются из адреса', async () => {
    mockFetch(backend());

    renderWithProviders(<EventsPage />, { route: '/events?mode=feed&machine=ps8&period=24h' });

    await screen.findByTestId('events-feed');
    expect(await screen.findByText('снова отчитывается')).toBeInTheDocument();
    expect(screen.getByText('агент молчит')).toBeInTheDocument();
    expect(screen.queryByText('ps6 молчит')).not.toBeInTheDocument();
    expect(rowKeys()).toEqual(['2', '1']);
  });

  it('переключение на ленту: события по одному, режим и машина - в адресе', async () => {
    mockFetch(backend());
    const user = userEvent.setup();

    renderWithProviders(
      <>
        <EventsPage />
        <Location />
      </>,
      { route: '/events' },
    );
    await screen.findByText('агент молчит');

    await user.click(screen.getByText(ru.events.modes.feed));
    await screen.findByTestId('events-feed');
    expect(await screen.findByText('снова отчитывается')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('mode=feed');

    await user.click(screen.getByRole('combobox', { name: ru.events.filterMachine }));
    await user.click((await screen.findAllByTitle('ps8')).at(-1)!);
    await waitFor(() => expect(screen.queryByText('ps6 молчит')).not.toBeInTheDocument());
    expect(screen.getByTestId('location')).toHaveTextContent('machine=ps8');
  });

  it('баннер-пояснение закрывается и не возвращается', async () => {
    mockFetch(backend([]));
    const user = userEvent.setup();

    renderWithProviders(<EventsPage />, { route: '/events' });
    expect(screen.getByText(ru.events.hint)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: ru.common.close }));
    expect(screen.queryByText(ru.events.hint)).not.toBeInTheDocument();
    expect(localStorage.getItem('telemux.hint.events')).toBe('1');
    expect(await screen.findByText(ru.events.empty)).toBeInTheDocument();
  });
});
