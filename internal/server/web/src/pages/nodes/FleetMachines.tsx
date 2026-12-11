// Вкладка «Машины» (/api/v1/machines, постранично): код и вид, итоговый статус, нагрузка
// (CPU, память, диск), подключения и онлайн, релей или мост и статус пути (/api/v1/pairs),
// «видели» с версией агента, проверки и ресурсы - по одной плашке-итогу с подробностями
// во всплывающем окне. Переключатель «включена» на виду, «Команда установки» и удаление -
// в меню «⋯»; колонка действий прибита справа. Аптайм и версии продуктов - в карточке
// машины и «Версиях и обновлениях», чтобы таблица помещалась без прокрутки.
// Сортировка, поиск по коду, фильтр вида и «только с проблемами» - на клиенте по текущей
// странице; всё это и открытая карточка машины - в адресе (?q=&kind=&problems=1&sort=
// &machine=&mtab=), поэтому ссылкой можно поделиться, а палитра открывает /nodes?machine=.
// На телефоне вместо таблицы - список карточек (MachineCards).

import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Checkbox, Grid, Input, Pagination, Select, Space, Table, Tooltip, Typography } from 'antd';
import type { ColumnsType, ColumnType, TableProps } from 'antd/es/table';
import { PlusOutlined, SearchOutlined } from '@ant-design/icons';

import { useIsMaster, useMachineUsage, useMachines, useOverview, usePairs } from '@/api/queries';
import type { Machine, MachineKind } from '@/api/types';
import ErrorAlert from '@/components/ErrorAlert';
import { CheckSummary, ResourceSummary, observedDesired, resourceRows } from '@/components/FleetTags';
import { MachineRowActions } from '@/components/MachineActions';
import MachineDrawer from '@/components/MachineDrawer';
import type { MachineTab } from '@/components/MachineDrawer';
import { useRuntimeColumns } from '@/components/MachineCells';
import { RelayPathCell, relayPaths } from '@/components/RelayPath';
import { IdleCount, UsageTag } from '@/components/UsageTag';
import { usePaging } from '@/hooks/usePaging';
import { secondsSince, useNow, useRelativeTime } from '@/hooks/useRelativeTime';
import { oneOf, useUrlParams } from '@/hooks/useUrlParams';
import { formatDateTime } from '@/utils/format';
import { offUsage } from '@/utils/machineUsage';
import { fleetProblems } from '@/utils/problems';
import AddMachineModal from './AddMachineModal';
import MachineCards from './MachineCards';
import MachineCodeCell from './MachineCodeCell';
import { MACHINE_KINDS, filterMachines, formatSort, parseSort, sortMachines } from './machineList';
import type { SortKey } from './machineList';

// Размер страницы по умолчанию: флот целиком на одной странице, чтобы сортировка и
// фильтры на клиенте охватывали все машины.
export const FLEET_PAGE_SIZE = 50;

const MACHINE_TABS: readonly MachineTab[] = [
  'state',
  'metrics',
  'check',
  'resources',
  'connections',
  'logErrors',
  'history',
  'certs',
  'probes',
];

const RUNTIME_KEYS = ['status', 'cpu', 'mem', 'disk', 'connections', 'online'] as const;
// Ширины колонок подобраны так, чтобы таблица помещалась в 1440 (минус меню и отступы -
// около 1150 px) без прокрутки; длинный текст статуса переносится на вторую строку.
const RUNTIME_WIDTH: Record<(typeof RUNTIME_KEYS)[number], number> = {
  status: 160,
  cpu: 70,
  mem: 86,
  disk: 74,
  connections: 86,
  online: 90,
};
const TABLE_MIN_WIDTH = 1150;

// Телефон - только когда ширину действительно замерили (xs или sm - да, md - нет):
// пока брейкпоинты неизвестны, показываем таблицу.
function useIsPhone(): boolean {
  const s = Grid.useBreakpoint();
  return s.md === false && (s.xs === true || s.sm === true);
}

export default function FleetMachines({ showDisabled }: { showDisabled: boolean }) {
  const { t } = useTranslation();
  const now = useNow();
  const relative = useRelativeTime();
  const isMaster = useIsMaster();
  const phone = useIsPhone();
  const url = useUrlParams();
  const [adding, setAdding] = useState(false);
  const paging = usePaging(FLEET_PAGE_SIZE);
  // Выключенные отфильтровывает мастер (enabled=true), чтобы пагинация и total сходились.
  const machines = useMachines(paging.pageSize, paging.offset, showDisabled ? undefined : true);
  const overview = useOverview();
  const baseCols = useRuntimeColumns([...RUNTIME_KEYS]);
  const usage = useMachineUsage();
  // Пары флота: статусы пути для колонки «Релей / мост» и проблемы пар для фильтра.
  const pairsQ = usePairs(100, 0);
  const pairs = pairsQ.data?.data;
  const paths = useMemo(() => relayPaths(pairs ?? []), [pairs]);

  const q = url.get('q') ?? '';
  const kind = oneOf<MachineKind>(url.get('kind'), MACHINE_KINDS);
  const onlyProblems = url.get('problems') === '1';
  const sortParam = url.get('sort');
  const openedCode = url.get('machine');
  const mtab = oneOf<MachineTab>(url.get('mtab'), MACHINE_TABS, 'state');

  // Страница за пределами нового total после смены фильтра поджимается usePaging.
  const { syncTotal } = paging;
  const total = machines.data?.paging.total;
  useEffect(() => syncTotal(total), [syncTotal, total]);

  const page = machines.data?.data;
  const problemCodes = useMemo(
    () => (onlyProblems ? new Set(fleetProblems(page ?? [], undefined, pairs ?? []).map((p) => p.machine.code)) : undefined),
    [onlyProblems, page, pairs],
  );
  const rows = useMemo(
    () => sortMachines(filterMachines(page ?? [], { q, kind, problems: problemCodes }), parseSort(sortParam)),
    [page, q, kind, problemCodes, sortParam],
  );
  const filtered = Boolean(q.trim() || kind || onlyProblems);

  const columns = useMemo<ColumnsType<Machine>>(() => {
    const sort = parseSort(sortParam);
    const sortable = (key: SortKey): Pick<ColumnType<Machine>, 'key' | 'sorter' | 'sortOrder' | 'showSorterTooltip'> => ({
      key,
      // Сортирует не antd, а sortMachines - одинаково для таблицы и карточек телефона.
      sorter: true,
      sortOrder: sort?.key === key ? sort.order : null,
      showSorterTooltip: false,
    });
    return [
      {
        title: t('nodes.code'),
        dataIndex: 'code',
        width: 130,
        ...sortable('code'),
        render: (v: string, m) => (
          <MachineCodeCell code={v} kind={m.kind} enabled={m.enabled} extra={<UsageTag usage={usage.get(m.code)} />} />
        ),
      },
      // Колонки runtime - из общего MachineCells; сортировку и ширину навешиваем поверх.
      ...baseCols.map((c): ColumnType<Machine> => {
        const key = c.key as (typeof RUNTIME_KEYS)[number];
        const col: ColumnType<Machine> = { ...c, width: RUNTIME_WIDTH[key], ...sortable(key) };
        // «Подключений» не влезает в узкую колонку со стрелкой сортировки - коротко, полностью в подсказке.
        if (key === 'connections')
          col.title = (
            <Tooltip title={t('runtime.connections')}>
              <span>{t('nodes.connShort')}</span>
            </Tooltip>
          );
        // Подключения и онлайн у машин без клиентов - серым прочерком.
        if (key === 'connections' || key === 'online')
          col.render = (v: unknown, m: Machine, i: number) => (
            <IdleCount usage={usage.get(m.code)} count={key === 'connections' ? m.connections : m.users_online}>
              {c.render?.(v, m, i) as React.ReactNode}
            </IdleCount>
          );
        return col;
      }),
      {
        title: (
          <Tooltip title={t('fleet.pathColumnHint')}>
            <span>{t('fleet.pathColumn')}</span>
          </Tooltip>
        ),
        key: 'path',
        dataIndex: 'relay_code',
        width: 130,
        render: (_v: string | undefined, m) => <RelayPathCell m={m} path={paths.get(m.code)} />,
      },
      {
        // «Видели» и версия агента одной ячейкой; через какой мост пришёл отчёт - в подсказке.
        title: t('fleet.lastSeen'),
        dataIndex: 'seen_at',
        width: 130,
        ...sortable('seen'),
        render: (v: string | null, m) =>
          v ? (
            <Tooltip
              title={
                <>
                  <div>{formatDateTime(v)}</div>
                  {m.agent_version && <div>{t('fleet.agentVersion', { version: m.agent_version })}</div>}
                  {m.via && <div>{t('fleet.via', { code: m.via })}</div>}
                </>
              }
            >
              <div className="name-cell seen-cell" data-testid={`seen-${m.code}`}>
                <span className="nowrap">{relative(secondsSince(v, now))}</span>
                {m.agent_version && <span className="remark mono">{m.agent_version}</span>}
              </div>
            </Tooltip>
          ) : (
            <Typography.Text type="secondary">{t('fleet.noAgent')}</Typography.Text>
          ),
      },
      {
        // Проверки агента и ресурсы - по плашке-итогу в одной колонке. Желаемые ревизии -
        // из отчёта агента (desired_revision), чтобы отстающий ресурс был виден и здесь.
        title: (
          <Tooltip title={t('fleet.checksResourcesHint')}>
            <span>{t('fleet.checksResources')}</span>
          </Tooltip>
        ),
        key: 'checks',
        width: 104,
        render: (_v, m) => (
          <Space size={4} wrap>
            {m.checks.length > 0 && <CheckSummary checks={m.checks} />}
            <ResourceSummary rows={resourceRows(m.resources, m.observed, observedDesired(m.observed))} />
          </Space>
        ),
      },
      {
        title: t('common.actions'),
        key: 'actions',
        width: 92,
        fixed: 'right',
        render: (_v, m) => <MachineRowActions m={m} hasAgent={m.seen_at !== null} />,
      },
    ];
  }, [t, now, relative, baseCols, usage, paths, sortParam]);

  const onTableChange: TableProps<Machine>['onChange'] = (_p, _f, sorter, extra) => {
    if (extra.action !== 'sort') return;
    const s = Array.isArray(sorter) ? sorter[0] : sorter;
    url.set({ sort: formatSort({ key: s?.columnKey, order: s?.order ?? null }) });
  };

  const open = (m: Machine) => url.set({ machine: m.code, mtab: null });
  const close = () => url.set({ machine: null, mtab: null });
  // Машина из адреса: свежие данные со страницы, иначе - из обзора (машина на другой
  // странице или выключена и скрыта).
  const opened = openedCode
    ? (page?.find((m) => m.code === openedCode) ?? overview.data?.data.find((m) => m.code === openedCode) ?? null)
    : null;

  const emptyText = filtered && page?.length ? t('nodes.filteredEmpty') : t('nodes.fleetEmpty');

  return (
    <div data-testid="fleet-machines">
      <div className="fleet-toolbar">
        <Space wrap size={8}>
          <Input
            allowClear
            size="middle"
            prefix={<SearchOutlined />}
            placeholder={t('nodes.searchCode')}
            aria-label={t('nodes.searchCode')}
            value={q}
            onChange={(e) => url.set({ q: e.target.value })}
            style={{ width: 200 }}
          />
          <Select<MachineKind>
            allowClear
            placeholder={t('nodes.kindAll')}
            aria-label={t('nodes.kindFilter')}
            value={kind}
            onChange={(v) => url.set({ kind: v })}
            options={MACHINE_KINDS.map((k) => ({ value: k, label: t(`kinds.${k}`) }))}
            style={{ width: 140 }}
            data-testid="kind-filter"
          />
          <Checkbox checked={onlyProblems} onChange={(e) => url.set({ problems: e.target.checked ? 1 : null })} data-testid="only-problems">
            {t('nodes.onlyProblems')}
          </Checkbox>
          {filtered && page && (
            <Typography.Text type="secondary" data-testid="filtered-count">
              {t('nodes.filteredOnPage', { shown: rows.length, total: page.length })}
            </Typography.Text>
          )}
        </Space>
        <Tooltip title={isMaster ? t('nodes.fleetHint') : t('role.writeOnMaster')}>
          <Button type="primary" icon={<PlusOutlined />} disabled={!isMaster} onClick={() => setAdding(true)}>
            {t('addMachine.open')}
          </Button>
        </Tooltip>
      </div>
      <AddMachineModal open={adding} onClose={() => setAdding(false)} />
      {machines.isError && <ErrorAlert error={machines.error} onRetry={() => machines.refetch()} />}
      {phone ? (
        <>
          {machines.isSuccess && <MachineCards machines={rows} onOpen={open} emptyText={emptyText} />}
          {(total ?? 0) > paging.pageSize && (
            <Pagination className="machine-cards-pager" {...paging.pagination(total, { size: 'small' })} />
          )}
        </>
      ) : (
        <Table<Machine>
          rowKey="code"
          size="small"
          columns={columns}
          dataSource={rows}
          loading={machines.isPending || (machines.isFetching && machines.isPlaceholderData)}
          scroll={{ x: TABLE_MIN_WIDTH }}
          locale={{ emptyText: machines.isSuccess ? emptyText : <span /> }}
          pagination={paging.pagination(total)}
          onChange={onTableChange}
          rowClassName={(m) => (offUsage(usage.get(m.code)) ? 'row-off' : '')}
          onRow={(m) => ({ onClick: () => open(m), style: { cursor: 'pointer' } })}
        />
      )}
      {/* key - чтобы вкладка из адреса (?mtab=) применялась к каждой открытой машине. */}
      <MachineDrawer key={opened?.code ?? ''} machine={opened} initialTab={mtab} onClose={close} />
    </div>
  );
}
