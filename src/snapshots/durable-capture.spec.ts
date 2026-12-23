import { mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashFile } from '../cluster/volume';
import { SnapshotImageService } from './snapshot-image.service';
import { SnapshotsService } from './snapshots.service';

const lag = {
  _id: 'id',
  snapshotId: 'fixture',
  imageRef: 'cache:fixture',
  imageState: 'ready',
  imageSourceVersion: 30,
  persistVersion: 30,
  tarballVersion: 26,
  saveState: 'idle',
  status: 'ready',
  ownerSandboxId: 'owner',
  imageGeneration: 4,
};
const config = {
  snapshots: { imageCache: { enabled: true, maxTotalBytes: 1 } },
};
function service(repo: any, runtime: any) {
  return new SnapshotImageService(repo, config as any, {
    commitImage: jest.fn(),
    imageExists: async () => true,
    ...runtime,
  });
}

it('keeps the only current copy even when the version changed during eviction', async () => {
  const repo = {
    find: async () => ({ data: [{ ...lag, tarballVersion: 30 }] }),
    findOne: async () => lag,
  };
  const removeImage = jest.fn().mockResolvedValue(true);
  const svc = service(repo, {
    removeImage,
    listSnapshotImages: async () => [
      {
        id: 'id',
        ref: lag.imageRef,
        tag: 'fixture',
        uniqueSizeBytes: 100,
        inUse: false,
      },
    ],
  });
  await svc.enforceCap();
  expect(removeImage).not.toHaveBeenCalled();
});
it('resumes outstanding exports and coalesces overlapping versions to the newest', async () => {
  const repo = {
    async *outstandingArchives() {
      yield lag;
    },
  };
  const svc = service(repo, {});
  const versions: number[] = [];
  let finish!: () => void;
  const wait = new Promise<void>((r) => (finish = r));
  svc.registerTarballRefresher(async (d) => {
    versions.push(d.persistVersion!);
    await wait;
    return { ...d, tarballVersion: d.persistVersion } as any;
  });
  const pending = svc.reconcileArchives();
  await new Promise((resolve) => setImmediate(resolve));
  for (const version of [31, 33, 32])
    await svc.consolidate({ ...lag, persistVersion: version } as any);
  finish();
  await pending;
  expect(versions).toEqual([30, 33]);
});
describe('generation publication', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'operator-publication-'));
  });
  afterEach(async () => rm(dir, { recursive: true, force: true }));
  it.each([
    'owner', 'owner-again', 'saving', 'writer', 'version', 'digest', 'remote', 'attempt', 'stage',
  ])('rechecks the sealed generation across a change of %s', async (mode) => {
    const original = join(dir, 'old.tar.gz');
    await writeFile(original, 'original');
    const before = { ...lag, snapshotPath: original, imageDigest: 'sha256:' + 'a'.repeat(64) };
    const doc: any = { ...before };
    const matches = (filter: any) => Object.entries(filter).every(([key, value]) => {
      if (key === 'saveState') return doc[key] !== (value as any).$ne;
      return (doc[key] ?? null) === value;
    });
    const repo = {
      updateOne: async (filter: any, change: any) => {
        if (!matches(filter)) return null;
        Object.assign(doc, change.$set);
        for (const k of Object.keys(change.$unset ?? {})) delete doc[k];
        return { ...doc };
      },
      findOne: async (filter: any) => {
        if (!matches(filter)) return null;
        const observed = { ...doc };
        if (mode === 'owner-again') doc.ownerSandboxId = 'third';
        return observed;
      },
    };
    const captureFilesystem = jest.fn(async (source, _opts, dest, attempt) => {
      expect(source.expectedId).toBe(before.imageDigest);
      await writeFile(dest, 'sealed');
      attempt.stored = await hashFile(dest);
      doc.ownerSandboxId = 'next';
      if (mode === 'saving') doc.saveState = 'saving';
      if (mode === 'writer') doc.savingSandboxId = 'next';
      if (mode === 'version') doc.persistVersion++;
      if (mode === 'digest') doc.imageDigest = 'sha256:' + 'b'.repeat(64);
      if (mode === 'remote') doc.remoteArtifact = { key: 'other' };
      if (mode === 'attempt') doc.archiveAttempt = 'other';
      return { changed: 1, excluded: 0, deletes: [] };
    });
    if (mode === 'stage') Object.assign(doc, { saveState: 'saving', saveStage: 'committing' });
    const svc = Object.assign(Object.create(SnapshotsService.prototype), {
      config, runtime: { captureFilesystem }, snapshotRepo: repo, logger: { warn: jest.fn() },
    });
    const result = await svc.refreshTarballFromImage(before);
    expect(await readFile(original, 'utf8')).toBe('original');
    if (mode === 'owner') {
      expect(result).toMatchObject({
        ownerSandboxId: 'next', tarballVersion: 30, archiveState: 'verified', archiveFailures: 0,
      });
      expect(await readFile(result.snapshotPath, 'utf8')).toBe('sealed');
    } else {
      expect(result).toBeNull();
      expect(doc.snapshotPath).toBe(original);
      expect(doc.tarballVersion).toBe(26);
      expect(await readdir(dir)).toEqual(['old.tar.gz']);
      if (mode === 'stage') {
        expect(doc.saveStage).toBe('committing');
        expect(captureFilesystem).not.toHaveBeenCalled();
      }
    }
  });

  it.each(['ok', 'new-writer', 'corrupt', 'failed'] as const)(
    'handles %s without overwriting the old archive',
    async (mode) => {
      const original = join(dir, 'old.tar.gz');
      await writeFile(original, 'original');
      const doc: any = { ...lag, snapshotPath: original, archiveFailures: 2 };
      const repo = {
        updateOne: jest.fn(async (cond, change) => {
          for (const [k, v] of Object.entries(cond)) {
            if (k === 'saveState') continue;
            if ((doc[k] ?? null) !== v) return null;
          }
          Object.assign(doc, change.$set);
          for (const k of Object.keys(change.$unset ?? {})) delete doc[k];
          return { ...doc };
        }),
      };
      const svc: any = Object.create(SnapshotsService.prototype);
      const captureFilesystem = async (
        _s: any,
        _o: any,
        dest: string,
        attempt: any,
      ) => {
        if (mode === 'failed') throw Error('capture failed');
        await writeFile(dest, 'archive');
        attempt.stored = await hashFile(dest);
        if (mode === 'corrupt') await writeFile(dest, 'changed');
        if (mode === 'new-writer') doc.ownerSandboxId = 'next';
        return { changed: 1, excluded: 0, deletes: [] };
      };
      Object.assign(svc, {
        config,
        runtime: { captureFilesystem },
        snapshotRepo: repo,
        logger: { warn: jest.fn() },
      });
      const result = await svc.refreshTarballFromImage({ ...doc });
      expect(await readFile(original, 'utf8')).toEqual('original');
      if (mode === 'ok') {
        expect(result.tarballVersion).toBe(30);
        expect(result.archiveState).toBe('verified');
        expect(await readFile(doc.snapshotPath, 'utf8')).toBe('archive');
      } else {
        expect(result).toBeNull();
        expect(doc.archiveState).toBe('recovery_required');
        expect(doc.archiveRetryAt).toBeInstanceOf(Date);
        expect(doc.tarballVersion).toBe(26);
        expect(await readdir(dir)).toEqual(['old.tar.gz']);
      }
    },
  );
});

it('rejects a cache tag pointing to a different Docker image', async () => {
  const imageExists = jest.fn(async (_tag, expected) => expected === 'actual');
  const svc = service({}, { imageExists });
  expect(await svc.isUsable({ ...lag, imageDigest: 'another' } as any)).toBe(false);
  expect(imageExists).toHaveBeenCalledWith(lag.imageRef, 'another');
  expect(await svc.isUsable({ ...lag, imageDigest: 'actual' } as any)).toBe(true);
});
