// «Машины»: сверху плитки «всего / в сети / не в сети» по включённым машинам
// (/api/v1/overview), под ними - вкладки (выбранная - в адресе, ?tab=):
// 1. «Машины» (FleetMachines) - таблица машин флота с сортировкой, поиском и фильтрами,
//    на телефоне - карточки; клик - карточка машины (?machine=).
// 2. «Версии и обновления» (StackCard, ?tab=stack).
// 3. «Узлы кластера» (ClusterNodes, ?tab=cluster) - мастер и реплики самого telemux.
// Выключенные машины скрыты из машин и версий, пока не включён «показать выключенные».

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useIsFetching, useQueryClient } from '@tanstack/react-query';
import { Button, Card, Col, Row, Space, Statistic, Switch, Tabs, Tooltip, Typography } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';

import { useOverview } from '@/api/queries';
import type { Overview } from '@/api/types';
import { oneOf, useUrlParams } from '@/hooks/useUrlParams';
import ClusterNodes from './ClusterNodes';
import FleetMachines from './FleetMachines';
import StackCard from './StackCard';
import './NodesPage.css';

export { NODE_STALE_SECONDS, nodeStatus } from './ClusterNodes';

export interface FleetCounts {
  total: number;
  online: number;
  silent: number;
  disabled: number;
}

// Итоги для плиток - по включённым машинам. Мастер считает total и online по всем
// машинам (silent - уже только по включённым), поэтому, пока список обзора полный,
// total и online пересчитываются по нему; обрезанный список (больше 500 машин) - итоги
// мастера как есть, без подписи о выключенных.
export function fleetCounts(o: Pick<Overview, 'machines' | 'data' | 'truncated'>): FleetCounts {
  const m = o.machines;
  if (o.truncated) return { total: m.total, online: m.online, silent: m.silent, disabled: 0 };
  const on = o.data.filter((x) => x.enabled);
  return {
    total: on.length,
    online: on.filter((x) => x.runtime_status === 'online' || x.runtime_status === 'degraded').length,
    silent: m.silent,
    disabled: o.data.length - on.length,
  };
}

// Плитки над вкладками: короткие подписи (на телефоне - в одну строку), пояснения - в
// подсказках; есть выключенные - мелкая подпись «ещё N выключено».
function FleetCounters() {
  const { t } = useTranslation();
  const overview = useOverview();
  if (!overview.data) return null;
  const m = fleetCounts(overview.data);
  const title = (text: string, hint: string) => (
    <Tooltip title={hint}>
      <span className="counter-title">{text}</span>
    </Tooltip>
  );
  return (
    <Row gutter={[12, 12]} className="fleet-counters" data-testid="fleet-counters">
      <Col xs={8}>
        <Card size="small">
          <Statistic title={title(t('nodes.total'), t('nodes.totalHint'))} value={m.total} />
          {m.disabled > 0 && (
            <Typography.Text type="secondary" style={{ fontSize: 12 }} data-testid="fleet-disabled-count">
              {t('nodes.moreDisabled', { count: m.disabled })}
            </Typography.Text>
          )}
        </Card>
      </Col>
      <Col xs={8}>
        <Card size="small">
          <Statistic
            title={title(t('nodes.online'), t('nodes.onlineHint'))}
            value={m.online}
            styles={{ content: { color: 'var(--ant-color-success)' } }}
          />
        </Card>
      </Col>
      <Col xs={8}>
        <Card size="small">
          <Statistic
            title={title(t('nodes.offline'), t('nodes.offlineHint'))}
            value={m.silent}
            styles={{ content: m.silent > 0 ? { color: 'var(--ant-color-error)' } : undefined }}
          />
        </Card>
      </Col>
    </Row>
  );
}

const TABS = ['machines', 'stack', 'cluster'] as const;
type NodesTab = (typeof TABS)[number];

export default function NodesPage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const url = useUrlParams();
  const tab = oneOf<NodesTab>(url.get('tab'), TABS, 'machines');
  // Кнопка «Обновить» - для всех вкладок.
  const fleetKey = (k: unknown) => k === 'machines' || k === 'nodes' || k === 'overview' || k === 'stack' || k === 'pairs';
  const fetching = useIsFetching({ predicate: (q) => fleetKey(q.queryKey[0]) });
  const refreshAll = () => qc.invalidateQueries({ predicate: (q) => fleetKey(q.queryKey[0]) });
  // Выключенные машины по умолчанию скрыты из таблиц машин и версий.
  const [showDisabled, setShowDisabled] = useState(false);

  return (
    <>
      <div className="page-header">
        <h1>{t('menu.nodes')}</h1>
        <Space wrap>
          <Tooltip title={t('nodes.showDisabledHint')}>
            <label className="show-disabled">
              <Switch size="small" checked={showDisabled} onChange={setShowDisabled} data-testid="show-disabled" />
              <span>{t('nodes.showDisabled')}</span>
            </label>
          </Tooltip>
          <Button icon={<ReloadOutlined />} onClick={() => void refreshAll()} loading={fetching > 0}>
            {t('common.refresh')}
          </Button>
        </Space>
      </div>
      <FleetCounters />
      <Tabs
        activeKey={tab}
        // Вкладка по умолчанию из адреса убирается; карточка машины - только на «Машинах».
        onChange={(k) => url.set({ tab: k === 'machines' ? null : k, ...(k === 'machines' ? {} : { machine: null, mtab: null }) })}
        destroyOnHidden
        items={[
          { key: 'machines', label: t('nodes.tabs.machines'), children: <FleetMachines showDisabled={showDisabled} /> },
          { key: 'stack', label: t('nodes.tabs.stack'), children: <StackCard showDisabled={showDisabled} /> },
          { key: 'cluster', label: t('nodes.tabs.cluster'), children: <ClusterNodes /> },
        ]}
      />
    </>
  );
}
