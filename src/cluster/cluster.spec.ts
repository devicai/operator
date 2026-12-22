import { ControllerRuntime } from './controller';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { ModuleConfig } from '../config/config.types';
import { ControllerConfig, validateCluster } from './config';
import { empty, rank, placement, workerName, WorkerStatus } from './placement';
import { Volume } from './volume';

const tls = { ca: '/ca', key: '/key', cert: '/cert' };
const cp: ControllerConfig = {
  ...tls,
  role: 'control-plane',
  listen: '127.0.0.1',
  port: 9443,
  platform: 'linux/x64',
  workers: ['a', 'b'],
  pool: 'default',
  diskMibPerSandbox: 512,
};
const capacity = { cpus: 4, memoryMib: 2048, slots: 3, diskMib: 4096 };
const need = { cpus: 1, memoryMib: 512, diskMib: 512, slots: 1 };
const worker = (id: string): WorkerStatus => ({
  id,
  incarnation: randomUUID(),
  volume: randomUUID().replaceAll('-', ''),
  pool: cp.pool,
  platform: cp.platform,
  capacity,
  used: empty(),
  draining: false,
  freeDiskMib: 8192,
});
const config = (cluster: unknown, other = {}) =>
  ({ runtime: { type: 'docker' }, cluster, ...other }) as ModuleConfig;
const auth = { enabled: true, apiKeys: [{ key: randomUUID() }] };
const base = {
  auth,
  database: { uri: 'mongodb://localhost/test' },
  redis: { url: 'redis://localhost' },
};

it('keeps standalone opt-in free and rejects partial or unsafe roles', () => {
  expect(() => validateCluster(config(undefined))).not.toThrow();
  expect(() => validateCluster(config(cp, base))).not.toThrow();
  for (const c of [
    config({ role: 'typo' }),
    config({ ...cp, restorePolicy: 'typo' }, base),
    config({ ...cp, preferLowLatency: 'true' }, base),
    config(undefined, { snapshots: { parallelIngress: 'true' } }),
    config(cp),
    config({ ...cp, workers: ['a', 'a'] }, base),
    config(cp, { ...base, hotPool: { enabled: true } }),
    config(cp, { ...base, snapshots: { imageCache: { enabled: true } } }),
    config(
      {
        ...tls,
        role: 'worker',
        id: 'a',
        host: 'controller',
        capacity,
        volume: '/vol',
      },
      base,
    ),
  ])
    expect(() => validateCluster(c)).toThrow();
});
it('balances demand and preserves disk identity across controller restarts', () => {
  const a = worker('a'),
    b = worker('b');
  a.used = need;
  const pin = { workerId: 'a', volume: a.volume };
  expect(rank(cp, [a, b], need)).toBe(b);
  expect(rank(cp, [b, a], need, pin)).toBe(a);
  expect(placement(workerName(pin, '0123456789ab'))).toEqual(pin);
  expect(() => placement('sandbox-0123456789ab')).toThrow();
  expect(rank(cp, [b], need, pin)).toBeUndefined();
  expect(rank(cp, [worker('a'), b], need, pin)).toBeUndefined();
});
it('checks all capacity limits and refuses drained, unknown or mismatched workers', () => {
  for (const patch of [
    { pool: 'other' },
    { platform: 'other' },
    { id: 'other' },
    { draining: true },
    { freeDiskMib: 1 },
  ]) {
    expect(rank(cp, [{ ...worker('a'), ...patch }], need)).toBeUndefined();
  }
  for (const k of Object.keys(need)) {
    expect(rank(cp, [worker('a')], { ...need, [k]: 999999 })).toBeUndefined();
  }
});
it('commits immutable verified data and rejects wrong volumes, paths and partial writes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'operator-volume-'));
  try {
    const v = new Volume(root, 'a');
    const data = Buffer.from('fixture');
    const meta = {
      pin: v.pin,
      key: randomUUID(),
      size: data.length,
      sha256: createHash('sha256').update(data).digest('hex'),
    };
    await v.put(meta, Readable.from([data]));
    expect(new Volume(root, 'a').pin).toEqual(v.pin);
    expect(() => v.file({ ...meta, key: '../secrets' })).toThrow();
    expect(() =>
      v.file({ ...meta, pin: { ...meta.pin, volume: 'wrong' } }),
    ).toThrow();
    await expect(v.put(meta, Readable.from([data]))).rejects.toThrow();
    for (const sample of [
      Buffer.from('bad'),
      Buffer.from('corrupt'),
      Buffer.from('oversize'),
    ]) {
      await expect(
        v.put({ ...meta, key: randomUUID() }, Readable.from([sample])),
      ).rejects.toThrow();
    }
    expect((await readdir(root)).sort()).toEqual([
      '.operator-volume',
      meta.key,
    ]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

describe('local first placement', () => {
  const local = { ...cp, preferredWorkers: ['a'] };
  it('prefers a local fit over a warm remote, but respects remote volume pins', () => {
    const a = { ...worker('a'), used: need };
    const b = { ...worker('b'), cacheKeys: ['current'] };
    expect(rank(cp, [a, b], need, undefined, 'current')).toBe(b);
    expect(rank(local, [b, a], need, undefined, 'current')).toBe(a);
    expect(rank(local, [a, b], need)).toBe(a);
    const pin = { workerId: 'b', volume: b.volume };
    expect(rank(local, [a, b], need, pin)).toBe(b);
    expect(rank(local, [a], need, pin)).toBeUndefined();
    expect(rank(local, [b], need)).toBe(b);
  });
  it('spills on each constraint and immediately returns when capacity is free', () => {
    const a = worker('a'), b = worker('b');
    for (const k of Object.keys(capacity) as (keyof typeof capacity)[]) {
      expect(rank(local, [{ ...a, used: { ...empty(), [k]: capacity[k] } }, b], need)).toBe(b);
    }
    expect(rank(local, [{ ...a, draining: true }, b], need)).toBe(b);
    expect(rank(local, [{ ...a, freeDiskMib: 0 }, b], need)).toBe(b);
    expect(rank(local, [a, b], need)).toBe(a);
  });
  it('rejects unknown or duplicate priority identities', () => {
    expect(() => validateCluster(config(local, base))).not.toThrow();
    for (const preferredWorkers of [[], ['other'], ['a', 'a']])
      expect(() => validateCluster(config({ ...cp, preferredWorkers }, base))).toThrow();
  });
});

describe('optional restore latency tie breaker', () => {
  const policy = { ...cp, preferLowLatency: true };
  const a = { ...worker('a'), launchMs: 2000 };
  const b = { ...worker('b'), launchMs: 200 };
  it('uses latency only on equally loaded snapshot candidates', () => {
    expect(rank(cp, [a, b], need, undefined, 'v1')).toBe(a);
    expect(rank(policy, [a, b], need)).toBe(a);
    expect(rank(policy, [a, b], need, undefined, 'v1')).toBe(b);
    expect(rank(policy, [a, { ...b, used: need }], need, undefined, 'v1')).toBe(a);
    expect(rank(policy, [{ ...a, cacheKeys: ['v1'] }, b], need, undefined, 'v1')?.id).toBe('a');
    expect(rank(policy, [a, b], need, { workerId: 'a', volume: a.volume }, 'v1')).toBe(a);
    expect(rank(policy, [a, { ...b, draining: true }], need, undefined, 'v1')).toBe(a);
  });
});

it('requires explicit HTTPS storage on direct download workers and S3 on their controller', () => {
  const worker = (baseUrl: string) => config({
    ...tls, role: 'worker', host: 'controller', id: 'a', volume: '/vol',
    capacity, directS3: { baseUrl, maxMib: 256 },
  });
  expect(() => validateCluster(worker('https://objects.example/bucket/'))).not.toThrow();
  for (const url of ['http://localhost/bucket/', 'https://user@storage/', 'https://storage/no-slash', 'https://storage/bucket/?url=x']) {
    expect(() => validateCluster(worker(url))).toThrow();
  }
  const snapshots = { s3: { enabled: true, directWorkerDownload: true } };
  expect(() => validateCluster(config(cp, { ...base, snapshots }))).not.toThrow();
  expect(() => validateCluster(config(undefined, { snapshots }))).toThrow();
  expect(() => validateCluster(config(cp, { ...base, snapshots: {
    s3: { ...snapshots.s3, endpoint: 'http://localhost' },
  } }))).toThrow();
});

describe('capacity after a lifecycle change', () => {
  function cluster() {
    const controller = new ControllerRuntime(cp, 80);
    const status = {
      ...worker('a'),
      captureVersion: 2,
      capacity: { ...capacity, memoryMib: 768 },
      used: need,
    };
    const name = workerName({ workerId: 'a', volume: status.volume }, 'oldsession01');
    let running = true;
    const rpc = jest.fn(async (op: string) => {
      if (op === 'get') return running ? 'running' : 'stopped';
      if (op === 'status') return { ...status, used: running ? need : empty() };
      if (op === 'start') running = true;
      if (op === 'detach') running = false;
    });
    const peer = { status, link: { rpc }, last: Date.now() };
    (controller as any).peers.set('a', peer);
    controller.requestCapacity = jest.fn(() => false);
    return { controller, name, peer, rpc };
  }

  it('immediately reuses a detached slot without requesting additional capacity', async () => {
    const { controller, name } = cluster();
    const box = await (await controller.get(name))!.connect();
    await box.detach();
    expect(controller.workers()[0].used).toEqual(empty());
    const next = controller.plan('nextsession1', 1, 512);
    expect(next.workerId).toBe('a');
    expect(controller.requestCapacity).not.toHaveBeenCalled();
    controller.cancel(next.name);
    const resumed = await (await controller.get(name))!.start();
    expect(controller.workers()[0].used).toEqual(need);
    await resumed.detach();
    expect(controller.workers()[0].used).toEqual(empty());
  });

  it('takes a fresh reading even when a pre-stop poll is in flight', async () => {
    const { controller, name, peer, rpc } = cluster();
    const box = await (await controller.get(name))!.connect();
    let finish!: () => void;
    const wait = new Promise<void>((resolve) => (finish = resolve));
    rpc.mockImplementationOnce(async () => {
      await wait;
      return peer.status;
    });
    const previous = (controller as any).poll('a', peer);
    const stopped = box.detach();
    await Promise.resolve();
    finish();
    await Promise.all([previous, stopped]);
    expect(rpc.mock.calls.map(([op]) => op)).toEqual(['get', 'status', 'detach', 'status']);
    expect(controller.workers()[0].used).toEqual(empty());
  });

  it('retains the previous reading when the worker refuses to stop', async () => {
    const { controller, name, rpc } = cluster();
    const box = await (await controller.get(name))!.connect();
    rpc.mockRejectedValueOnce(Error('still running'));
    await expect(box.detach()).rejects.toThrow('still running');
    expect(controller.workers()[0].used).toEqual(need);
  });
});
