// Подключения пользователей по последним снимкам машин (/api/v1/connections):
// фильтры (машина, продукт, минимум подключений, поиск по пользователю - префикс),
// серверная пагинация, активные IP раскрываются списком, автообновление раз в 15 с.
// Используется на экране «Подключения» (urlState - фильтры в адресе страницы) и во
// вкладках карточек машины и пользователя (фильтры - в состоянии компонента). Колонка
// «Трафик» (его считает только mtg-multi) скрыта, если на странице его нет ни у кого.

import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Input, InputNumber, Select, Space, Table, Tag, Tooltip, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { SearchOutlined } from '@ant-design/icons';

import { useConnections } from '@/api/queries';
import type { ConnFilter, Connection, Product } from '@/api/types';
import ErrorAlert from '@/components/ErrorAlert';
import { useDebounced } from '@/hooks/useDebounced';
import { usePaging } from '@/hooks/usePaging';
import { oneOf, useUrlParams } from '@/hooks/useUrlParams';
import { secondsSince, useNow, useRelativeTime } from '@/hooks/useRelativeTime';
import { productName, formatBytes, formatDateTime } from '@/utils/format';

export const PRODUCTS: Product[] = ['telemt', 'mtg'];
const PRODUCT_COLOR: Record<Product, string> = { telemt: 'blue', mtg: 'purple' };

export function ProductTag({ product }: { product: Product }) {
  return (
    <Tag color={PRODUCT_COLOR[product]} style={{ margin: 0 }}>
      {productName(product)}
    </Tag>
  );
}

export const connKey = (c: Connection) => `${c.machine}/${c.product}/${c.key}`;

interface ConnectionsTableProps {
  // Машина задана (карточка машины): фильтра и колонки «Машина» нет.
  fixedMachine?: string;
  // Пользователь задан (карточка пользователя): поиска и колонки «Пользователь» нет.
  fixedUser?: string;
  // Машины для фильтра; пусто - фильтр по машине не показывается.
  machineOptions?: string[];
  // Минимум подключений по умолчанию: 1 - только пользователи онлайн.
  defaultMinConnections?: number;
  // Фильтры (machine, product, min, user) - в адресе страницы, а не в состоянии.
  urlState?: boolean;
}

// Есть ли на странице значения трафика: его отдаёт только mtg-multi.
export const hasTraffic = (rows: Connection[]) => rows.some((c) => c.product === 'mtg' && (c.bytes_in !== undefined || c.bytes_out !== undefined));

// Фильтр в адресе или в состоянии компонента - одинаковый интерфейс [значение, задать].
function useFilterValue(urlState: boolean, name: string, initial: string | undefined): [string | undefined, (v: string | undefined) => void] {
  const url = useUrlParams();
  const [local, setLocal] = useState<string | undefined>(initial);
  if (!urlState) return [local, setLocal];
  const v = url.get(name);
  return [v ?? initial, (next) => url.set({ [name]: next === initial ? undefined : (next ?? '') })];
}

export default function ConnectionsTable({
  fixedMachine,
  fixedUser,
  machineOptions = [],
  defaultMinConnections = 1,
  urlState = false,
}: ConnectionsTableProps) {
  const { t } = useTranslation();
  const now = useNow();
  const relative = useRelativeTime();
  const [machine, setMachine] = useFilterValue(urlState, 'machine', undefined);
  const [productRaw, setProduct] = useFilterValue(urlState, 'product', undefined);
  const product = oneOf(productRaw, PRODUCTS);
  // Минимум: пустое поле - «any» (в адресе пустое значение означало бы «по умолчанию»).
  const [minRaw, setMinRaw] = useFilterValue(urlState, 'min', String(defaultMinConnections));
  const minConns = minRaw === undefined || minRaw === 'any' || Number.isNaN(Number(minRaw)) ? null : Number(minRaw);
  const setMinConns = (v: number | null) => setMinRaw(v === null ? 'any' : String(v));
  const [searchRaw, setSearch] = useFilterValue(urlState, 'user', undefined);
  const search = searchRaw ?? '';
  const user = useDebounced(search.trim(), 300);

  const filter = useMemo<ConnFilter>(
    () => ({
      machine: fixedMachine ?? machine,
      product,
      minConnections: minConns ?? undefined,
      user: fixedUser ?? (user || undefined),
    }),
    [fixedMachine, fixedUser, machine, product, minConns, user],
  );

  const paging = usePaging(20);
  const { reset, syncTotal } = paging;
  // Новый фильтр - с первой страницы.
  // reset не стабилен между рендерами, в зависимостях только фильтр.
  useEffect(() => reset(), [filter.machine, filter.product, filter.minConnections, filter.user]);
  const conns = useConnections(filter, paging.pageSize, paging.offset);
  const total = conns.data?.paging.total;
  useEffect(() => syncTotal(total), [syncTotal, total]);

  const rows = useMemo(() => conns.data?.data ?? [], [conns.data]);
  const showTraffic = hasTraffic(rows);

  const columns = useMemo<ColumnsType<Connection>>(() => {
    const cols: ColumnsType<Connection> = [];
    if (!fixedUser) cols.push(
      {
        title: t('connections.user'),
        dataIndex: 'key',
        width: 180,
        render: (v: string) => (
          <Typography.Text strong className="mono">
            {v}
          </Typography.Text>
        ),
      },
    );
    if (!fixedMachine) {
      cols.push({ title: t('connections.machine'), dataIndex: 'machine', width: 120, render: (v: string) => <span className="mono">{v}</span> });
    }
    cols.push(
      { title: t('connections.product'), dataIndex: 'product', width: 90, render: (v: Product) => <ProductTag product={v} /> },
      { title: t('connections.connections'), dataIndex: 'connections', width: 110, align: 'right', render: (v: number) => <span className="mono">{v}</span> },
      {
        title: t('connections.ips'),
        width: 110,
        align: 'right',
        render: (_v, c) =>
          c.active_ips.length > 0 ? (
            <span className="mono">{c.active_ips.length}</span>
          ) : (
            <Typography.Text type="secondary">{t('connections.noIps')}</Typography.Text>
          ),
      },
    );
    if (showTraffic) {
      cols.push({
        title: t('connections.traffic'),
        key: 'traffic',
        width: 170,
        render: (_v, c) =>
          c.product === 'mtg' ? (
            <span className="mono">
              {formatBytes(c.bytes_in)} / {formatBytes(c.bytes_out)}
            </span>
          ) : (
            <Tooltip title={t('connections.trafficMtgOnly')}>
              <Typography.Text type="secondary">-</Typography.Text>
            </Tooltip>
          ),
      });
    }
    cols.push(
      {
        title: t('connections.lastSeen'),
        width: 170,
        render: (_v, c) => {
          const at = c.last_seen ?? c.seen_at;
          return (
            <Space size={6}>
              <Tooltip title={formatDateTime(at)}>{relative(secondsSince(at, now))}</Tooltip>
              {c.stale && <Tag color="warning">{t('connections.stale')}</Tag>}
            </Space>
          );
        },
      },
    );
    return cols;
  }, [t, fixedMachine, fixedUser, relative, now, showTraffic]);

  return (
    <>
      <Space wrap style={{ marginBottom: 12 }}>
        {!fixedUser && (
          <Input
            allowClear
            prefix={<SearchOutlined />}
            placeholder={t('connections.search')}
            aria-label={t('connections.search')}
            value={search}
            onChange={(e) => setSearch(e.target.value || undefined)}
            style={{ width: 220 }}
          />
        )}
        {!fixedMachine && machineOptions.length > 0 && (
          <Select<string>
            allowClear
            aria-label={t('connections.machine')}
            placeholder={t('connections.allMachines')}
            value={machine}
            onChange={(v) => setMachine(v)}
            options={machineOptions.map((m) => ({ value: m, label: m }))}
            style={{ width: 160 }}
          />
        )}
        <Select<Product>
          allowClear
          aria-label={t('connections.product')}
          placeholder={t('connections.allProducts')}
          value={product}
          onChange={(v) => setProduct(v)}
          options={PRODUCTS.map((p) => ({ value: p, label: productName(p) }))}
          style={{ width: 140 }}
        />
        <Space size={6}>
          <Typography.Text type="secondary">{t('connections.minConnections')}</Typography.Text>
          <InputNumber
            min={0}
            precision={0}
            aria-label={t('connections.minConnections')}
            value={minConns}
            onChange={(v) => setMinConns(typeof v === 'number' ? v : null)}
            style={{ width: 80 }}
          />
        </Space>
      </Space>
      {conns.isError && <ErrorAlert error={conns.error} onRetry={() => conns.refetch()} />}
      <Table<Connection>
        rowKey={connKey}
        size="small"
        columns={columns}
        dataSource={rows}
        loading={conns.isPending || (conns.isFetching && conns.isPlaceholderData)}
        scroll={{ x: fixedMachine ? 840 : 960 }}
        locale={{ emptyText: conns.isSuccess ? t('connections.empty') : <span /> }}
        pagination={paging.pagination(total, { size: 'small' })}
        expandable={{
          rowExpandable: (c) => c.active_ips.length > 0,
          expandedRowRender: (c) => (
            <Space size={[6, 6]} wrap data-testid={`ips-${connKey(c)}`}>
              {c.active_ips.map((ip) => (
                <Tag key={ip} className="mono" style={{ margin: 0 }}>
                  {ip}
                </Tag>
              ))}
            </Space>
          ),
        }}
      />
    </>
  );
}
