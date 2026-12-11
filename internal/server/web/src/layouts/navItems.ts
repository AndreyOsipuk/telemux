// Разделы панели: один список для сайдбара, палитры команд и заголовка вкладки.

import type { ComponentType } from 'react';
import {
  ApiOutlined,
  BellOutlined,
  ClusterOutlined,
  CloudServerOutlined,
  DashboardOutlined,
  DeploymentUnitOutlined,
  LinkOutlined,
  TeamOutlined,
} from '@ant-design/icons';

export interface NavSection {
  path: string;
  // Ключ i18n названия раздела (menu.*).
  titleKey: string;
  icon: ComponentType;
}

export const NAV_SECTIONS: NavSection[] = [
  { path: '/', titleKey: 'menu.overview', icon: DashboardOutlined },
  { path: '/servers', titleKey: 'menu.servers', icon: CloudServerOutlined },
  { path: '/map', titleKey: 'menu.map', icon: DeploymentUnitOutlined },
  { path: '/nodes', titleKey: 'menu.nodes', icon: ClusterOutlined },
  { path: '/connections', titleKey: 'menu.connections', icon: LinkOutlined },
  { path: '/users', titleKey: 'menu.users', icon: TeamOutlined },
  { path: '/events', titleKey: 'menu.events', icon: BellOutlined },
  { path: '/api-docs', titleKey: 'menu.apiDocs', icon: ApiOutlined },
];

// Раздел текущего пути: «/» - только сам обзор, иначе startsWith('/') совпал бы со всеми.
export function sectionOf(pathname: string): NavSection | undefined {
  return NAV_SECTIONS.find((s) => (s.path === '/' ? pathname === '/' : pathname === s.path || pathname.startsWith(`${s.path}/`)));
}
