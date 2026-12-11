// Тесты HintBanner: закрытие запоминается в localStorage по ключу экрана, другие ключи
// не затрагиваются.
import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import HintBanner from '@/components/HintBanner';
import ru from '@/i18n/ru.json';
import { renderWithProviders } from './test-utils';

describe('HintBanner', () => {
  it('закрывается и не показывается после повторного рендера', async () => {
    const user = userEvent.setup();
    const { unmount } = renderWithProviders(<HintBanner storageKey="events" title="Пояснение" />);
    expect(screen.getByText('Пояснение')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: ru.common.close }));
    expect(screen.queryByText('Пояснение')).not.toBeInTheDocument();
    expect(localStorage.getItem('telemux.hint.events')).toBe('1');

    unmount();
    renderWithProviders(<HintBanner storageKey="events" title="Пояснение" />);
    expect(screen.queryByText('Пояснение')).not.toBeInTheDocument();
  });

  it('закрытие одного экрана не прячет баннер другого', () => {
    localStorage.setItem('telemux.hint.events', '1');
    renderWithProviders(<HintBanner storageKey="servers" title="Про серверы" />);
    expect(screen.getByText('Про серверы')).toBeInTheDocument();
  });
});
