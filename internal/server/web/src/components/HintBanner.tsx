// Синий баннер-пояснение экрана, который можно закрыть: закрытие запоминается в
// localStorage под ключом storageKey, и при следующих заходах баннер не показывается.

import { useState, type ReactNode } from 'react';
import type { CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert } from 'antd';

const PREFIX = 'telemux.hint.';

// Закрыт ли баннер; localStorage недоступен (приватный режим) - считаем открытым.
function readClosed(key: string): boolean {
  try {
    return window.localStorage.getItem(PREFIX + key) === '1';
  } catch {
    return false;
  }
}

function saveClosed(key: string) {
  try {
    window.localStorage.setItem(PREFIX + key, '1');
  } catch {
    // Не запомнили - баннер вернётся после перезагрузки, это не ошибка.
  }
}

export interface HintBannerProps {
  // Ключ в localStorage (без префикса), уникальный для экрана: «events», «servers».
  storageKey: string;
  title: ReactNode;
  description?: ReactNode;
  style?: CSSProperties;
}

export default function HintBanner({ storageKey, title, description, style }: HintBannerProps) {
  const { t } = useTranslation();
  const [closed, setClosed] = useState(() => readClosed(storageKey));
  if (closed) return null;
  return (
    <Alert
      type="info"
      showIcon
      style={{ marginBottom: 16, ...style }}
      title={title}
      description={description}
      closable={{
        'aria-label': t('common.close'),
        onClose: () => {
          saveClosed(storageKey);
          setClosed(true);
        },
      }}
    />
  );
}
