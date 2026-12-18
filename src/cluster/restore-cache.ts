import { createHash, randomUUID } from 'node:crypto';
import type Docker from 'dockerode';
import type { DockerRuntimeProvider } from '../runtime/docker.runtime-provider';
import type { WorkerConfig } from './config';
import type { RemoteArtifact } from '../snapshots/remote-snapshots';

export function restoreKey(snapshot: {
  snapshotId: string;
  image: string;
  workdir: string;
  remoteArtifact?: RemoteArtifact | null;
  scope?: string;
  compression?: string;
  metadata?: Record<string, unknown>;
  browserEnabled?: boolean;
  persistVersion?: number;
}) {
  const blob = snapshot.remoteArtifact;
  if (
    !blob ||
    blob.pin ||
    snapshot.browserEnabled ||
    !/^[a-f0-9]{64}$/.test(blob.sha256)
  )
    return undefined;
  return createHash('sha256')
    .update(
      JSON.stringify([
        'restore-v1',
        snapshot.snapshotId,
        snapshot.persistVersion ?? 0,
        blob.key,
        blob.sha256,
        blob.size,
        snapshot.image,
        snapshot.workdir,
        snapshot.scope ?? 'workdir',
        snapshot.compression ?? 'gzip',
        snapshot.metadata?.deletes ?? [],
      ]),
    )
    .digest('hex');
}

const ownerLabel = 'operator.restore.owner';
const baseLabel = 'operator.restore.base';
const keyLabel = 'operator.restore.key';
const repo = 'operator-worker-cache';
type Entry = {
  id: string;
  key: string;
  base: string;
  bytes: number;
  invalid?: boolean;
};
type Limits = NonNullable<WorkerConfig['restoreCache']>;

// All writes run inside the worker allocation queue. The index is a hint:
// Docker's immutable ID, the owning volume and the current base must agree.
export class RestoreCache {
  private entries = new Map<string, Entry>();
  private initialized = false;
  constructor(
    private docker: Docker,
    private runtime: DockerRuntimeProvider,
    private owner: string,
    private limits: Limits,
  ) {}
  keys() {
    return [...this.entries.values()]
      .filter((e) => !e.invalid)
      .map((e) => e.key)
      .slice(-this.limits.maxEntries);
  }
  private async inspect(id: string): Promise<Entry | undefined> {
    const img = await this.docker.getImage(id).inspect();
    const l = img.Config?.Labels;
    if (
      !l ||
      l[ownerLabel] !== this.owner ||
      !/^[a-f0-9]{64}$/.test(l[keyLabel]) ||
      !/^sha256:[a-f0-9]{64}$/.test(l[baseLabel]) ||
      !img.RepoTags?.some((t) => t.startsWith(repo + ':'))
    )
      return;
    // Charge total size when a daemon cannot expose the parent (containerd).
    let bytes = img.Size;
    if (img.Parent === l[baseLabel]) {
      const parent = await this.docker.getImage(img.Parent).inspect();
      if (parent.Size < img.Size) bytes -= parent.Size;
    }
    if (!Number.isSafeInteger(bytes) || bytes <= 0) return;
    return { id: img.Id, base: l[baseLabel], key: l[keyLabel], bytes };
  }
  async init() {
    if (this.initialized) return;
    const rows = await this.docker.listImages({
      filters: JSON.stringify({ label: [ownerLabel + '=' + this.owner] }),
    });
    for (const row of rows.sort((a, b) => a.Created - b.Created)) {
      const e = await this.inspect(row.Id).catch(() => undefined);
      if (e) this.entries.set(e.id, e);
    }
    await this.trim();
    this.initialized = true;
  }
  // Reconcile external pruning even when no user has tried a restore yet.
  async refresh() {
    if (!this.entries.size) return;
    const rows = await this.docker.listImages({
      filters: JSON.stringify({ label: [ownerLabel + '=' + this.owner] }),
    });
    const present = new Set(
      rows
        .filter((r) => r.RepoTags?.some((t) => t.startsWith(repo + ':')))
        .map((r) => r.Id),
    );
    for (const id of this.entries.keys())
      if (!present.has(id)) this.entries.delete(id);
  }
  async lookup(key: string, base: string) {
    for (const e of [...this.entries.values()].reverse()) {
      if (e.invalid || e.key !== key || e.base !== base) continue;
      const actual = await this.inspect(e.id).catch(() => undefined);
      this.entries.delete(e.id);
      if (actual?.id === e.id && actual.base === base && actual.key === key) {
        this.entries.set(e.id, e);
        return e.id;
      }
    }
  }
  async invalidate(id: string) {
    const entry = this.entries.get(id);
    if (!entry) return;
    // Stop advertising the image immediately. If another container is
    // using it, keep accounting for its bytes until normal eviction.
    entry.invalid = true;
    if ((await this.inspect(id).catch(() => undefined))?.id !== id) return;
    try {
      await this.docker.getImage(id).remove({ force: false, noprune: true });
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode !== 404) return;
    }
    this.entries.delete(id);
  }
  private async trim(protect?: ReadonlySet<string>) {
    let total = [...this.entries.values()].reduce((s, e) => s + e.bytes, 0);
    for (const [id, e] of this.entries) {
      if (
        this.entries.size <= this.limits.maxEntries &&
        total <= this.limits.maxMib * 1048576
      )
        break;
      if (protect?.has(e.key)) continue;
      try {
        await this.docker.getImage(id).remove({ force: false, noprune: true });
      } catch (err) {
        if ((err as { statusCode?: number }).statusCode !== 404) continue;
      }
      this.entries.delete(id);
      total -= e.bytes;
    }
  }
  async seal(
    name: string,
    key: string,
    base: string,
    protect?: ReadonlySet<string>,
    publish: (
      task: () => Promise<string | undefined>,
    ) => Promise<string | undefined> = (task) => task(),
  ) {
    const ref = repo + ':' + randomUUID();
    try {
      await this.runtime.commitImage(name, ref, {
        labels: {
          [ownerLabel]: this.owner,
          [keyLabel]: key,
          [baseLabel]: base,
        },
      });
      const e = await this.inspect(ref);
      if (!e || e.key !== key || e.base !== base)
        throw Error('Missing restore image');
      return await publish(async () => {
        this.entries.set(e.id, e);
        await this.trim(protect);
        return this.entries.has(e.id) ? e.id : undefined;
      });
    } catch (error) {
      await this.runtime.removeImage(ref).catch(() => false);
      throw error;
    }
  }
}
