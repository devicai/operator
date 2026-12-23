import { SnapshotsService } from './snapshots.service';
import { ControllerRuntime } from '../cluster/controller';
import { SnapshotStatus } from '../schemas/snapshot.schema';

const sha256 = 'd'.repeat(64);
const blob = { key: 'immutable', size: 123, sha256 };
const ok = { expired: false, bytes: 123, downloadMs: 20, extractionMs: 5 };
function setup(
  version: number | undefined = 1,
  mode?: 'hit' | 'stage',
  enabled = true,
  parallel = false,
) {
  const s = Object.create(SnapshotsService.prototype);
  const doc = {
    snapshotId: 'fixture',
    scope: 'full',
    compression: 'gzip',
    status: SnapshotStatus.READY,
    image: 'test',
    workdir: '/workspace',
    persistVersion: 5,
    remoteArtifact: blob,
    cpus: 1,
    memoryMib: 256,
  };
  const remote = {
    acquire: jest
      .fn()
      .mockResolvedValue({ path: __filename, release: jest.fn() }),
    withSignedRead: jest.fn((_blob, callback) => callback('ephemeral-grant')),
  };
  const lookup = jest.fn().mockResolvedValue(doc);
  const updated = jest.fn().mockResolvedValue({});
  const sandboxes = {
    create: jest.fn().mockResolvedValue({ _id: 'sandbox' }),
    findById: jest.fn().mockResolvedValue({ metadata: {} }),
    updateById: updated,
    findOwningSandbox: jest.fn(),
  };
  const runtime = new ControllerRuntime(
    {
      workers: ['a'],
      diskMibPerSandbox: 1,
      pool: 'default',
      platform: 'linux/x64',
    } as any,
    80,
  );
  const rpc = jest.fn(),
    upload = jest.fn(async (_op, _args, src) => {
      src.destroy();
      return null;
    });
  const receive = jest.fn().mockResolvedValue(ok);
  const status = {
    captureVersion: 2,
    restoreVersion: 1,
    directS3Version: version,
    parallelS3Version: parallel ? 1 : undefined,
    cacheKeys: [],
    id: 'a',
    volume: '0'.repeat(32),
    pool: 'default',
    platform: 'linux/x64',
    incarnation: 'i',
    capacity: { cpus: 4, slots: 2, diskMib: 1024, memoryMib: 1024 },
    used: { cpus: 0, slots: 0, diskMib: 0, memoryMib: 0 },
    freeDiskMib: 2048,
  };
  rpc.mockImplementation(async (op, args, miss) => {
    if (op === 'status') return status;
    if (op === 'create') {
      if (mode !== 'hit') miss?.();
      return { mode, rootArchive: true };
    }
    if (op === 'finish-restore')
      return { built: true, commitMs: 1, createMs: 1 };
    if (op === 'direct-restore' || op === 'direct-prefetch')
      return receive(args);
    if (op === 'direct-apply') return null;
    if (op === 'remove') return;
    throw Error(op);
  });
  (runtime as any).peers.set('a', {
    status,
    last: Date.now(),
    link: { rpc, upload },
  });
  Object.assign(s, {
    remote,
    pinReaders: new Map(),
    config: {
      defaults: { defaultTtlSeconds: 60 },
      snapshots: { s3: { directWorkerDownload: enabled } },
    },
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    runtime,
    resourceUsage: { assertMemoryAvailable: jest.fn() },
    imageService: { isUsable: jest.fn().mockResolvedValue(false) },
    snapshotRepo: {
      findOne: lookup,
      updateOne: jest.fn().mockResolvedValue(true),
    },
    sandboxRepo: sandboxes,
    registry: { register: jest.fn(), remove: jest.fn() },
    runStartCommand: jest.fn(),
  });
  const run = (linked = false) => s.restore(doc.snapshotId, { linked }, {});
  return { runtime, run, receive, remote, doc, lookup, rpc, upload, updated };
}
it('negotiates on demand, keeps the URL out of create and persisted data, and seals the cache', async () => {
  const x = setup(1, 'stage');
  const r = await x.run();
  expect(x.receive).toHaveBeenCalledTimes(1);
  expect(x.remote.acquire).not.toHaveBeenCalled();
  expect(x.upload).not.toHaveBeenCalled();
  expect(r.sandbox.metadata.restoreTiming).toMatchObject({
    transport: 'worker-s3',
    workerDownloadMs: 20,
    workerDownloadBytes: 123,
    cache: 'built',
  });
  expect(JSON.stringify(x.updated.mock.calls)).not.toContain('ephemeral-grant');
  expect(
    JSON.stringify(x.rpc.mock.calls.find((c) => c[0] === 'create')),
  ).not.toContain('ephemeral-grant');
});
it('does not request a grant on hit', async () => {
  const x = setup(1, 'hit');
  await x.run();
  expect(x.remote.withSignedRead).not.toHaveBeenCalled();
  expect(x.remote.acquire).not.toHaveBeenCalled();
});
it.each([
  [0, true],
  [1, false],
] as const)(
  'retains the previous flow with capability %i and opt-in %s',
  async (v, enabled) => {
    const x = setup(v, undefined, enabled);
    await x.run();
    expect(x.remote.withSignedRead).not.toHaveBeenCalled();
    expect(x.remote.acquire).toHaveBeenCalledTimes(1);
    expect(
      x.rpc.mock.calls.find((c) => c[0] === 'create')![1],
    ).not.toHaveProperty('directObject');
  },
);
it('renews once for a linked owner and rechecks the committed version each time', async () => {
  const x = setup();
  x.receive.mockResolvedValueOnce({ expired: true });
  await x.run(true);
  expect(x.remote.withSignedRead).toHaveBeenCalledTimes(2);
  for (const call of x.lookup.mock.calls.slice(-2))
    expect(call[0]).toMatchObject({
      ownerSandboxId: expect.any(String),
      persistVersion: 5,
      'remoteArtifact.key': 'immutable',
    });
});
it('does not renew after the committed generation changes', async () => {
  const x = setup();
  x.receive.mockImplementationOnce(() => {
    x.lookup.mockResolvedValue(null);
    return { expired: true };
  });
  await expect(x.run()).rejects.toThrow('generation changed');
  expect(x.remote.withSignedRead).toHaveBeenCalledTimes(1);
  expect(x.remote.acquire).not.toHaveBeenCalled();
});
it('removes a failed allocation without retransmitting the object through the controller', async () => {
  const x = setup();
  x.receive.mockRejectedValueOnce(Error('verification failed'));
  await expect(x.run()).rejects.toThrow();
  expect(x.remote.acquire).not.toHaveBeenCalled();
  expect(x.rpc.mock.calls.some((c) => c[0] === 'remove')).toBe(true);
});
it('preserves local pins without a signed read', async () => {
  const x = setup();
  x.doc.remoteArtifact = {
    ...blob,
    pin: { workerId: 'a', volume: '0'.repeat(32) },
  } as any;
  const pinned = jest
    .spyOn(x.runtime, 'readPinned')
    .mockResolvedValue({ path: __filename, release: async () => {} });
  await x.run();
  expect(pinned).toHaveBeenCalledTimes(1);
  expect(x.remote.withSignedRead).not.toHaveBeenCalled();
  expect(
    x.rpc.mock.calls.find((c) => c[0] === 'create')?.[1],
  ).not.toHaveProperty('directObject');
});

it('starts exactly one signed GET while create is still pending and keeps it off the wire on a hit', async () => {
  const x = setup(1, 'stage', true, true);
  const rpc = x.rpc.getMockImplementation()!;
  let allow!: () => void;
  const created = new Promise<void>((r) => {
    allow = r;
  });
  let started!: () => void;
  const issued = new Promise<void>((r) => {
    started = r;
  });
  x.rpc.mockImplementation(async (op, args, miss) => {
    if (op === 'create') {
      miss();
      miss();
      await created;
    }
    if (op === 'direct-prefetch') started();
    return rpc(op, args, miss);
  });
  const running = x.run(true);
  try {
    await issued;
    expect(x.remote.withSignedRead).toHaveBeenCalledTimes(1);
    expect(x.rpc.mock.calls.some((c) => c[0] === 'direct-apply')).toBe(false);
  } finally {
    allow();
  }
  const result = await running;
  expect(result.sandbox.metadata.restoreTiming).toMatchObject({
    workerOverlapMs: 0,
    workerDownloadBytes: 123,
  });
  const calls = Object.fromEntries(x.rpc.mock.calls.map(([op, p]) => [op, p]));
  expect(calls['direct-apply'].reservation).toBe(
    calls.create.directReservation,
  );
  expect(calls['direct-prefetch'].reservation).toBe(
    calls.create.directReservation,
  );
  expect(calls['direct-apply']).not.toHaveProperty('url');
  expect(calls.create).not.toHaveProperty('url');
  expect(x.remote.acquire).not.toHaveBeenCalled();
  const hit = setup(1, 'hit', true, true);
  await hit.run();
  expect(hit.remote.withSignedRead).not.toHaveBeenCalled();
  expect(hit.receive).not.toHaveBeenCalled();
});
it('handles a missing informational header after a confirmed miss', async () => {
  const x = setup(1, 'stage', true, true);
  const rpc = x.rpc.getMockImplementation()!;
  x.rpc.mockImplementation((op, args) => rpc(op, args));
  await x.run();
  expect(x.receive).toHaveBeenCalledTimes(1);
  expect(x.remote.acquire).not.toHaveBeenCalled();
});
it('does not retry a rejected early GET through the controller', async () => {
  const x = setup(1, 'stage', true, true);
  x.receive.mockRejectedValueOnce(Error('failed verification'));
  await expect(x.run()).rejects.toThrow('failed verification');
  expect(x.remote.acquire).not.toHaveBeenCalled();
  expect(x.rpc.mock.calls.some((c) => c[0] === 'remove')).toBe(true);
});
it('uses a fresh, serial grant if the cached image commit failed', async () => {
  const x = setup(1, 'stage', true, true);
  const rpc = x.rpc.getMockImplementation()!;
  x.rpc.mockImplementation((op, args, miss) =>
    op === 'finish-restore'
      ? { built: false, commitMs: 0, createMs: 0 }
      : op === 'exec'
        ? { stdout: '0' }
        : rpc(op, args, miss),
  );
  await x.run();
  expect(x.receive).toHaveBeenCalledTimes(2);
  expect(x.rpc.mock.calls.filter((c) => c[0] === 'direct-apply')).toHaveLength(
    1,
  );
  expect(
    x.rpc.mock.calls.filter((c) => c[0] === 'direct-restore'),
  ).toHaveLength(1);
});

it('grants the full TTL at registration even after a slow cold restore', async () => {
  const x = setup();
  const start = Date.now();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
  try {
    x.receive.mockImplementationOnce(async () => {
      clock.mockReturnValue(start + 76_000);
      return ok;
    });
    await x.run();
    const running = x.updated.mock.calls.find(([, u]) => u.$set.status === 'running');
    expect(running?.[1].$set.expiresAt).toEqual(new Date(start + 136_000));
  } finally {
    clock.mockRestore();
  }
});
