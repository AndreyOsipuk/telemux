// Ячейка «Код» в таблицах экрана «Машины»: вид и код - одной строкой без переносов,
// плашки («выключена», нагрузка) - строкой ниже. Раньше плашка стояла рядом с кодом
// и в узкой колонке сжимала его до столбика из букв.

import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Tag, Typography } from 'antd';

import type { MachineKind } from '@/api/types';
import { KindTag } from '@/components/FleetTags';

export default function MachineCodeCell({
  code,
  kind,
  enabled,
  extra,
}: {
  code: string;
  kind: MachineKind;
  enabled: boolean;
  extra?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <div className="machine-code-cell" data-testid={`code-${code}`}>
      <span className="machine-code-line">
        <KindTag kind={kind} />
        <Typography.Text strong className="mono">
          {code}
        </Typography.Text>
      </span>
      {(!enabled || extra) && (
        <span className="machine-code-tags">
          {!enabled && <Tag>{t('nodes.disabled')}</Tag>}
          {extra}
        </span>
      )}
    </div>
  );
}
