// Глобальные горячие клавиши панели: ⌘K / Ctrl+K - палитра команд, «?» - шпаргалка,
// «g» и буква - переход в раздел (как в GitHub/Linear). Буквы сверяются по
// физической клавише (KeyboardEvent.code), чтобы работать и в русской раскладке.

import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router';

// Вторая клавиша после «g» -> раздел.
export const GO_TARGETS: { code: string; key: string; path: string; titleKey: string }[] = [
  { code: 'KeyO', key: 'o', path: '/', titleKey: 'menu.overview' },
  { code: 'KeyM', key: 'm', path: '/nodes', titleKey: 'menu.nodes' },
  { code: 'KeyU', key: 'u', path: '/users', titleKey: 'menu.users' },
  { code: 'KeyS', key: 's', path: '/servers', titleKey: 'menu.servers' },
  { code: 'KeyE', key: 'e', path: '/events', titleKey: 'menu.events' },
  { code: 'KeyC', key: 'c', path: '/connections', titleKey: 'menu.connections' },
  { code: 'KeyP', key: 'p', path: '/map', titleKey: 'menu.map' },
];

// Сколько ждать вторую клавишу после «g».
const GO_TIMEOUT_MS = 1500;

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || '');
}

// Подпись сочетания палитры: «⌘K» на маке, «Ctrl K» на остальных.
export function paletteShortcut(): string {
  return isMacPlatform() ? '⌘K' : 'Ctrl K';
}

// Фокус в поле ввода: одиночные буквы - это текст, а не команды.
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag !== 'INPUT') return false;
  const type = (target as HTMLInputElement).type;
  return !['button', 'checkbox', 'radio', 'submit', 'reset', 'range', 'color', 'file'].includes(type);
}

const keyIs = (e: KeyboardEvent, code: string, key: string) => e.code === code || e.key.toLowerCase() === key;

export interface PanelHotkeys {
  onPalette: () => void;
  onHelp: () => void;
}

export function usePanelHotkeys({ onPalette, onHelp }: PanelHotkeys) {
  const navigate = useNavigate();
  const handlers = useRef({ onPalette, onHelp, navigate });
  handlers.current = { onPalette, onHelp, navigate };

  useEffect(() => {
    let goPressedAt = 0;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      const h = handlers.current;
      // ⌘K работает и из поля ввода: так палитру открывают в Grafana/Vercel.
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && keyIs(e, 'KeyK', 'k')) {
        e.preventDefault();
        goPressedAt = 0;
        h.onPalette();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.defaultPrevented || isTypingTarget(e.target)) return;

      if (e.key === '?') {
        e.preventDefault();
        goPressedAt = 0;
        h.onHelp();
        return;
      }
      if (goPressedAt && Date.now() - goPressedAt < GO_TIMEOUT_MS) {
        goPressedAt = 0;
        const target = GO_TARGETS.find((g) => keyIs(e, g.code, g.key));
        if (target) {
          e.preventDefault();
          h.navigate(target.path);
        }
        return;
      }
      goPressedAt = !e.shiftKey && keyIs(e, 'KeyG', 'g') ? Date.now() : 0;
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}
