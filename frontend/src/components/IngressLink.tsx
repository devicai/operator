import { useState } from 'react';
import { Button, message, Space, Tooltip } from 'antd';
import { issueIngressUrl } from '../api/client';

interface Props {
  resource: 'sandboxes' | 'snapshots';
  id: string;
  url: string;
  signed?: boolean;
}

/** Request a new grant only on a user gesture. Never cache it in query state. */
export function IngressLink({ resource, id, url, signed }: Props) {
  const [busy, setBusy] = useState(false);
  const host = url.replace(/^https?:\/\//, '');
  if (!signed)
    return (
      <a href={url} target="_blank" rel="noreferrer">
        {host}
      </a>
    );

  async function issue(copy: boolean) {
    const tab = copy ? null : window.open('about:blank', '_blank');
    if (!copy && !tab) {
      message.warning('Allow pop-ups to open this sandbox.');
      return;
    }
    if (tab) tab.opener = null;
    setBusy(true);
    try {
      const { data } = await issueIngressUrl(resource, id);
      if (tab) {
        tab.location.replace(data.url);
      } else {
        await navigator.clipboard.writeText(data.url);
        message.success(
          `Private link copied. Expires at ${new Date(data.expiresAt).toLocaleTimeString()}.`,
        );
      }
    } catch {
      tab?.close();
      message.error('Could not open or copy the temporary link.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Space size={4} wrap>
      <Tooltip title="Open with a temporary access link">
        <Button
          size="small"
          type="link"
          loading={busy}
          onClick={() => issue(false)}
        >
          {host}
        </Button>
      </Tooltip>
      <Button size="small" disabled={busy} onClick={() => issue(true)}>
        Copy private link
      </Button>
    </Space>
  );
}
