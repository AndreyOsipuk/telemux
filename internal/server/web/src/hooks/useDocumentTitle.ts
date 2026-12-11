// Заголовок вкладки: «Машины · telemux», с открытыми проблемами флота - «(3) Машины · telemux».

import { useEffect } from 'react';
import { useLocation } from 'react-router';
import { useTranslation } from 'react-i18next';

import { sectionOf } from '@/layouts/navItems';

export const APP_TITLE = 'telemux';

export function documentTitle(section: string | undefined, problems: number): string {
  const base = section ? `${section} · ${APP_TITLE}` : APP_TITLE;
  return problems > 0 ? `(${problems}) ${base}` : base;
}

export function useDocumentTitle(problems: number) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const section = sectionOf(pathname);
  const title = documentTitle(section ? t(section.titleKey) : undefined, problems);
  useEffect(() => {
    document.title = title;
  }, [title]);
}
