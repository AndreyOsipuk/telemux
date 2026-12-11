// Горячие клавиши панели: ⌘K / Ctrl+K - палитра (и из поля ввода), «?» - шпаргалка,
// «g» и буква - раздел (в том числе в русской раскладке), в полях ввода буквы - текст.
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import { useLocation } from 'react-router';

import { usePanelHotkeys } from '@/hooks/useHotkeys';
import { mockFetch, renderWithProviders } from './test-utils';

function Harness({ onPalette, onHelp }: { onPalette: () => void; onHelp: () => void }) {
  usePanelHotkeys({ onPalette, onHelp });
  const loc = useLocation();
  return (
    <>
      <div data-testid="where">{loc.pathname}</div>
      <input aria-label="поле" />
    </>
  );
}

function setup(route = '/') {
  mockFetch(() => undefined);
  const onPalette = vi.fn();
  const onHelp = vi.fn();
  renderWithProviders(<Harness onPalette={onPalette} onHelp={onHelp} />, { route });
  return { onPalette, onHelp, where: () => screen.getByTestId('where').textContent };
}

const press = (key: string, code: string, target: Element = document.body, extra: KeyboardEventInit = {}) =>
  fireEvent.keyDown(target, { key, code, bubbles: true, ...extra });

describe('горячие клавиши', () => {
  it.each([
    ['o', 'KeyO', '/'],
    ['m', 'KeyM', '/nodes'],
    ['u', 'KeyU', '/users'],
    ['s', 'KeyS', '/servers'],
    ['e', 'KeyE', '/events'],
    ['c', 'KeyC', '/connections'],
    ['p', 'KeyP', '/map'],
  ])('g %s -> %s', (key, code, path) => {
    const { where } = setup('/api-docs');
    press('g', 'KeyG');
    press(key, code);
    expect(where()).toBe(path);
  });

  it('русская раскладка: «п» и «ь» на клавишах G и M ведут в «Машины»', () => {
    const { where } = setup();
    press('п', 'KeyG');
    press('ь', 'KeyM');
    expect(where()).toBe('/nodes');
  });

  it('буква без «g» и «g» в поле ввода не переходят', () => {
    const { where } = setup();
    press('m', 'KeyM');
    expect(where()).toBe('/');
    const field = screen.getByLabelText('поле');
    press('g', 'KeyG', field);
    press('m', 'KeyM', field);
    expect(where()).toBe('/');
  });

  it('⌘K и Ctrl+K открывают палитру даже из поля ввода; «?» - шпаргалку, но не в поле', () => {
    const { onPalette, onHelp } = setup();
    press('k', 'KeyK', document.body, { metaKey: true });
    press('k', 'KeyK', screen.getByLabelText('поле'), { ctrlKey: true });
    expect(onPalette).toHaveBeenCalledTimes(2);

    press('?', 'Slash', document.body, { shiftKey: true });
    expect(onHelp).toHaveBeenCalledTimes(1);
    press('?', 'Slash', screen.getByLabelText('поле'), { shiftKey: true });
    expect(onHelp).toHaveBeenCalledTimes(1);
  });
});
