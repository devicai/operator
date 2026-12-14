// Executable design example. Reservation and lease fencing remain transactional
// control-plane responsibilities, outside this pure ranking step.
import test from 'node:test';
import assert from 'node:assert/strict';

export function chooseWorker(workers, job) {
  const { storage, need, cacheKey } = job;
  const eligible = workers.filter(
    (w) =>
      w.ready &&
      !w.draining &&
      w.heartbeatAgeMs < 15000 &&
      w.pool === job.pool &&
      w.platform === job.platform &&
      job.requires.every((feature) => w.features.includes(feature)) &&
      (storage.mode === 'local'
        ? w.id === storage.worker &&
          w.volume === storage.volume &&
          w.local.has(storage.digest)
        : storage.mode === 's3' && w.buckets.includes(storage.bucket)) &&
      Object.keys(need).every(
        (k) => w.limit[k] > 0 && w.used[k] + need[k] <= w.limit[k],
      ),
  );
  const score = (w) =>
    Math.max(
      ...Object.keys(need).map((k) => (w.used[k] + need[k]) / w.limit[k]),
    ) - (w.verified.has(cacheKey) ? 0.05 : 0);
  return (
    eligible.sort((a, b) => score(a) - score(b) || a.id.localeCompare(b.id))[0]
      ?.id ?? null
  );
}

const worker = (id) => ({
  id,
  pool: 'private',
  platform: 'linux/arm64',
  ready: true,
  draining: false,
  heartbeatAgeMs: 1000,
  features: ['docker', 'firewall'],
  buckets: ['remote'],
  limit: { cpu: 8, ram: 16384, disk: 32768, slots: 10 },
  used: { cpu: 2, ram: 1024, disk: 4096, slots: 1 },
  volume: 'vol-' + id,
  local: new Set(['digest']),
  verified: new Set(),
});
const job = {
  pool: 'private',
  platform: 'linux/arm64',
  requires: ['docker', 'firewall'],
  need: { cpu: 2, ram: 2048, disk: 4096, slots: 1 },
  cacheKey: 'tenant/snapshot/version/digest/platform',
  storage: { mode: 's3', bucket: 'remote' },
};
const pinned = {
  ...job,
  storage: { mode: 'local', worker: 'A', volume: 'vol-A', digest: 'digest' },
};

test('portable placement considers load, locality and capacity', () => {
  const a = worker('A'),
    b = worker('B');
  b.verified.add(job.cacheKey);
  assert.equal(chooseWorker([a, b], job), 'B');
  b.used.cpu = 5;
  assert.equal(chooseWorker([a, b], job), 'A');
  a.used.disk = 30000;
  assert.equal(chooseWorker([a, b], job), 'B');
  b.used.ram = 16000;
  assert.equal(chooseWorker([a, b], job), null);
});

test('pinning requires the exact worker, volume and local artifact', () => {
  const a = worker('A'),
    b = worker('B');
  b.verified.add(job.cacheKey);
  assert.equal(chooseWorker([b, a], pinned), 'A');
  for (const patch of [
    { volume: 'replacement' },
    { local: new Set() },
    { ready: false },
    { draining: true },
    { heartbeatAgeMs: 15001 },
  ]) {
    assert.equal(chooseWorker([b, { ...a, ...patch }], pinned), null);
  }
});

test('a cache never relaxes trust, platform or runtime constraints', () => {
  const a = worker('A');
  a.verified.add(job.cacheKey);
  for (const patch of [
    { pool: 'other' },
    { platform: 'linux/amd64' },
    { features: ['docker'] },
    { buckets: [] },
  ]) {
    assert.equal(chooseWorker([{ ...a, ...patch }], job), null);
  }
});
