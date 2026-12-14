// Заголовок вкладки: «Раздел · telemux», с открытыми проблемами флота - «(N) ...»;
// проблемы считаются так же, как на «Обзоре».
import { afterEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/react';

import { documentTitle } from '@/hooks/useDocumentTitle';
import { DocumentTitle } from '@/layouts/PanelLayout';
import ru from '@/i18n/ru.json';
import { machine, overviewOf, pageOf, runtimeMachine, urlPath } from './fleet-fixtures';
import { mockFetch, renderWithProviders } from './test-utils';

afterEach(() => {
  vi.unstubAllGlobals();
  document.title = '';
});

function backend(machines = [runtimeMachine('exit-ok')]) {
  mockFetch((url) => {
    const path = urlPath(url);
    if (path === '/api/v1/overview') return { body: overviewOf(machines) };
    if (path === '/api/v1/pairs' || path === '/api/v1/servers') return { body: pageOf([], url) };
    return undefined;
  });
}

describe('documentTitle', () => {
  it('раздел, проблемы, неизвестный путь', () => {
    expect(documentTitle('Машины', 0)).toBe('Машины · telemux');
    expect(documentTitle('Машины', 3)).toBe('(3) Машины · telemux');
    expect(documentTitle(undefined, 0)).toBe('telemux');
  });
});

describe('заголовок вкладки', () => {
  it('без проблем - только раздел', async () => {
    backend();
    renderWithProviders(<DocumentTitle />, { route: '/nodes' });
    await waitFor(() => expect(document.title).toBe(`${ru.menu.nodes} · telemux`));
  });

  it('две молчащие машины - «(2)» перед разделом; «/» - это «Обзор»', async () => {
    backend([
      runtimeMachine('exit-ok'),
      machine('exit-silent', { runtime_status: 'offline' }),
      machine('exit-new', { seen_at: null }),
      machine('exit-off', { enabled: false, runtime_status: 'offline' }),
    ]);
    renderWithProviders(<DocumentTitle />, { route: '/' });
    await waitFor(() => expect(document.title).toBe(`(2) ${ru.menu.overview} · telemux`));
  });

  it('вложенный путь раздела узнаётся, неизвестный - просто telemux', async () => {
    backend();
    const { unmount } = renderWithProviders(<DocumentTitle />, { route: '/users/alice' });
    await waitFor(() => expect(document.title).toBe(`${ru.menu.users} · telemux`));
    unmount();
    renderWithProviders(<DocumentTitle />, { route: '/nowhere' });
    await waitFor(() => expect(document.title).toBe('telemux'));
  });
});
