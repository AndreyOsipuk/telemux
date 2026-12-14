// Свежесть данных: «обновлено N секунд назад» по последнему ответу /api/v1/overview
// и кнопка паузы автообновления всей панели.

import { useTranslation } from 'react-i18next';
import { Tooltip } from 'antd';
import { CaretRightOutlined, PauseOutlined } from '@ant-design/icons';

import { useOverview } from '@/api/queries';
import { useAutoRefreshPaused } from '@/hooks/useAutoRefresh';
import { useNow, useRelativeTime } from '@/hooks/useRelativeTime';
import './FreshnessIndicator.css';

export default function FreshnessIndicator({ compact = false }: { compact?: boolean }) {
  const { t } = useTranslation();
  const { dataUpdatedAt } = useOverview();
  const [paused, setPaused] = useAutoRefreshPaused();
  const now = useNow(1_000);
  const relative = useRelativeTime();

  const ago = dataUpdatedAt > 0 ? relative(Math.max(0, Math.floor((now - dataUpdatedAt) / 1000))) : null;
  const updated = ago ? t('freshness.updated', { ago }) : t('freshness.waiting');
  const text = paused ? `${t('freshness.paused')} · ${updated}` : updated;
  const action = paused ? t('freshness.resume') : t('freshness.pause');

  return (
    <div className={`freshness${paused ? ' is-paused' : ''}${compact ? ' is-compact' : ''}`}>
      <Tooltip title={compact ? `${text}. ${action}` : action} placement="right">
        <button
          type="button"
          className="freshness-toggle"
          aria-label={action}
          aria-pressed={paused}
          onClick={() => setPaused(!paused)}
        >
          {paused ? <CaretRightOutlined /> : <PauseOutlined />}
        </button>
      </Tooltip>
      {!compact && (
        <span className="freshness-text" data-testid="freshness-text" title={text}>
          {text}
        </span>
      )}
    </div>
  );
}
