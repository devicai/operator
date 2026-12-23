import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gzipSync, zstdCompressSync } from 'node:zlib';
import { pack } from 'tar-stream';
import { buffer } from 'node:stream/consumers';
import { validate, project, fingerprint, type Options } from './catalog';
import { inspectArchive } from './archive';
import { SnapshotsService } from '../snapshots/snapshots.service';

const options: Options = {
  direction: 'to-s3',
  skipFailed: 0,
  prefix: 'round1',
  pins: { 'node:24': 'sha256:' + 'c'.repeat(64) },
  runtimeDir: '/new',
};
const doc = {
  snapshotId: 'legacy',
  image: 'node:24',
  status: 'ready',
  workdir: '/workspace',
  snapshotPath: '/old/legacy.tar.gz',
  sizeBytes: 123,
  metadata: { deletes: [], currentCwd: '/workspace/subdir' },
  ingressAccess: 'signed',
  extension: { created: new Date(0) },
  slug: 'existing',
  networkPolicy: 'deny-all',
};
const artifact = {
  key: 'round1/legacy/instance',
  sha256: 'a'.repeat(64),
  size: 123,
};

it.each([
  { status: 'creating' },
  { saveStage: 'tarball' },
  { imageState: 'building' },
  { pendingSave: {} },
  { savingSandboxId: 'busy' },
  { archiveAttempt: 'busy' },
  { archiveState: 'retrying' },
  { archiveState: 'recovery_required' },
  { persistVersion: 3, tarballVersion: 2 },
  { persistVersion: 1, imageSourceVersion: 2 },
  { lastSaveMethod: 'commit' },
  { metadata: { lastSaveError: 'failed' } },
  { snapshotId: '../parent' },
  { snapshotPath: '/old/../legacy.tar.gz' },
  { snapshotPath: '/old/not-this.tar.gz' },
  { remoteArtifact: artifact },
  { metadata: { deletes: ['/etc/hosts'] } },
  { metadata: { deletes: ['/../dir'] } },
  { image: 'unpinned' },
  { sizeBytes: -1 },
  { compression: 'zstd' },
])('blocks invalid sources %j', (patch) => {
  expect(() => validate({ ...doc, ...patch }, options)).toThrow();
});

it('preserves implicit legacy versions, typed metadata and access policy on both legs', () => {
  const local = {
    ...doc,
    ownerSandboxId: 'expired',
    imageRef: 'cache',
    previousLocal: { path: '/stale' },
  };
  validate(local, options);
  const remote = project(local, options, artifact);
  const reverse: Options = { ...options, direction: 'to-local' };
  validate(remote, reverse);
  const back = project(
    {
      ...remote,
      recoveryGeneration: { artifact },
      retiredArtifacts: [{ artifact }],
    },
    reverse,
    artifact,
  );
  expect(back).toEqual({
    ...doc,
    snapshotPath: '/new/legacy.tar.gz',
    archiveState: 'verified',
    archiveSha256: artifact.sha256,
  });
  expect(fingerprint(doc)).not.toBe(
    fingerprint({ ...doc, ingressAccess: 'public' }),
  );
  expect(local.imageRef).toBe('cache');
});

it.each([
  { key: 'other/legacy/id' },
  { key: 'round1/other/id' },
  { key: 'round1/legacy/../id' },
  { pin: { workerId: 'host' } },
  { size: 99 },
  { sha256: 'broken' },
])('rejects invalid remote identity %j', (patch) => {
  expect(() =>
    validate(
      { ...doc, remoteArtifact: { ...artifact, ...patch } },
      { ...options, direction: 'to-local' },
    ),
  ).toThrow();
});

it('rejects worker placement before opening the sandbox when S3 is required', async () => {
  const service = Object.assign(Object.create(SnapshotsService.prototype), {
    config: { snapshots: { s3: { requireRemote: true } } },
    findSandbox: jest.fn(),
  });
  await expect(service.create({ storage: 'local' }, {})).rejects.toThrow(
    'requires S3',
  );
  expect(service.findSandbox).not.toHaveBeenCalled();
});

async function tar(name: string) {
  const p = pack();
  p.entry({ name }, Buffer.from('ok'));
  p.finalize();
  return buffer(p);
}

it.each(['gzip', 'zstd'])(
  'reads an entire %s archive and detects corruption, missing trailers and symlinks',
  async (compression) => {
    const dir = await mkdtemp(join(tmpdir(), 'operator-archive-'));
    const path = join(dir, 'in');
    const encode = (b: Buffer) =>
      compression === 'gzip' ? gzipSync(b) : zstdCompressSync(b);
    try {
      const raw = await tar('workspace/ok');
      const good = encode(raw);
      const input = { compression, sizeBytes: good.length };
      await writeFile(path, good);
      const digest = await inspectArchive(path, input, join(dir, 'copy'));
      expect((await inspectArchive(join(dir, 'copy'), input)).sha256).toBe(
        digest.sha256,
      );
      await expect(
        inspectArchive(path, { ...input, archiveSha256: 'wrong' }),
      ).rejects.toThrow();
      await symlink(path, join(dir, 'link'));
      await expect(inspectArchive(join(dir, 'link'), input)).rejects.toThrow();
      for (const bad of [
        good.subarray(0, good.length - 8),
        encode(raw.subarray(0, 1024)),
        encode(await tar('../escape')),
      ]) {
        await writeFile(path, bad);
        await expect(
          inspectArchive(path, { compression, sizeBytes: bad.length }),
        ).rejects.toThrow();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it('accepts a still-current repaired file for the same ID only', () => {
  const saved = { ...doc, persistVersion: 105, tarballVersion: 105 };
  validate(
    { ...saved, snapshotPath: '/old/legacy-recovered-102-copy.tar.gz' },
    options,
  );
  expect(() =>
    validate(
      { ...saved, snapshotPath: '/old/another-recovered-102-copy.tar.gz' },
      options,
    ),
  ).toThrow();
  expect(() =>
    validate(
      { ...saved, snapshotPath: '/old/legacy-recovered-102-copy.tar.zst' },
      options,
    ),
  ).toThrow();
});
