// Машины на телефоне: вместо широкой таблицы - список карточек. В карточке - вид и код,
// итоговый статус, CPU и память, подключения; клик открывает карточку машины.

import { useTranslation } from 'react-i18next';
import { Card, Empty, Space, Typography } from 'antd';

import type { Machine } from '@/api/types';
import { KindTag } from '@/components/FleetTags';
import { HealthStatusCell, PctText } from '@/components/MachineCells';

export default function MachineCards({
  machines,
  onOpen,
  emptyText,
}: {
  machines: Machine[];
  onOpen: (m: Machine) => void;
  emptyText: string;
}) {
  const { t } = useTranslation();
  if (machines.length === 0) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={emptyText} />;
  return (
    <div className="machine-cards" data-testid="machine-cards">
      {machines.map((m) => (
        <Card
          key={m.code}
          size="small"
          hoverable
          onClick={() => onOpen(m)}
          data-testid={`machine-card-${m.code}`}
          className={m.enabled ? undefined : 'machine-card-off'}
        >
          <div className="machine-card-head">
            <Space size={6}>
              <KindTag kind={m.kind} />
              <Typography.Text strong className="mono">
                {m.code}
              </Typography.Text>
            </Space>
            <HealthStatusCell m={m} compact />
          </div>
          <div className="machine-card-stats">
            <span>
              {t('runtime.cpu')} <PctText value={m.host?.cpu_pct} />
            </span>
            <span>
              {t('runtime.mem')} <PctText value={m.host?.mem_pct} />
            </span>
            <span>
              {t('runtime.connections')}{' '}
              <span className="mono">{m.runtime_seen_at ? m.connections : '-'}</span>
            </span>
          </div>
        </Card>
      ))}
    </div>
  );
}
