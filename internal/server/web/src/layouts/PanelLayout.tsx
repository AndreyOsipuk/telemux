// Оболочка страниц: сайдбар + содержимое. В 3x-ui каждая страница сама рисует
// ConfigProvider/Layout/AppSidebar, здесь это сделано один раз. Здесь же общие для
// всех разделов вещи: заголовок вкладки, палитра команд (⌘K) и горячие клавиши.

import { Suspense, useCallback, useState } from 'react';
import { Outlet } from 'react-router';
import { Layout, Spin } from 'antd';

import { useAuth } from '@/auth/AuthGate';
import { useTheme } from '@/hooks/useTheme';
import { useDocumentTitle } from '@/hooks/useDocumentTitle';
import { useFleetProblemCount } from '@/hooks/useFleetProblemCount';
import { usePanelHotkeys } from '@/hooks/useHotkeys';
import AppSidebar from './AppSidebar';
import NotMasterBanner from '@/components/NotMasterBanner';
import CommandPalette, { HotkeysHelp } from '@/components/CommandPalette';

// Заголовок вкладки отдельным компонентом: пересчёт проблем флота при каждом
// обновлении обзора не перерисовывает всю оболочку.
export function DocumentTitle() {
  useDocumentTitle(useFleetProblemCount());
  return null;
}

export default function PanelLayout() {
  const { isDark } = useTheme();
  const { authEnabled, logout } = useAuth();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const openPalette = useCallback(() => {
    setHelpOpen(false);
    setPaletteOpen(true);
  }, []);
  const closePalette = useCallback(() => setPaletteOpen(false), []);
  const openHelp = useCallback(() => {
    setPaletteOpen(false);
    setHelpOpen(true);
  }, []);
  usePanelHotkeys({ onPalette: openPalette, onHelp: openHelp });

  return (
    <Layout className={`panel-shell${isDark ? ' is-dark' : ''}`} hasSider>
      <DocumentTitle />
      <AppSidebar authEnabled={authEnabled} onLogout={() => void logout()} onOpenPalette={openPalette} />
      <Layout className="content-shell">
        <Layout.Content className="content-area">
          <NotMasterBanner />
          <Suspense
            fallback={
              <div className="page-loading">
                <Spin size="large" />
              </div>
            }
          >
            <Outlet />
          </Suspense>
        </Layout.Content>
      </Layout>
      <CommandPalette open={paletteOpen} onClose={closePalette} />
      <HotkeysHelp open={helpOpen} onClose={() => setHelpOpen(false)} />
    </Layout>
  );
}
