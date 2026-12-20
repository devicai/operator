import { Logger } from '@nestjs/common';
import { nanoid } from 'nanoid';
import { fits, rank, WorkerStatus } from './placement';
import { restoreKey } from './restore-cache';
import type { ControllerConfig } from './config';
import type { SnapshotDocument } from '../schemas/snapshot.schema';
import type {
  RuntimeProvider,
  RuntimeSandbox,
} from '../runtime/runtime-provider.interface';
import type { ArtifactLease } from '../snapshots/remote-snapshots';

export type PrewarmRuntime = RuntimeProvider &
  Required<Pick<RuntimeProvider, 'prewarmInventory' | 'reservePrewarm'>>;
type IO = {
  candidates: () => AsyncIterable<SnapshotDocument>;
  current: (id: string) => Promise<SnapshotDocument | null>;
  acquire: (s: SnapshotDocument) => Promise<ArtifactLease>;
  replay: (
    box: RuntimeSandbox,
    s: SnapshotDocument,
    path: string,
  ) => Promise<void>;
};

function identity(w: WorkerStatus, key: string) {
  return [w.id, w.volume, w.incarnation, key].join('/');
}

// One scan at a time. Two distinct workers at most per batch, sharing one
// verified archive lease. The controller stores no separate durable job queue.
export class SnapshotPrewarmer {
  private readonly logger = new Logger('SnapshotPrewarmer');
  private readonly building = new Set<string>();
  private readonly failures = new Map<string, number>();
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private running = false;
  private again = false;

  constructor(
    private readonly c: ControllerConfig,
    private readonly runtime: PrewarmRuntime,
    readonly defaultReplicas: number,
    private readonly io: IO,
  ) {}

  start() {
    this.runtime.onPrewarmChange = () => this.wake();
    this.wake();
  }
  wake() {
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), 100);
    this.timer.unref();
  }
  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.runtime.onPrewarmChange = undefined;
  }
  private async tick() {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      await this.scan();
    } catch {
      this.logger.warn('Snapshot inventory unavailable, retrying');
    } finally {
      this.running = false;
      if (!this.stopped) {
        this.timer = setTimeout(
          () => void this.tick(),
          this.again ? 250 : 15000,
        );
        this.timer.unref();
        this.again = false;
      }
    }
  }
  private need() {
    return {
      slots: 1,
      cpus: 1,
      memoryMib: 256,
      diskMib: this.c.diskMibPerSandbox,
    };
  }
  private target(s: SnapshotDocument) {
    return s.minReplicas ?? this.defaultReplicas;
  }
  private workers() {
    return this.runtime
      .prewarmInventory()
      .filter(
        (w) =>
          this.c.workers.includes(w.id) &&
          w.pool === this.c.pool &&
          w.platform === this.c.platform,
      );
  }
  status(s: SnapshotDocument) {
    const key = restoreKey(s);
    const online = this.workers();
    const workers = this.c.workers.map((id) => {
      const w = online.find((row) => row.id === id);
      const state = !key
        ? 'ineligible'
        : !w
          ? 'offline'
          : w.draining
            ? 'draining'
            : w.cacheKeys?.includes(key)
              ? 'ready'
              : !w.cacheSlots
                ? 'unsupported'
                : this.building.has(identity(w, key))
                  ? 'preparing'
                  : (this.failures.get(identity(w, key)) ?? 0) > Date.now()
                    ? 'retrying'
                    : !fits(w, this.need())
                      ? 'busy'
                      : 'missing';
      return { id, state };
    });
    return {
      enabled: true,
      version: s.persistVersion ?? 0,
      minReplicas: key ? this.target(s) : 0,
      ready: workers.filter((w) => w.state === 'ready').length,
      workers,
    };
  }
  async scan() {
    for (const [k, until] of this.failures)
      if (until <= Date.now()) this.failures.delete(k);
    if (!this.workers().some((w) => w.cacheSlots && !w.draining)) return;
    // Each earlier, higher-priority goal protects only the replicas it needs.
    // Excess targets cannot constantly evict and rebuild each other.
    const protectedKeys = new Map<string, string[]>();
    const keep = (w: WorkerStatus, key: string) => {
      const keys = protectedKeys.get(w.id) ?? [];
      if (keys.length < (w.cacheSlots ?? 0) && !keys.includes(key))
        keys.push(key);
      protectedKeys.set(w.id, keys);
    };
    for await (const snapshot of this.io.candidates()) {
      if (this.stopped) return;
      const key = restoreKey(snapshot);
      const goal = this.target(snapshot);
      if (!key || !goal) continue;
      const workers = this.workers().filter((w) => !w.draining);
      const ready = workers
        .filter((w) => w.cacheKeys?.includes(key))
        .sort((a, b) => a.id.localeCompare(b.id));
      for (const w of ready.slice(0, goal)) keep(w, key);
      let missing = goal - ready.length;
      if (missing <= 0) continue;
      const candidates = workers.filter(
        (w) =>
          !w.cacheKeys?.includes(key) &&
          w.cacheSlots &&
          (protectedKeys.get(w.id)?.length ?? 0) < w.cacheSlots &&
          !this.failures.has(identity(w, key)),
      );
      if (!candidates.length) continue;
      // The cursor may have been open across a long commit of a different image.
      const current = await this.io.current(snapshot.snapshotId);
      if (
        !current ||
        restoreKey(current) !== key ||
        this.target(current) !== goal ||
        this.stopped
      )
        continue;
      const batch: WorkerStatus[] = [];
      while (batch.length < Math.min(2, missing)) {
        const worker = rank(this.c, candidates, this.need());
        if (!worker) break;
        batch.push(worker);
        candidates.splice(candidates.indexOf(worker), 1);
      }
      if (!batch.length) continue;
      let lease: Promise<ArtifactLease> | undefined;
      const acquire = () => (lease ??= this.io.acquire(current));
      try {
        await Promise.all(
          batch.map(async (w) => {
            const done = await this.build(
              w,
              key,
              current,
              protectedKeys.get(w.id) ?? [],
              acquire,
            );
            if (done) {
              keep(w, key);
              missing--;
            }
          }),
        );
      } finally {
        await lease?.then(
          (l) => l.release(),
          () => {},
        );
      }
      if (missing > 0 && batch.length === 2 && candidates.length)
        this.again = true;
    }
  }
  private async build(
    w: WorkerStatus,
    key: string,
    s: SnapshotDocument,
    protect: string[],
    acquire: () => Promise<ArtifactLease>,
  ) {
    const job = identity(w, key);
    this.building.add(job);
    let name: string | undefined;
    try {
      name = this.runtime.reservePrewarm(nanoid(12), w, key, [...protect]);
      if (!name) return false;
      const box = await this.runtime.create({
        name,
        image: s.image,
        workdir: s.workdir,
        cpus: 1,
        memoryMib: 256,
        env: {},
        networkPolicy: 'deny-all',
      });
      if (box.restoreMode === 'hit') return true;
      if (box.restoreMode !== 'stage' || !box.finishRestore)
        throw Error('Staging unavailable');
      const file = await acquire();
      if (this.stopped) return false;
      await this.io.replay(box, s, file.path);
      const current = await this.io.current(s.snapshotId);
      if (
        this.stopped ||
        !current ||
        !this.target(current) ||
        restoreKey(current) !== key
      )
        return false;
      if (!(await box.finishRestore()).built)
        throw Error('Cache budget exhausted');
      return true;
    } catch {
      this.failures.set(job, Date.now() + 60000);
      this.logger.warn(
        'Could not prepare restore on ' + w.id + ', retrying later',
      );
      return false;
    } finally {
      if (name) {
        this.runtime.cancel?.(name);
        await this.runtime
          .remove(name)
          .catch(() =>
            this.logger.warn('Temporary allocation cleanup pending on ' + w.id),
          );
      }
      this.building.delete(job);
    }
  }
}
