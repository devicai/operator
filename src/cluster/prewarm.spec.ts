import { SnapshotPrewarmer } from './prewarm';
import { restoreKey } from './restore-cache';
import { empty, WorkerStatus } from './placement';
import { ControllerConfig, validateCluster } from './config';
import type { SnapshotDocument } from '../schemas/snapshot.schema';

const c: ControllerConfig = {
  listen: '127.0.0.1',
  ca: '/ca',
  key: '/key',
  cert: '/cert',
  port: 9443,
  role: 'control-plane',
  workers: ['a', 'b'],
  pool: 'default',
  diskMibPerSandbox: 512,
  platform: 'linux/x64',
};
function fixture() {
  const workers: WorkerStatus[] = c.workers.map((id) => ({
    id,
    volume: id,
    incarnation: '1',
    pool: c.pool,
    platform: c.platform,
    capacity: { slots: 2, cpus: 2, memoryMib: 768, diskMib: 2048 },
    used: empty(),
    freeDiskMib: 10000,
    cacheKeys: [],
    cacheSlots: 2,
    draining: false,
  }));
  const doc = {
    image: 'node:24',
    snapshotId: 's',
    persistVersion: 1,
    workdir: '/workspace',
    remoteArtifact: { key: 'k', sha256: 'a'.repeat(64), size: 789 },
    envVars: { private: 'example' },
    startCommand: 'should never run',
  } as unknown as SnapshotDocument;
  const docs = [doc];
  const finish = jest.fn().mockResolvedValue({ built: true });
  const release = jest.fn();
  const runtime = {
    prewarmInventory: () => workers,
    reservePrewarm: jest.fn((_id, w) => w.id),
    create: jest.fn(async (cfg) => ({
      ...cfg,
      restoreMode: 'stage',
      finishRestore: finish,
    })),
    remove: jest.fn().mockResolvedValue(undefined),
    cancel: jest.fn(),
  };
  const io = {
    candidates: async function* () {
      yield* docs;
    },
    current: jest.fn(
      async (id: string) => docs.find((s) => s.snapshotId === id) ?? null,
    ),
    acquire: jest.fn().mockResolvedValue({ path: '/temporary', release }),
    replay: jest.fn().mockResolvedValue(undefined),
  };
  const job = new SnapshotPrewarmer(c, runtime as any, 2, io);
  return { job, runtime, io, doc, docs, workers, finish, release };
}
it('shares a verified lease for two workers without starting a user app or claiming ownership', async () => {
  const { job, io, doc, runtime, finish, release } = fixture();
  io.replay.mockImplementation(async () => {
    expect(job.status(doc).workers.every((w) => w.state === 'preparing')).toBe(
      true,
    );
  });
  await job.scan();
  expect(runtime.create).toHaveBeenCalledTimes(2);
  expect(runtime.create.mock.calls[0][0]).toEqual({
    name: 'a',
    image: 'node:24',
    networkPolicy: 'deny-all',
    cpus: 1,
    memoryMib: 256,
    env: {},
    workdir: '/workspace',
  });
  expect(io.acquire).toHaveBeenCalledTimes(1);
  expect(finish).toHaveBeenCalledTimes(2);
  expect(release).toHaveBeenCalledTimes(1);
  expect(runtime.remove).toHaveBeenCalledTimes(2);
  expect(doc.ownerSandboxId).toBeUndefined();
});
it('counts only the current generation, ignores offline or draining peers and fills a replacement', async () => {
  const { job, runtime, doc, workers } = fixture();
  const k = restoreKey(doc)!;
  for (const w of workers) w.cacheKeys = [k];
  await job.scan();
  expect(runtime.create).not.toHaveBeenCalled();
  expect(job.status(doc).ready).toBe(2);
  workers[0].draining = true;
  expect(job.status(doc).ready).toBe(1);
  workers[0].draining = false;
  const other = workers.pop()!;
  expect(job.status(doc).workers[1].state).toBe('offline');
  workers.push({ ...other, volume: 'replacement', cacheKeys: [] });
  await job.scan();
  expect(runtime.reservePrewarm.mock.calls.map((x) => x[1].id)).toEqual(['b']);
  doc.persistVersion = 2;
  expect(job.status(doc).ready).toBe(0);
  await job.scan();
  expect(runtime.create).toHaveBeenCalledTimes(3);
});
it('respects CPU, disk, drain, worker capabilities, local affinity, opt-out and requested count', async () => {
  const { job, doc, workers, runtime } = fixture();
  const w = workers[0],
    other = workers[1];
  other.cacheSlots = undefined;
  for (const patch of [
    { draining: true },
    { freeDiskMib: 1 },
    { used: w.capacity },
    { platform: 'other' },
  ]) {
    workers[0] = { ...w, ...patch };
    await job.scan();
  }
  workers[0] = w;
  doc.minReplicas = 0;
  await job.scan();
  doc.minReplicas = 1;
  doc.browserEnabled = true;
  await job.scan();
  doc.browserEnabled = false;
  doc.remoteArtifact!.pin = { workerId: 'a', volume: 'a' };
  await job.scan();
  expect(runtime.create).not.toHaveBeenCalled();
  delete doc.remoteArtifact!.pin;
  other.cacheSlots = 2;
  w.used.slots = 1;
  await job.scan();
  expect(runtime.reservePrewarm.mock.calls.map((x) => x[1].id)).toEqual(['b']);
});
it('discards obsolete jobs before committing and always releases the stage and archive', async () => {
  const { job, io, doc, runtime, release, finish } = fixture();
  io.replay.mockImplementation(async () => {
    doc.persistVersion = 2;
  });
  await job.scan();
  expect(finish).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledTimes(1);
  expect(runtime.remove).toHaveBeenCalledTimes(2);
});
it('backs off after an unavailable object and immediately permits a newer generation', async () => {
  const { job, io, runtime, doc } = fixture();
  io.acquire.mockRejectedValueOnce(Error());
  await job.scan();
  await job.scan();
  expect(runtime.remove).toHaveBeenCalledTimes(2);
  expect(job.status(doc).workers[0].state).toBe('retrying');
  doc.persistVersion = 3;
  await job.scan();
  expect(io.acquire).toHaveBeenCalledTimes(2);
});
it('does not churn when the number of desired images exceeds the cache entry budget', async () => {
  const { job, runtime, workers, doc, docs } = fixture();
  docs.push({ ...doc, snapshotId: 'second' } as SnapshotDocument);
  for (const w of workers) w.cacheSlots = 1;
  await job.scan();
  expect(runtime.create).toHaveBeenCalledTimes(2);
});
it('coalesces repeated enrollment callbacks and stops on shutdown', async () => {
  jest.useFakeTimers();
  try {
    const { job, runtime } = fixture();
    job.start();
    const change = (runtime as any).onPrewarmChange;
    change();
    change();
    await jest.advanceTimersByTimeAsync(150);
    expect(runtime.create).toHaveBeenCalledTimes(2);
    job.stop();
    await jest.advanceTimersByTimeAsync(30000);
    expect(runtime.create).toHaveBeenCalledTimes(2);
  } finally {
    jest.useRealTimers();
  }
});
it('rejects invalid replication configuration, standalone and missing remote storage', () => {
  for (const snapshots of [
    { prewarm: true },
    { minReplicas: 2 },
    { prewarm: 'yes' },
    { prewarm: true, minReplicas: -1 },
    { prewarm: true, placement: 'random' },
  ])
    expect(() => validateCluster({ snapshots } as any)).toThrow();
  const config = {
    cluster: { ...c, ca: '/ca', key: '/key', cert: '/cert' },
    snapshots: { s3: { enabled: true }, prewarm: true, minReplicas: 3 },
    auth: { enabled: true, apiKeys: [{ key: 'test' }] },
    database: { uri: 'mongo' },
    redis: { url: 'redis' },
    runtime: { type: 'docker' },
  };
  expect(() => validateCluster(config as any)).toThrow(/More snapshot/);
  config.snapshots.minReplicas = 0;
  expect(() => validateCluster(config as any)).not.toThrow();
});
