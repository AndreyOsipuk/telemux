// Ошибки журнала telemt за последние 24 часа (/api/v1/log-errors): сумма счётчиков
// по пользователю и виду ошибки, сначала самые частые. Постранично; machine задан -
// только эта машина. Строки «без пользователя» (сканеры, битые рукопожатия) забивали
// таблицу, поэтому на странице они свёрнуты в одну строку на машину и идут после строк
// пользователей. Сворачиваем в пределах полученной страницы: total и пагинация - как
// у бэкенда, просто на странице строк может быть меньше limit.

import { useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Space, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';

import { useLogErrors } from '@/api/queries';
import type { LogErrorKind, LogErrorSum } from '@/api/types';
import ErrorAlert from '@/components/ErrorAlert';
import { usePaging } from '@/hooks/usePaging';

const KIND_COLOR: Record<LogErrorKind, string> = {
  limit: 'orange',
  handshake: 'default',
  auth: 'red',
  timeout: 'gold',
  other: 'default',
};

// Строка таблицы: у свёрнутой «без пользователя» kinds - виды по убыванию счётчика.
export type LogErrorRow = LogErrorSum & { kinds?: LogErrorKind[] };

const rowKey = (e: LogErrorRow) => (e.kinds ? `${e.machine}/-` : `${e.machine}/${e.key}/${e.kind}`);

// groupNoUser - строки пользователей как есть и в прежнем порядке, затем по одной строке
// «без пользователя» на машину: сумма счётчиков, виды по убыванию, kind - самый частый.
// Свёрнутые - по убыванию суммы.
export function groupNoUser(rows: LogErrorSum[]): LogErrorRow[] {
  const users: LogErrorRow[] = [];
  const anon = new Map<string, { count: number; kinds: Map<LogErrorKind, number> }>();
  for (const r of rows) {
    if (r.key) {
      users.push(r);
      continue;
    }
    const g = anon.get(r.machine) ?? { count: 0, kinds: new Map<LogErrorKind, number>() };
    g.count += r.count;
    g.kinds.set(r.kind, (g.kinds.get(r.kind) ?? 0) + r.count);
    anon.set(r.machine, g);
  }
  const grouped: LogErrorRow[] = [...anon].map(([machine, g]) => {
    const kinds = [...g.kinds].sort((a, b) => b[1] - a[1]).map(([k]) => k);
    return { machine, key: '', kind: kinds[0], count: g.count, kinds };
  });
  grouped.sort((a, b) => b.count - a.count || a.machine.localeCompare(b.machine));
  return [...users, ...grouped];
}

function KindTag({ kind }: { kind: LogErrorKind }) {
  const { t } = useTranslation();
  return <Tag color={KIND_COLOR[kind] ?? 'default'}>{t(`logKind.${kind}`, { defaultValue: kind })}</Tag>;
}

// showWindow=false - без строки «за 24 часа, сначала частые»: на «Обзоре» это уже
// сказано заголовком карточки.
export default function LogErrorsTable({ machine, showWindow = true }: { machine?: string; showWindow?: boolean }) {
  const { t } = useTranslation();
  const paging = usePaging(20);
  const log = useLogErrors(machine, paging.pageSize, paging.offset);
  const { syncTotal } = paging;
  const total = log.data?.paging.total;
  useEffect(() => syncTotal(total), [syncTotal, total]);

  const rows = useMemo(() => groupNoUser(log.data?.data ?? []), [log.data]);

  const columns = useMemo<ColumnsType<LogErrorRow>>(() => {
    const cols: ColumnsType<LogErrorRow> = [];
    if (!machine) {
      cols.push({ title: t('logErrors.machine'), dataIndex: 'machine', width: 120, render: (v: string) => <span className="mono">{v}</span> });
    }
    cols.push(
      {
        title: t('logErrors.user'),
        dataIndex: 'key',
        render: (v: string) =>
          v ? <span className="mono">{v}</span> : <Typography.Text type="secondary">{t('logErrors.noUser')}</Typography.Text>,
      },
      {
        title: t('logErrors.kind'),
        dataIndex: 'kind',
        width: 190,
        render: (v: LogErrorKind, e) =>
          e.kinds ? (
            <Space size={[0, 4]} wrap>
              {e.kinds.map((k) => (
                <KindTag key={k} kind={k} />
              ))}
            </Space>
          ) : (
            <KindTag kind={v} />
          ),
      },
      { title: t('logErrors.count'), dataIndex: 'count', width: 110, align: 'right', render: (v: number) => <span className="mono">{v}</span> },
    );
    return cols;
  }, [t, machine]);

  return (
    <>
      {showWindow && (
        <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
          {t('logErrors.window')}
        </Typography.Paragraph>
      )}
      {log.isError && <ErrorAlert error={log.error} onRetry={() => log.refetch()} />}
      <Table<LogErrorRow>
        rowKey={rowKey}
        size="small"
        columns={columns}
        dataSource={rows}
        loading={log.isPending || (log.isFetching && log.isPlaceholderData)}
        scroll={{ x: 520 }}
        locale={{ emptyText: log.isSuccess ? t('logErrors.empty') : <span /> }}
        pagination={paging.pagination(total, { size: 'small' })}
      />
    </>
  );
}
