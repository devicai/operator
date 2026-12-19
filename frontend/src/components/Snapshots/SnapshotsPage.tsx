import { LinkAccessField } from '../LinkAccess';
import { IngressLink } from '../IngressLink';
import { useState } from 'react';
import {
  Button,
  Empty,
  Popconfirm,
  Space,
  Table,
  Tag,
  Tooltip,
  Typography,
  message,
  Modal,
  Form,
  InputNumber,
  Alert,
} from 'antd';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  faCamera,
  faCodeBranch,
  faFileArrowDown,
  faFileArrowUp,
  faGlobe,
  faPlay,
  faTrash,
} from '@fortawesome/free-solid-svg-icons';
import type { ColumnsType } from 'antd/es/table';
import { useSnapshots, useRestoreSnapshot, useDeleteSnapshot } from '../../hooks/useSnapshots';
import ServingSettingsModal from './ServingSettingsModal';
import SaveStatus from './SaveStatus';
import { useUsage } from '../../hooks/useUsage';
import { snapshotsApi } from '../../api/client';
import type { SnapshotDto } from '../../api/types';
import UsagePanel from '../Usage/UsagePanel';
import ImportSnapshotModal from './ImportSnapshotModal';
import { triggerDownload } from '../Sandboxes/FilePreviewDrawer';
import { formatDateTime, formatRelative } from '../../utils/date';

const { Title, Text } = Typography;

const STATUS_COLORS: Record<string, string> = {
  ready: 'green',
  creating: 'blue',
  restoring: 'orange',
  failed: 'red',
};

function formatSize(bytes: number): string {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
}

const SnapshotsPage: React.FC = () => {
  const [modalOpen, setModalOpen] = useState(false);
  const [modalMode, setModalMode] = useState<'restore' | 'fork'>('restore');
  const [selectedSnapshot, setSelectedSnapshot] = useState<SnapshotDto | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [servingSnapshot, setServingSnapshot] = useState<SnapshotDto | null>(null);
  const [downloadingIds, setDownloadingIds] = useState<Set<string>>(new Set());
  const [form] = Form.useForm();

  const { data, isLoading } = useSnapshots();
  const { data: usage, isLoading: usageLoading } = useUsage();
  const restoreSnapshot = useRestoreSnapshot();
  const deleteSnapshot = useDeleteSnapshot();

  const snapshots = data?.data ?? [];
  const totalDiskBytes = usage?.disk.usedBytes ?? 0;
  const diskLimitBytes = usage?.disk.limitBytes ?? 0;
  const dbReportedBytes = snapshots
    .filter((s) => s.status === 'ready')
    .reduce((acc, s) => acc + (s.sizeBytes ?? 0), 0);

  const openModal = (snapshot: SnapshotDto, mode: 'restore' | 'fork') => {
    setSelectedSnapshot(snapshot);
    setModalMode(mode);
    form.setFieldsValue({
      ingressAccess: 'inherit',
      ttlSeconds: 1800,
      cpus: snapshot.cpus,
      memoryMib: snapshot.memoryMib,
    });
    setModalOpen(true);
  };

  const handleDownloadZip = async (row: SnapshotDto) => {
    setDownloadingIds((prev) => new Set(prev).add(row.snapshotId));
    try {
      const res = await snapshotsApi.download(row.snapshotId);
      const disposition = res.headers?.['content-disposition'] as string | undefined;
      const match = disposition?.match(/filename="([^"]+)"/);
      const fileName = match?.[1] ?? `${row.name}-${row.snapshotId}.zip`;
      triggerDownload(res.data, fileName);
      message.success(`Downloaded ${fileName}`);
    } catch (e: any) {
      // Blob error responses need decoding before we can show the message
      let msg = e?.message ?? 'Download failed';
      try {
        const text = await (e?.response?.data as Blob)?.text?.();
        if (text) msg = JSON.parse(text)?.message ?? msg;
      } catch {}
      message.error(msg);
    } finally {
      setDownloadingIds((prev) => {
        const next = new Set(prev);
        next.delete(row.snapshotId);
        return next;
      });
    }
  };

  const handleSubmit = async () => {
    if (!selectedSnapshot) return;
    try {
      const values = await form.validateFields();
      await restoreSnapshot.mutateAsync({
        id: selectedSnapshot.snapshotId,
        dto: {
          ...values,
          linked: modalMode === 'restore',
          ingressAccess: modalMode === 'restore' && selectedSnapshot.ownerSandboxId
            ? undefined
            : values.ingressAccess,
        },
      });
      message.success(
        modalMode === 'restore'
          ? 'Sandbox restored (linked to snapshot)'
          : 'Independent sandbox created from snapshot',
      );
      setModalOpen(false);
      setSelectedSnapshot(null);
    } catch (e: any) {
      if (!e?.errorFields) {
        message.error(e?.response?.data?.message ?? e?.message ?? 'Failed');
      }
    }
  };

  const columns: ColumnsType<SnapshotDto> = [
    {
      title: 'Name',
      dataIndex: 'name',
      key: 'name',
      render: (name: string, row) => (
        <div>
          <code style={{ fontSize: 12 }}>{name}</code>
          {row.metadata?.importedFromZip && (
            <Tag color="purple" style={{ fontSize: 10, marginLeft: 6 }}>
              imported
            </Tag>
          )}
          {row.description && (
            <div style={{ fontSize: 11, color: '#888', marginTop: 2 }}>{row.description}</div>
          )}
        </div>
      ),
    },
    {
      title: 'Status',
      dataIndex: 'status',
      key: 'status',
      width: 100,
      render: (s: string) => <Tag color={STATUS_COLORS[s] ?? 'default'}>{s}</Tag>,
    },
    {
      title: 'Source Sandbox',
      dataIndex: 'sandboxId',
      key: 'sandboxId',
      width: 150,
      render: (id: string) => <code style={{ fontSize: 11 }}>{id}</code>,
    },
    {
      title: 'Image',
      dataIndex: 'image',
      key: 'image',
      width: 120,
      render: (img: string) => <code style={{ fontSize: 11 }}>{img}</code>,
    },
    {
      title: 'Served at',
      key: 'serving',
      width: 200,
      render: (_: any, row) => {
        if (!row.publicUrl) {
          return <span style={{ fontSize: 11, opacity: 0.5 }}>-</span>;
        }
        return (
          <div>
            <IngressLink resource="snapshots" id={row.snapshotId} url={row.publicUrl} signed={row.publicUrlRequiresToken} />
            <div style={{ marginTop: 2 }}>
              {row.autoRestart === false ? (
                <Tag color="default" style={{ fontSize: 10 }}>
                  no auto-restart
                </Tag>
              ) : row.startCommand ? (
                <Tooltip title={row.startCommand}>
                  <Tag color="green" style={{ fontSize: 10 }}>
                    starts on visit
                  </Tag>
                </Tooltip>
              ) : (
                <Tooltip title="Visiting the URL restores the snapshot, but no start command is set, so nothing will be listening.">
                  <Tag color="orange" style={{ fontSize: 10 }}>
                    no start command
                  </Tag>
                </Tooltip>
              )}
            </div>
          </div>
        );
      },
    },
    {
      title: 'Size',
      dataIndex: 'sizeBytes',
      key: 'size',
      width: 90,
      render: (bytes: number) => <span style={{ fontSize: 11 }}>{formatSize(bytes)}</span>,
    },
    {
      title: 'Quota share',
      key: 'diskShare',
      width: 100,
      align: 'right',
      render: (_: any, row) => {
        if (row.status !== 'ready' || diskLimitBytes <= 0) {
          return <span style={{ fontSize: 11, opacity: 0.5 }}>-</span>;
        }
        const pct = ((row.sizeBytes ?? 0) / diskLimitBytes) * 100;
        const display = pct < 0.01 ? '<0.01%' : `${pct.toFixed(2)}%`;
        return (
          <Tooltip title={`${formatSize(row.sizeBytes ?? 0)} of ${formatSize(diskLimitBytes)} disk quota`}>
            <span style={{ fontSize: 11 }}>{display}</span>
          </Tooltip>
        );
      },
    },
    {
      title: 'Created',
      dataIndex: 'createdAt',
      key: 'createdAt',
      width: 130,
      render: (d: string) => (
        <Tooltip title={formatRelative(d)}>
          <span style={{ fontSize: 11 }}>{formatDateTime(d)}</span>
        </Tooltip>
      ),
    },
    {
      title: 'Last saved',
      key: 'lastSaved',
      width: 130,
      render: (_: any, row) => {
        const lastSaved = (row.metadata?.lastPersistedAt as string) ?? row.updatedAt;
        return (
          <Tooltip title={formatRelative(lastSaved)}>
            <span style={{ fontSize: 11 }}>{formatDateTime(lastSaved)}</span>
          </Tooltip>
        );
      },
    },
    {
      title: 'Save',
      key: 'save',
      width: 200,
      render: (_: any, row) => <SaveStatus snapshot={row} />,
    },
    {
      title: '',
      key: 'actions',
      width: 190,
      align: 'right',
      render: (_: any, row) => (
        <Space size={4}>
          {row.status === 'ready' && (
            <>
              <Tooltip title="Restore (linked)">
                <Button
                  size="small"
                  icon={<FontAwesomeIcon icon={faPlay} />}
                  onClick={() => openModal(row, 'restore')}
                />
              </Tooltip>
              <Tooltip title="Fork (independent)">
                <Button
                  size="small"
                  icon={<FontAwesomeIcon icon={faCodeBranch} />}
                  onClick={() => openModal(row, 'fork')}
                />
              </Tooltip>
              <Tooltip title="Serving settings (URL, restart on visit, start command)">
                <Button
                  size="small"
                  icon={<FontAwesomeIcon icon={faGlobe} />}
                  onClick={() => setServingSnapshot(row)}
                />
              </Tooltip>
              <Tooltip title="Download ZIP">
                <Button
                  size="small"
                  icon={<FontAwesomeIcon icon={faFileArrowDown} />}
                  loading={downloadingIds.has(row.snapshotId)}
                  onClick={() => handleDownloadZip(row)}
                />
              </Tooltip>
            </>
          )}
          <Popconfirm
            title="Delete this snapshot?"
            onConfirm={() =>
              deleteSnapshot
                .mutateAsync(row.snapshotId)
                .then(() => message.success('Snapshot deleted'))
                .catch((e) => message.error(e?.message ?? 'Delete failed'))
            }
          >
            <Tooltip title="Delete">
              <Button size="small" danger icon={<FontAwesomeIcon icon={faTrash} />} />
            </Tooltip>
          </Popconfirm>
        </Space>
      ),
    },
  ];

  const isRestore = modalMode === 'restore';

  return (
    <div style={{ padding: 24, maxWidth: 1200, margin: '0 auto' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
        <Title level={3} style={{ marginTop: 0, marginBottom: 0 }}>
          <FontAwesomeIcon icon={faCamera} style={{ marginRight: 8 }} />
          Snapshots
        </Title>
        <Button
          icon={<FontAwesomeIcon icon={faFileArrowUp} />}
          onClick={() => setImportOpen(true)}
        >
          Import ZIP
        </Button>
      </div>

      <UsagePanel usage={usage} loading={usageLoading} />

      <Table
        rowKey="_id"
        size="small"
        loading={isLoading}
        columns={columns}
        dataSource={snapshots}
        pagination={false}
        locale={{
          emptyText: (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description="No snapshots yet. Create one from a running sandbox."
            />
          ),
        }}
        summary={() =>
          snapshots.some((s) => s.status === 'ready') ? (
            <Table.Summary fixed>
              <Table.Summary.Row>
                <Table.Summary.Cell index={0} colSpan={4}>
                  <Text strong style={{ fontSize: 12 }}>
                    Total ({snapshots.filter((s) => s.status === 'ready').length} ready)
                  </Text>
                </Table.Summary.Cell>
                <Table.Summary.Cell index={4}>
                  <Tooltip
                    title={
                      Math.abs(dbReportedBytes - totalDiskBytes) > 1024
                        ? `DB reports ${formatSize(dbReportedBytes)} but ${formatSize(totalDiskBytes)} is actually on disk. The drift usually comes from snapshots whose file is missing or from pending persists.`
                        : 'Sum of sizeBytes recorded on each snapshot document'
                    }
                  >
                    <span style={{ fontSize: 11 }}>{formatSize(dbReportedBytes)}</span>
                  </Tooltip>
                </Table.Summary.Cell>
                <Table.Summary.Cell index={5}>
                  <Tooltip title="Real bytes measured on the host by /usage">
                    <span style={{ fontSize: 11, fontWeight: 600 }}>
                      {formatSize(totalDiskBytes)} on disk
                    </span>
                  </Tooltip>
                </Table.Summary.Cell>
                <Table.Summary.Cell index={6} colSpan={3} />
              </Table.Summary.Row>
            </Table.Summary>
          ) : null
        }
      />

      <Modal
        title={isRestore ? 'Restore Snapshot (linked)' : 'Fork Snapshot (independent)'}
        open={modalOpen}
        onCancel={() => { setModalOpen(false); setSelectedSnapshot(null); }}
        onOk={handleSubmit}
        confirmLoading={restoreSnapshot.isPending}
        okText={isRestore ? 'Restore' : 'Fork'}
        width={420}
      >
        {selectedSnapshot && (
          <div style={{ marginBottom: 16 }}>
            <Text style={{ fontSize: 12, color: '#888' }}>
              From <code>{selectedSnapshot.name}</code> ({selectedSnapshot.image})
            </Text>
            <div style={{ marginTop: 8 }}>
              <Tag color={isRestore ? 'blue' : 'green'} style={{ fontSize: 11 }}>
                {isRestore
                  ? 'Changes will auto-save to snapshot on stop'
                  : 'Fully independent — snapshot stays unchanged'}
              </Tag>
            </div>

            {/* What will actually be running once this finishes. A snapshot
                restores files, not processes, so the start command is the
                difference between a sandbox that serves and one that does
                not — and it is not obvious from anywhere else in this dialog. */}
            {selectedSnapshot.startCommand ? (
              <Alert
                type="success"
                showIcon
                style={{ marginTop: 12, fontSize: 12 }}
                message="Starts automatically"
                description={
                  <span style={{ fontSize: 12 }}>
                    After restoring, this runs:{' '}
                    <code style={{ fontSize: 11 }}>{selectedSnapshot.startCommand}</code>
                    {isRestore && selectedSnapshot.publicUrl && (
                      <>
                        {' '}
                        Served at{' '}
                        <IngressLink resource="snapshots" id={selectedSnapshot.snapshotId} url={selectedSnapshot.publicUrl} signed={selectedSnapshot.publicUrlRequiresToken} />
                        .
                      </>
                    )}
                  </span>
                }
              />
            ) : (
              <Alert
                type="warning"
                showIcon
                style={{ marginTop: 12, fontSize: 12 }}
                message="No start command"
                description={
                  <span style={{ fontSize: 12 }}>
                    Files are restored, but no process is — the sandbox will come
                    up with nothing listening. Set one in the serving settings.
                  </span>
                }
              />
            )}
          </div>
        )}
        <Form form={form} layout="vertical" size="small">
          {isRestore && selectedSnapshot?.ownerSandboxId ? (
            <Text type="secondary">
              Reconnecting keeps the running sandbox’s {selectedSnapshot.publicUrlRequiresToken ? 'signed' : 'public'} link.
              Edit its access in Sandboxes.
            </Text>
          ) : (
            <LinkAccessField snapshot />
          )}
          <Form.Item label="TTL (seconds)" name="ttlSeconds">
            <InputNumber min={60} max={7200} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item label="vCPUs" name="cpus">
            <InputNumber min={1} max={8} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item label="Memory (MiB)" name="memoryMib">
            <InputNumber min={256} max={8192} step={256} style={{ width: '100%' }} />
          </Form.Item>
        </Form>
      </Modal>

      <ServingSettingsModal
        snapshot={servingSnapshot}
        onClose={() => setServingSnapshot(null)}
      />

      <ImportSnapshotModal open={importOpen} onClose={() => setImportOpen(false)} />
    </div>
  );
};

export default SnapshotsPage;
