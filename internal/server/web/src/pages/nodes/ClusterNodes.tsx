// Узлы управления кластером (/api/nodes) - мастер и реплики самого telemux: роль,
// адрес (скрыт по умолчанию, как в 3x-ui), статус по последнему heartbeat. Порог
// «не в сети» (90 с) объяснён подсказкой у заголовка и у статуса: иначе «не в сети»
// рядом с «видели 2 минуты назад» выглядит противоречием.

import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Card, Table, Tag, Tooltip, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { EyeInvisibleOutlined, EyeOutlined } from '@ant-design/icons';

import { useNodes } from '@/api/queries';
import type { ClusterNode, MachineStatus } from '@/api/types';
import ErrorAlert from '@/components/ErrorAlert';
import StatusCell from '@/components/StatusDot';
import { secondsSince, useNow, useRelativeTime } from '@/hooks/useRelativeTime';
import { formatDateTime } from '@/utils/format';

// Heartbeat агента - раз в несколько секунд; дольше этого молчания - машина не на связи.
export const NODE_STALE_SECONDS = 90;

export function nodeStatus(n: ClusterNode, now: number): MachineStatus {
  const age = secondsSince(n.last_seen_at, now);
  if (age === null) return 'unknown';
  return age <= NODE_STALE_SECONDS ? 'online' : 'offline';
}

export default function ClusterNodes() {
  const { t } = useTranslation();
  const nodes = useNodes();
  const now = useNow();
  const relative = useRelativeTime();
  const [showAddress, setShowAddress] = useState(false);
  const staleHint = t('nodes.staleHint', { seconds: NODE_STALE_SECONDS });

  const columns = useMemo<ColumnsType<ClusterNode>>(
    () => [
      {
        title: t('nodes.code'),
        dataIndex: 'code',
        render: (v: string, n) => (
          <div className="name-cell">
            <span className="name">{v}</span>
            {n.name && n.name !== v && <span className="remark">{n.name}</span>}
          </div>
        ),
      },
      {
        title: t('nodes.role'),
        dataIndex: 'role',
        render: (v: string) => <Tag color={v === 'master' ? 'blue' : 'default'}>{v}</Tag>,
      },
      {
        title: (
          <span className="address-header">
            {t('nodes.address')}
            <Tooltip title={t('nodes.toggleAddress')}>
              <Button
                type="text"
                size="small"
                aria-label={t('nodes.toggleAddress')}
                icon={showAddress ? <EyeOutlined /> : <EyeInvisibleOutlined />}
                onClick={() => setShowAddress((v) => !v)}
              />
            </Tooltip>
          </span>
        ),
        dataIndex: 'address',
        ellipsis: true,
        render: (v: string) => <span className={`mono ${showAddress ? 'address-visible' : 'address-hidden'}`}>{v || '-'}</span>,
      },
      {
        title: (
          <Tooltip title={staleHint}>
            <span data-testid="cluster-status-header">{t('nodes.status')}</span>
          </Tooltip>
        ),
        key: 'status',
        render: (_v, n) => {
          if (!n.enabled) return <Tag>{t('nodes.disabled')}</Tag>;
          const s = nodeStatus(n, now);
          // «не в сети» сам по себе вызывает вопрос - подсказка с порогом прямо у статуса.
          return s === 'offline' ? (
            <Tooltip title={staleHint}>
              <span data-testid={`node-offline-${n.code}`} style={{ cursor: 'help' }}>
                <StatusCell status={s} />
              </span>
            </Tooltip>
          ) : (
            <StatusCell status={s} />
          );
        },
      },
      {
        title: t('nodes.lastSeen'),
        dataIndex: 'last_seen_at',
        render: (v: string | null) => (
          <Tooltip title={v ? formatDateTime(v) : undefined}>{relative(secondsSince(v, now))}</Tooltip>
        ),
      },
    ],
    [t, showAddress, now, relative, staleHint],
  );

  return (
    <Card
      size="small"
      title={t('nodes.clusterTitle')}
      extra={<Typography.Text type="secondary">{t('nodes.clusterHint')}</Typography.Text>}
      data-testid="cluster-nodes"
    >
      {nodes.isError && <ErrorAlert error={nodes.error} onRetry={() => nodes.refetch()} />}
      <Table<ClusterNode>
        rowKey="code"
        size="small"
        columns={columns}
        dataSource={nodes.data?.nodes ?? []}
        loading={nodes.isPending}
        pagination={false}
        scroll={{ x: 640 }}
        locale={{ emptyText: nodes.isSuccess ? t('nodes.clusterEmpty') : <span /> }}
      />
    </Card>
  );
}
