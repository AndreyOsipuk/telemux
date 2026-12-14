// Окно «Новый пользователь»: логин, срок (дата или пресеты +1 мес/+3 мес/+1 год/бессрочно)
// и лимит одновременных подключений. Пустые срок и лимит в запрос не идут - бессрочно и
// лимит по умолчанию. Ошибка (дубль, не мастер, плохой логин) - сообщением, окно не закрывается.

import { useTranslation } from 'react-i18next';
import { App, Button, DatePicker, Form, Input, InputNumber, Modal, Space } from 'antd';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import dayjs from 'dayjs';
import type { Dayjs } from 'dayjs';

import { api } from '@/api/client';
import { describeError } from '@/api/errors';
import { qk } from '@/api/queries';
import type { NewUser } from '@/api/types';

interface Values {
  username: string;
  expiration?: Dayjs | null;
  max_tcp_conns?: number | null;
}

// Пресеты срока: от сегодня; null - бессрочно.
const PRESETS: { key: string; at: () => Dayjs | null }[] = [
  { key: 'month', at: () => dayjs().add(1, 'month') },
  { key: 'quarter', at: () => dayjs().add(3, 'month') },
  { key: 'year', at: () => dayjs().add(1, 'year') },
  { key: 'unlimited', at: () => null },
];

// Тело POST /api/users из формы: срок - конец выбранного дня.
export function newUserBody(v: Values): NewUser {
  const body: NewUser = { username: v.username.trim() };
  if (v.expiration) body.expiration_at = v.expiration.endOf('day').toISOString();
  if (v.max_tcp_conns != null) body.max_tcp_conns = v.max_tcp_conns;
  return body;
}

export default function CreateUserModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const [form] = Form.useForm<Values>();
  const create = useMutation({
    mutationFn: (v: Values) => api.createUser(newUserBody(v)),
    onSuccess: () => {
      message.success(t('users.created'));
      void qc.invalidateQueries({ queryKey: qk.usersAll });
      form.resetFields();
      onClose();
    },
    onError: (e: unknown) => message.error(describeError(e, t)),
  });

  return (
    <Modal
      open={open}
      title={t('users.addTitle')}
      okText={t('users.create')}
      cancelText={t('common.cancel')}
      onOk={() => form.submit()}
      onCancel={onClose}
      confirmLoading={create.isPending}
      forceRender
    >
      <Form<Values> form={form} layout="vertical" onFinish={(v) => create.mutate(v)} requiredMark={false}>
        <Form.Item
          name="username"
          label={t('users.username')}
          rules={[{ required: true, whitespace: true, message: t('users.usernameRequired') }]}
        >
          <Input autoFocus autoComplete="off" />
        </Form.Item>
        <Form.Item label={t('users.expiration')} style={{ marginBottom: 0 }}>
          <Space wrap>
            <Form.Item name="expiration" noStyle>
              <DatePicker format="DD.MM.YYYY" placeholder={t('users.noExpiration')} aria-label={t('users.expiration')} />
            </Form.Item>
            {PRESETS.map((p) => (
              <Button key={p.key} size="small" onClick={() => form.setFieldValue('expiration', p.at())}>
                {t(`users.preset.${p.key}`)}
              </Button>
            ))}
          </Space>
        </Form.Item>
        <Form.Item name="max_tcp_conns" label={t('users.maxConns')} extra={t('users.maxConnsHint')} style={{ marginTop: 24 }}>
          <InputNumber min={1} precision={0} placeholder={t('users.maxConnsPlaceholder')} aria-label={t('users.maxConns')} style={{ width: 200 }} />
        </Form.Item>
      </Form>
    </Modal>
  );
}
