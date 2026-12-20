import { restoreKey, RestoreCache } from './restore-cache';
import { empty, rank } from './placement';

const artifact = { key: 'objects/1', size: 50, sha256: 'a'.repeat(64) };
const snapshot = {
  snapshotId: 'a',
  workdir: '/work',
  image: 'node:24',
  remoteArtifact: artifact,
};
const key = restoreKey(snapshot)!;
const base = 'sha256:' + '1'.repeat(64);
const owner = 'a.' + '2'.repeat(32);

it('keys a single admitted version, including archive and delete replay semantics', () => {
  expect(key).toMatch(/^[a-f0-9]{64}$/);
  for (const patch of [
    { snapshotId: 'b' },
    { persistVersion: 1 },
    { scope: 'full' },
    { compression: 'zstd' },
    { workdir: '/other' },
    { image: 'node:22' },
    { metadata: { deletes: ['/f'] } },
    { remoteArtifact: { ...artifact, sha256: 'b'.repeat(64) } },
  ])
    expect(restoreKey({ ...snapshot, ...patch })).not.toBe(key);
  expect(
    restoreKey({
      ...snapshot,
      remoteArtifact: { ...artifact, pin: { workerId: 'a', volume: 'local' } },
    }),
  ).toBeUndefined();
  expect(restoreKey({ ...snapshot, browserEnabled: true })).toBeUndefined();
  expect(
    restoreKey({ ...snapshot, remoteArtifact: undefined }),
  ).toBeUndefined();
});

it('prefers a warm eligible worker without overriding pins, drain, or resources', () => {
  const capacity = { cpus: 4, slots: 4, memoryMib: 2048, diskMib: 4096 };
  const need = { cpus: 1, slots: 1, memoryMib: 256, diskMib: 512 };
  const a = {
    id: 'a',
    volume: 'v',
    incarnation: '1',
    platform: 'linux/x64',
    pool: 'default',
    draining: false,
    capacity,
    used: empty(),
    freeDiskMib: 4096,
  };
  const b = { ...a, id: 'b', cacheKeys: [key], used: { ...need } };
  const config = {
    workers: ['a', 'b'],
    platform: a.platform,
    pool: a.pool,
  } as any;
  expect(rank(config, [a, b], need)?.id).toBe('a');
  expect(rank(config, [a, b], need, undefined, key)?.id).toBe('b');
  expect(
    rank(config, [a, b], need, { workerId: 'a', volume: 'v' }, key)?.id,
  ).toBe('a');
  for (const patch of [
    { draining: true },
    { freeDiskMib: 1 },
    { used: capacity },
    { platform: 'different' },
    { pool: 'different' },
  ])
    expect(
      rank(config, [a, { ...b, ...patch }], need, undefined, key)?.id,
    ).toBe('a');
});

function fixture(maxEntries = 2, maxMib = 5) {
  const rows = new Map<string, any>();
  const docker = {
    listImages: async () => [...rows.values()],
    getImage: (id: string) => ({
      inspect: async () => {
        const row =
          rows.get(id) ??
          [...rows.values()].find((x) => x.RepoTags.includes(id));
        if (!row) throw Object.assign(Error(), { statusCode: 404 });
        return row;
      },
      remove: async () => {
        if (rows.get(id)?.busy)
          throw Object.assign(Error(), { statusCode: 409 });
        rows.delete(id);
      },
    }),
  };
  let count = 0;
  const runtime = {
    commitImage: async (_name: string, ref: string, { labels }: any) => {
      const Id = 'image-' + ++count;
      rows.set(Id, {
        Id,
        Created: count,
        Config: { Labels: labels },
        Size: 1048576,
        RepoTags: [ref],
      });
    },
    removeImage: jest.fn(),
  };
  const make = () =>
    new RestoreCache(docker as any, runtime as any, owner, {
      maxEntries,
      maxMib,
    });
  return { rows, make, cache: make() };
}
it('recovers owned images and ignores pruning, tag changes and different base IDs', async () => {
  const { cache, make, rows } = fixture();
  const id = await cache.seal('stage', key, base);
  const cold = make();
  await cold.init();
  expect(await cold.lookup(key, base)).toBe(id);
  expect(await cold.lookup(key, 'changed')).toBeUndefined();
  rows.get(id!)!.Config.Labels['operator.restore.owner'] = 'different';
  expect(await cold.lookup(key, base)).toBeUndefined();
  rows.clear();
  expect(await cache.lookup(key, base)).toBeUndefined();
  expect(cache.keys()).toEqual([]);
});
it('limits bytes and count, evicts least recently used images and respects in-use layers', async () => {
  for (const cache of [fixture(2, 50).cache, fixture(10, 2).cache]) {
    const other = 'b'.repeat(64),
      next = 'c'.repeat(64);
    const a = await cache.seal('a', key, base);
    await cache.seal('b', other, base);
    expect(await cache.lookup(key, base)).toBe(a);
    await cache.seal('c', next, base);
    expect(cache.keys()).toEqual([key, next]);
  }
  const { rows, cache } = fixture(1);
  const id = await cache.seal('a', key, base);
  rows.get(id!)!.busy = true;
  expect(await cache.seal('b', 'f'.repeat(64), base)).toBeUndefined();
  expect(cache.keys()).toEqual([key]);
});
it('withdraws failed images and never forces removal of a busy or foreign image', async () => {
  for (const kind of ['free', 'busy', 'foreign']) {
    const { cache, rows } = fixture();
    const id = (await cache.seal('stage', key, base))!;
    if (kind === 'busy') rows.get(id).busy = true;
    if (kind === 'foreign')
      rows.get(id).Config.Labels['operator.restore.owner'] = 'other';
    await cache.invalidate(id);
    expect(cache.keys()).toEqual([]);
    expect(await cache.lookup(key, base)).toBeUndefined();
    expect(rows.has(id)).toBe(kind !== 'free');
  }
});

it('protects earlier prewarm targets and reconciles an external image prune', async () => {
  const { cache, rows } = fixture(4, 1);
  await cache.seal('first', key, base);
  expect(
    await cache.seal('second', 'b'.repeat(64), base, new Set([key])),
  ).toBeUndefined();
  expect(cache.keys()).toEqual([key]);
  rows.clear();
  await cache.refresh();
  expect(cache.keys()).toEqual([]);
});
