// Пользователи: серверная пагинация {data, paging}, поиск по логину, фильтр по статусу
// и серверная сортировка (логин, срок, создан). Поиск, статус, сортировка и страница -
// в адресе (?q=&status=&sort=&page=): ссылкой можно поделиться, палитра открывает ?q=<логин>.
// Создание - окном по кнопке «Добавить пользователя»; выключение - с подтверждением;
// клик по строке или «Изменить» - карточка пользователя (срок, подключения).
// Запись - только на мастере (кнопки выключены на реплике, 409 - понятным текстом).
// У каждого пользователя - онлайн ли он и сколько у него подключений сейчас по всем машинам:
// один запрос /api/v1/connections/by-user на всю страницу, обновление раз в 15 секунд.

import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { App, Badge, Button, Card, Input, Popconfirm, Segmented, Space, Table, Tag, Tooltip, Typography } from 'antd';
import type { ColumnsType, SortOrder } from 'antd/es/table/interface';
import { DeleteOutlined, EditOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';

import { api } from '@/api/client';
import { describeError } from '@/api/errors';
import { qk, useConnectionsByUser, useIsMaster, useUsers } from '@/api/queries';
import type { User, UserConnections, UserSort, UserSortField, UserStatusFilter } from '@/api/types';
import ErrorAlert from '@/components/ErrorAlert';
import { useDebounced } from '@/hooks/useDebounced';
import { oneOf, useUrlParams } from '@/hooks/useUrlParams';
import { formatDate } from '@/utils/format';
import CreateUserModal from './CreateUserModal';
import UserDrawer, { UserStatusTag } from './UserDrawer';
import UserEnabledSwitch from './UserEnabledSwitch';

// Расчёт продления живёт в карточке пользователя; реэкспорт - для тестов и старых импортов.
export { renewedExpiration } from './UserDrawer';

const STATUSES = ['active', 'expired', 'disabled'] as const satisfies readonly UserStatusFilter[];
const SORT_FIELDS = ['username', 'expiration_at', 'created_at'] as const satisfies readonly UserSortField[];
const SORTS = SORT_FIELDS.flatMap((f) => [f, `-${f}` as const]) as readonly UserSort[];
const SEARCH_DELAY_MS = 300;

// Порядок колонки из ?sort=: своё поле - ascend/descend, чужое - без стрелки.
function sortOrderOf(sort: UserSort | undefined, field: UserSortField): SortOrder {
  if (sort === field) return 'ascend';
  if (sort === `-${field}`) return 'descend';
  return null;
}

export default function UsersPage() {
  const { t } = useTranslation();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const isMaster = useIsMaster();
  const url = useUrlParams();
  const [pageSize, setPageSize] = useState(20);
  const [creating, setCreating] = useState(false);

  const urlQ = url.get('q') ?? '';
  const status = oneOf(url.get('status'), STATUSES);
  const sort = oneOf(url.get('sort'), SORTS);
  const page = Math.max(1, Math.floor(Number(url.get('page'))) || 1);
  const setPage = (p: number) => url.set({ page: p > 1 ? p : null });

  // Поле поиска - своё состояние, в адрес попадает с задержкой. Адрес сменился извне
  // (палитра, «Назад») - поле подхватывает новое значение.
  const [search, setSearch] = useState(urlQ);
  const debouncedSearch = useDebounced(search, SEARCH_DELAY_MS);
  const pushedQ = useRef(urlQ);
  const pushQ = (v: string) => {
    const q = v.trim();
    pushedQ.current = q;
    if (q !== urlQ) url.set({ q: q || null, page: null });
  };
  useEffect(() => {
    pushQ(debouncedSearch); // только по новому значению поиска
  }, [debouncedSearch]);
  useEffect(() => {
    if (urlQ !== pushedQ.current) {
      pushedQ.current = urlQ;
      setSearch(urlQ);
    }
  }, [urlQ]);

  const filter = useMemo(() => ({ q: urlQ, status, sort }), [urlQ, status, sort]);
  const users = useUsers(pageSize, (page - 1) * pageSize, filter);
  const usernames = useMemo(() => (users.data?.data ?? []).map((u) => u.username), [users.data]);
  const conns = useConnectionsByUser(usernames);
  const connsByUser = useMemo(() => {
    const out = new Map<string, UserConnections>();
    for (const c of conns.data?.data ?? []) out.set(c.key, c);
    return out;
  }, [conns.data]);

  // Удалили последнего на последней странице (или адрес ведёт за конец списка) -
  // переходим на последнюю, иначе запрос с offset за пределами total покажет пустую таблицу.
  const total = users.data?.paging.total;
  useEffect(() => {
    if (total === undefined) return;
    const last = Math.max(1, Math.ceil(total / pageSize));
    if (page > last) setPage(last);
  }, [total, page, pageSize]);

  const remove = useMutation({
    mutationFn: api.deleteUser,
    onSuccess: () => {
      message.success(t('users.deleted'));
      void qc.invalidateQueries({ queryKey: qk.usersAll });
    },
    onError: (e: unknown) => message.error(describeError(e, t)),
  });
  const [opened, setOpened] = useState<string | null>(null);

  const writeHint = isMaster ? undefined : t('role.writeOnMaster');

  const columns: ColumnsType<User> = [
    {
      title: t('users.username'),
      key: 'username',
      dataIndex: 'username',
      sorter: true,
      sortOrder: sortOrderOf(sort, 'username'),
      render: (v: string) => <Typography.Text strong>{v}</Typography.Text>,
    },
    { title: t('users.statusTitle'), key: 'status', width: 120, render: (_v, u) => <UserStatusTag u={u} /> },
    {
      title: t('users.online'),
      key: 'online',
      align: 'center',
      width: 110,
      render: (_v, u) => {
        const c = connsByUser.get(u.username);
        if (!c) return <Typography.Text type="secondary">-</Typography.Text>;
        return c.online ? (
          <Badge status="success" text={t('status.online')} />
        ) : (
          <Typography.Text type="secondary">{t('users.offline')}</Typography.Text>
        );
      },
    },
    {
      title: (
        <Tooltip title={t('users.activeHint')}>
          <span>{t('users.active')}</span>
        </Tooltip>
      ),
      key: 'active',
      align: 'center',
      width: 150,
      render: (_v, u) => {
        const c = connsByUser.get(u.username);
        if (!c) return <Typography.Text type="secondary">-</Typography.Text>;
        return (
          <Tooltip title={c.connections > 0 ? t('users.onMachines', { n: c.machines }) : undefined}>
            <span className="mono" data-testid={`active-${u.username}`}>
              {c.connections}
            </span>
          </Tooltip>
        );
      },
    },
    {
      title: (
        <Tooltip title={t('users.maxConnsHint')}>
          <span>{t('users.maxConns')}</span>
        </Tooltip>
      ),
      key: 'max_tcp_conns',
      dataIndex: 'max_tcp_conns',
      align: 'center',
      width: 150,
      render: (v: number | null) =>
        v ?? <Typography.Text type="secondary">{t('users.maxDefault')}</Typography.Text>,
    },
    {
      title: t('users.expiration'),
      key: 'expiration_at',
      dataIndex: 'expiration_at',
      sorter: true,
      sortOrder: sortOrderOf(sort, 'expiration_at'),
      render: (v: string | null) => {
        if (!v) return <Tag>{t('users.noExpiration')}</Tag>;
        const expired = dayjs(v).isBefore(dayjs());
        return <Tag color={expired ? 'error' : 'default'}>{formatDate(v)}</Tag>;
      },
    },
    {
      title: t('users.createdAt'),
      key: 'created_at',
      dataIndex: 'created_at',
      sorter: true,
      sortOrder: sortOrderOf(sort, 'created_at'),
      render: (v: string) => formatDate(v),
    },
    {
      title: t('users.enabled'),
      key: 'enabled',
      align: 'center',
      render: (_v, u) => <UserEnabledSwitch u={u} />,
    },
    {
      title: t('common.actions'),
      key: 'actions',
      align: 'right',
      render: (_v, u) => (
        <Space onClick={(e) => e.stopPropagation()}>
          <Tooltip title={t('users.edit')}>
            <Button size="small" icon={<EditOutlined />} aria-label={t('users.edit')} onClick={() => setOpened(u.username)} />
          </Tooltip>
          <Popconfirm
            title={t('users.deleteConfirm', { name: u.username })}
            okText={t('common.delete')}
            cancelText={t('common.cancel')}
            okButtonProps={{ danger: true }}
            onConfirm={() => remove.mutate(u.username)}
            disabled={!isMaster}
          >
            <Tooltip title={writeHint ?? t('common.delete')}>
              <Button size="small" danger icon={<DeleteOutlined />} disabled={!isMaster} aria-label={t('common.delete')} />
            </Tooltip>
          </Popconfirm>
        </Space>
      ),
    },
  ];

  return (
    <>
      <div className="page-header">
        <h1>{t('menu.users')}</h1>
        <Space wrap>
          <Button icon={<ReloadOutlined />} onClick={() => users.refetch()} loading={users.isFetching}>
            {t('common.refresh')}
          </Button>
          <Tooltip title={writeHint}>
            <Button type="primary" icon={<PlusOutlined />} disabled={!isMaster} onClick={() => setCreating(true)}>
              {t('users.add')}
            </Button>
          </Tooltip>
        </Space>
      </div>
      {users.isError && <ErrorAlert error={users.error} onRetry={() => users.refetch()} />}
      {conns.isError && <ErrorAlert title={t('users.connsFailed')} error={conns.error} onRetry={() => conns.refetch()} />}
      <Card>
        <Space wrap style={{ marginBottom: 16 }}>
          <Input.Search
            allowClear
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onSearch={(v) => pushQ(v)}
            placeholder={t('users.searchPlaceholder')}
            aria-label={t('users.searchPlaceholder')}
            style={{ width: 280 }}
          />
          <Segmented<UserStatusFilter | 'all'>
            value={status ?? 'all'}
            onChange={(v) => url.set({ status: v === 'all' ? null : v, page: null })}
            options={[
              { value: 'all', label: t('users.filter.all') },
              ...STATUSES.map((s) => ({ value: s, label: t(`users.filter.${s}`) })),
            ]}
          />
        </Space>
        <Table<User>
          rowKey="username"
          size="middle"
          columns={columns}
          dataSource={users.data?.data ?? []}
          loading={users.isPending}
          scroll={{ x: 1200 }}
          onRow={(u) => ({ onClick: () => setOpened(u.username), style: { cursor: 'pointer' } })}
          onChange={(_p, _f, sorter, extra) => {
            if (extra.action !== 'sort' || Array.isArray(sorter)) return;
            const field = oneOf(String(sorter.columnKey ?? ''), SORT_FIELDS);
            const next = field && sorter.order ? (sorter.order === 'descend' ? `-${field}` : field) : null;
            url.set({ sort: next, page: null });
          }}
          pagination={{
            current: page,
            pageSize,
            total: users.data?.paging.total ?? 0,
            showSizeChanger: true,
            pageSizeOptions: [20, 50, 100],
            showTotal: (total) => t('common.total', { count: total }),
            onChange: (p, size) => {
              setPage(size !== pageSize ? 1 : p);
              setPageSize(size);
            },
          }}
        />
      </Card>
      <CreateUserModal open={creating} onClose={() => setCreating(false)} />
      <UserDrawer
        user={(opened && users.data?.data.find((u) => u.username === opened)) || null}
        conns={opened ? connsByUser.get(opened) : undefined}
        onClose={() => setOpened(null)}
      />
    </>
  );
}
