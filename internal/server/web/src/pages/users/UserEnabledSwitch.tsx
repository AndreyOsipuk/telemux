// Переключатель «Включён» пользователя (таблица и карточка): включение - сразу,
// выключение - через подтверждение (как у машин), запись - только на мастере.

import { useTranslation } from 'react-i18next';
import { App, Popconfirm, Switch, Tooltip } from 'antd';
import { useMutation, useQueryClient } from '@tanstack/react-query';

import { api } from '@/api/client';
import { describeError } from '@/api/errors';
import { qk, useIsMaster } from '@/api/queries';
import type { User } from '@/api/types';

export default function UserEnabledSwitch({ u }: { u: Pick<User, 'username' | 'enabled'> }) {
  const { t } = useTranslation();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const isMaster = useIsMaster();
  const toggle = useMutation({
    mutationFn: (on: boolean) => api.setUserEnabled(u.username, on),
    onSuccess: () => {
      message.success(t('common.saved'));
      void qc.invalidateQueries({ queryKey: qk.usersAll });
    },
    onError: (e: unknown) => message.error(describeError(e, t)),
  });

  const sw = (
    <Switch
      size="small"
      checked={u.enabled}
      disabled={!isMaster}
      loading={toggle.isPending}
      aria-label={t('users.enabled')}
      // Выключение идёт через Popconfirm ниже, здесь - только включение.
      onChange={(on) => on && toggle.mutate(true)}
    />
  );
  return (
    // Клик по переключателю не должен открывать карточку (клик по строке таблицы).
    <span onClick={(e) => e.stopPropagation()}>
      <Tooltip title={isMaster ? undefined : t('role.writeOnMaster')}>
        {u.enabled ? (
          <Popconfirm
            title={t('users.disableConfirm', { name: u.username })}
            description={t('users.disableEffect')}
            okText={t('users.disable')}
            cancelText={t('common.cancel')}
            okButtonProps={{ danger: true }}
            disabled={!isMaster}
            onConfirm={() => toggle.mutate(false)}
          >
            {sw}
          </Popconfirm>
        ) : (
          sw
        )}
      </Tooltip>
    </span>
  );
}
