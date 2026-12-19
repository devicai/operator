import { useState } from 'react';
import { Button, Form, Modal, Select, Typography, message } from 'antd';
import { useQueryClient } from '@tanstack/react-query';
import { sandboxesApi } from '../api/client';
import type { LinkMode, SandboxDto } from '../api/types';

export function LinkAccessField({ snapshot = false }: { snapshot?: boolean }) {
  return (
    <Form.Item name="ingressAccess" label="Link access" initialValue="inherit">
      <Select
        options={[
          {
            value: 'inherit',
            label: snapshot ? 'Inherit from snapshot' : 'Use Operator default',
          },
          { value: 'signed', label: 'Signed link required' },
          { value: 'public', label: 'Public — anyone with the URL' },
        ]}
      />
    </Form.Item>
  );
}

export function SandboxLinkAccess({ sandbox }: { sandbox: SandboxDto }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form] = Form.useForm<{ ingressAccess: LinkMode }>();
  const cache = useQueryClient();
  if (!sandbox.effectiveIngressAccess) return null;

  async function save() {
    const { ingressAccess } = await form.validateFields();
    setBusy(true);
    try {
      await sandboxesApi.updateIngress(sandbox.sandboxId, ingressAccess);
      await Promise.all(
        ['sandboxes', 'snapshots'].map((key) =>
          cache.invalidateQueries({ queryKey: [key] }),
        ),
      );
      setOpen(false);
      message.success('Sandbox link access updated');
    } catch (e: any) {
      message.error(
        e.response?.data?.message ?? 'Could not change link access',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button type="link" size="small" onClick={() => setOpen(true)}>
        {sandbox.publicUrlRequiresToken ? 'Signed' : 'Public'} · Edit access
      </Button>
      <Modal
        title="Sandbox link access"
        open={open}
        onCancel={() => setOpen(false)}
        afterOpenChange={(visible) => {
          if (visible)
            form.setFieldsValue({
              ingressAccess: sandbox.ingressAccess ?? 'inherit',
            });
        }}
        okText="Save access"
        onOk={save}
        confirmLoading={busy}
      >
        <Form form={form} layout="vertical">
          <LinkAccessField
            snapshot={!!(sandbox.snapshotId || sandbox.metadata?.restoredFrom)}
          />
          <Typography.Paragraph type="secondary">
            This setting applies to the current session. A new session uses the
            snapshot policy by default.
          </Typography.Paragraph>
        </Form>
      </Modal>
    </>
  );
}
