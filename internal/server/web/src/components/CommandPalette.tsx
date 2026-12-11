// Палитра команд (⌘K / Ctrl+K): поиск по разделам, машинам, серверам и пользователям
// плюс быстрые действия. Данные запрашиваются только при открытии: тело палитры
// монтируется, когда модалка открыта. Рядом - шпаргалка горячих клавиш («?»).

import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { useTranslation } from 'react-i18next';
import { Input, Modal } from 'antd';
import { BgColorsOutlined, GlobalOutlined, SearchOutlined } from '@ant-design/icons';

import { useOverview, useServers, useUsers } from '@/api/queries';
import { useDebounced } from '@/hooks/useDebounced';
import { StatusDot } from '@/components/StatusDot';
import { useTheme } from '@/hooks/useTheme';
import { GO_TARGETS, paletteShortcut } from '@/hooks/useHotkeys';
import { NAV_SECTIONS } from '@/layouts/navItems';
import { setLanguage } from '@/i18n';
import './CommandPalette.css';

// Сколько совпадений показывать в группе с данными (машины, серверы, пользователи).
const GROUP_LIMIT = 8;
// Пользователей ищет сервер (q - подстрока логина), запрос - с задержкой после набора.
const USERS_DEBOUNCE_MS = 250;

type Group = 'sections' | 'machines' | 'servers' | 'users' | 'actions';
const GROUP_ORDER: Group[] = ['sections', 'machines', 'servers', 'users', 'actions'];

export interface PaletteItem {
  id: string;
  group: Group;
  label: string;
  // Вторая строка: вид и статус машины, номер сервера.
  sub?: string;
  // Текст для поиска сверх label/sub (номер сервера и т.п.).
  extra?: string;
  icon?: ReactNode;
  run: () => void;
}

// Совпадение без учёта регистра по label, sub и extra.
export function matches(item: Pick<PaletteItem, 'label' | 'sub' | 'extra'>, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [item.label, item.sub, item.extra].some((s) => s?.toLowerCase().includes(q));
}

// Подсветка первого вхождения запроса в строке.
export function Highlight({ text, query }: { text: string; query: string }) {
  const q = query.trim().toLowerCase();
  const at = q ? text.toLowerCase().indexOf(q) : -1;
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <mark className="palette-mark">{text.slice(at, at + q.length)}</mark>
      {text.slice(at + q.length)}
    </>
  );
}

function PaletteBody({ onClose }: { onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const { toggleTheme } = useTheme();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const overview = useOverview();
  const servers = useServers({}, 100, 0);
  const userQuery = useDebounced(query.trim(), USERS_DEBOUNCE_MS);
  const users = useUsers(GROUP_LIMIT, 0, userQuery ? { q: userQuery } : {});
  const loading = overview.isLoading || servers.isLoading || users.isLoading;

  const items = useMemo<PaletteItem[]>(() => {
    const go = (path: string) => () => {
      onClose();
      navigate(path);
    };
    const sections: PaletteItem[] = NAV_SECTIONS.map((s) => {
      const Icon = s.icon;
      return { id: `section:${s.path}`, group: 'sections', label: t(s.titleKey), icon: <Icon />, run: go(s.path) };
    });
    const machines: PaletteItem[] = (overview.data?.data ?? []).map((m) => {
      const status = m.runtime_status ?? 'unknown';
      return {
        id: `machine:${m.code}`,
        group: 'machines',
        label: m.code,
        sub: `${t(`kinds.${m.kind}`)} · ${t(`status.${status}`)}`,
        icon: <StatusDot status={status} />,
        run: go(`/nodes?machine=${encodeURIComponent(m.code)}`),
      };
    });
    const serverItems: PaletteItem[] = (servers.data?.data ?? []).map((s) => ({
      id: `server:${s.no}`,
      group: 'servers',
      label: `${s.emoji ? `${s.emoji} ` : ''}${s.name}`,
      sub: t('palette.server', { no: s.no }),
      extra: String(s.no),
      run: go('/servers'),
    }));
    const userItems: PaletteItem[] = (users.data?.data ?? []).map((u) => ({
      id: `user:${u.username}`,
      group: 'users',
      label: u.username,
      run: go(`/users?q=${encodeURIComponent(u.username)}`),
    }));
    const actions: PaletteItem[] = [
      {
        id: 'action:theme',
        group: 'actions',
        label: t('palette.toggleTheme'),
        icon: <BgColorsOutlined />,
        run: () => {
          onClose();
          toggleTheme();
        },
      },
      {
        id: 'action:language',
        group: 'actions',
        label: t('palette.switchLanguage'),
        icon: <GlobalOutlined />,
        run: () => {
          onClose();
          setLanguage(i18n.language === 'ru' ? 'en' : 'ru');
        },
      },
    ];
    return [...sections, ...machines, ...serverItems, ...userItems, ...actions];
  }, [t, i18n.language, navigate, onClose, toggleTheme, overview.data, servers.data, users.data]);

  // Отфильтрованный список в порядке групп; длинные группы с данными обрезаются.
  const visible = useMemo(() => {
    const counts: Partial<Record<Group, number>> = {};
    return GROUP_ORDER.flatMap((g) =>
      items.filter((it) => {
        if (it.group !== g || !matches(it, query)) return false;
        const limited = g === 'machines' || g === 'servers' || g === 'users';
        counts[g] = (counts[g] ?? 0) + 1;
        return !limited || (counts[g] ?? 0) <= GROUP_LIMIT;
      }),
    );
  }, [items, query]);

  // Новый запрос - выбор снова на первом пункте.
  useEffect(() => setActive(0), [query]);
  const current = Math.min(active, Math.max(0, visible.length - 1));

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${current}"]`);
    el?.scrollIntoView?.({ block: 'nearest' });
  }, [current]);

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (visible.length === 0) return;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActive((current + step + visible.length) % visible.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      visible[current]?.run();
    }
  };

  const optionId = (i: number) => `palette-option-${i}`;

  return (
    <div className="palette">
      <Input
        autoFocus
        size="large"
        variant="borderless"
        prefix={<SearchOutlined />}
        placeholder={t('palette.placeholder')}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={onKeyDown}
        role="combobox"
        aria-expanded
        aria-controls="palette-list"
        aria-activedescendant={visible.length > 0 ? optionId(current) : undefined}
        aria-label={t('palette.title')}
        className="palette-input"
      />
      <div className="palette-list" id="palette-list" role="listbox" ref={listRef} aria-label={t('palette.title')}>
        {visible.length === 0 && (
          <div className="palette-empty">{loading ? t('palette.loading') : t('palette.empty')}</div>
        )}
        {visible.map((it, i) => (
          <Fragment key={it.id}>
            {(i === 0 || visible[i - 1].group !== it.group) && (
              <div className="palette-group" role="presentation">
                {t(`palette.groups.${it.group}`)}
              </div>
            )}
            <div
              id={optionId(i)}
              data-index={i}
              role="option"
              aria-selected={i === current}
              className={`palette-item${i === current ? ' is-active' : ''}`}
              onMouseMove={() => i !== current && setActive(i)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => it.run()}
            >
              <span className="palette-icon">{it.icon}</span>
              <span className="palette-label">
                <Highlight text={it.label} query={query} />
              </span>
              {it.sub && (
                <span className="palette-sub">
                  <Highlight text={it.sub} query={query} />
                </span>
              )}
            </div>
          </Fragment>
        ))}
      </div>
      <div className="palette-hint">{t('palette.hint')}</div>
    </div>
  );
}

export default function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Modal
      open={open}
      onCancel={onClose}
      footer={null}
      closable={false}
      title={null}
      width={560}
      className="command-palette"
      destroyOnHidden
      styles={{ body: { padding: 0 } }}
    >
      {open && <PaletteBody onClose={onClose} />}
    </Modal>
  );
}

function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="palette-kbd">{children}</kbd>;
}

// Шпаргалка горячих клавиш.
export function HotkeysHelp({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const rows: { keys: ReactNode; label: string }[] = [
    { keys: <Kbd>{paletteShortcut()}</Kbd>, label: t('hotkeys.palette') },
    { keys: <Kbd>?</Kbd>, label: t('hotkeys.help') },
    ...GO_TARGETS.map((g) => ({
      keys: (
        <>
          <Kbd>g</Kbd> <span className="palette-then">{t('hotkeys.then')}</span> <Kbd>{g.key}</Kbd>
        </>
      ),
      label: t('hotkeys.go', { section: t(g.titleKey) }),
    })),
  ];
  return (
    <Modal open={open} onCancel={onClose} footer={null} title={t('hotkeys.title')} width={420} destroyOnHidden>
      <dl className="hotkeys-list">
        {rows.map((r) => (
          <div className="hotkeys-row" key={r.label}>
            <dt>{r.keys}</dt>
            <dd>{r.label}</dd>
          </div>
        ))}
      </dl>
    </Modal>
  );
}
