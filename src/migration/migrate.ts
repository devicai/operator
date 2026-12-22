import { mongo } from 'mongoose';
import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import type { S3Config } from '../config/config.types';
import {
  RemoteSnapshots,
  type RemoteArtifact,
} from '../snapshots/remote-snapshots';
import {
  check,
  filename,
  fingerprint,
  type Options,
  project,
  readCatalog,
  type Row,
  validateRemote,
} from './catalog';
import { identityOf, inspectArchive } from './archive';

interface Request extends Options {
  source: mongo.Db;
  target: mongo.Db;
  s3: S3Config;
  directory: string;
  action: 'plan' | 'stage' | 'apply';
  expected?: string;
}

const receipts = 'operator_migration';
const incoming = 'operator_incoming_snapshots';

async function sync(path: string) {
  const fd = await open(path, 'r');
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}

export async function migrate(r: Request) {
  const forward = r.direction === 'to-s3';
  check(
    r.source.databaseName !== r.target.databaseName &&
      !['config', 'local', 'admin'].includes(r.target.databaseName),
    'Use a distinct new target database',
  );
  check(
    r.s3.enabled &&
      r.s3.bucket &&
      r.s3.prefix === r.prefix &&
      r.prefix.split('/').every((part) => /^[a-zA-Z0-9_-]+$/.test(part)),
    'Use a dedicated S3 prefix',
  );
  check(
    isAbsolute(r.directory) &&
      isAbsolute(r.runtimeDir) &&
      resolve(r.runtimeDir) !== '/',
    'Use absolute snapshot directories',
  );
  check(forward || r.action !== 'stage', 'Staging is only for uploads');
  const collections = await r.target
    .listCollections({}, { nameOnly: true })
    .toArray();
  check(
    collections.every((x) => x.name === receipts),
    'Destination must be unused',
  );
  const directory = forward
    ? await realpath(r.directory)
    : resolve(r.directory);
  const scope = fingerprint({
    format: 1,
    source: r.source.databaseName,
    target: r.target.databaseName,
    direction: r.direction,
    directory,
    runtimeDir: r.runtimeDir,
    bucket: r.s3.bucket,
    prefix: r.prefix,
    region: r.s3.region,
    endpoint: r.s3.endpoint,
    pins: r.pins,
  });
  const ledger = r.target.collection<{
    _id: string;
    scope: string;
    artifact?: RemoteArtifact;
  }>(receipts);
  if (collections.length) {
    check(
      (await ledger.findOne({ _id: 'scope' }))?.scope === scope,
      'Different migration owns destination',
    );
  }
  const catalog = await readCatalog(r.source, r);
  const files = new Map<string, { identity: string; sha256: string }>();
  if (forward) {
    for (const doc of catalog.snapshots) {
      const file = join(directory, basename(doc.snapshotPath));
      check(!files.has(file), 'Shared source path');
      files.set(file, await inspectArchive(file, doc));
    }
  }
  const plan = fingerprint({ scope, catalog: catalog.hash, files: [...files] });
  const result = {
    plan,
    count: catalog.snapshots.length,
    skipped: r.skipFailed,
    bytes: catalog.snapshots.reduce((n, d) => n + d.sizeBytes, 0),
    uploaded: 0,
    reused: 0,
    restored: 0,
    published: false,
  };
  if (r.action === 'plan') return result;
  check(
    (r.action === 'apply' || r.action === 'stage') && r.expected === plan,
    'Stale or incorrect plan',
  );
  if (!collections.length) await ledger.insertOne({ _id: 'scope', scope });
  // Only a never-published destination may reuse its private upload receipts.
  // Never reuse keys belonging to a running service or another target.
  if (!forward) await mkdir(directory, { mode: 0o700 });
  const scratch = await mkdtemp(join(tmpdir(), 'operator-snapshots-'));
  const storage = new RemoteSnapshots(r.s3, scratch);
  const staged: Row[] = [];
  const manifest: Row[] = [];
  try {
    for (const doc of catalog.snapshots) {
      let artifact: RemoteArtifact;
      if (forward) {
        const path = join(directory, basename(doc.snapshotPath));
        const source = files.get(path)!;
        const key = fingerprint({
          id: doc.snapshotId,
          version: doc.persistVersion,
          sha256: source.sha256,
        });
        const cached = await ledger.findOne({ _id: key, scope });
        if (cached) {
          validateRemote(doc, r.prefix, cached.artifact);
          artifact = cached.artifact;
          check(artifact.sha256 === source.sha256, 'Invalid upload receipt');
          await storage.verify(artifact);
          result.reused++;
        } else {
          const copy = join(scratch, 'upload');
          const checked = await inspectArchive(path, doc, copy);
          check(
            checked.identity === source.identity &&
              checked.sha256 === source.sha256,
            'Source changed',
          );
          artifact = await storage.upload(doc.snapshotId, copy);
          await rm(copy);
          check(
            artifact.sha256 === source.sha256 &&
              artifact.size === doc.sizeBytes,
            'Upload mismatch',
          );
          await storage.verify(artifact);
          await ledger.insertOne({ _id: key, scope, artifact });
          result.uploaded++;
        }
      } else {
        artifact = doc.remoteArtifact;
        const lease = await storage.acquire(artifact);
        try {
          const output = join(directory, filename(doc));
          await copyFile(lease.path, output, constants.COPYFILE_EXCL);
          await sync(output);
          const verified = await inspectArchive(output, doc);
          check(artifact.sha256 === verified.sha256, 'Restored bytes differ');
          files.set(output, verified);
          result.restored++;
        } finally {
          await lease.release();
        }
      }
      const projected = project(doc, r, artifact);
      staged.push(projected);
      manifest.push({
        _id: 'generation:' + doc.snapshotId,
        plan,
        scope,
        artifact,
        baseId: r.pins[doc.image],
        logicalVersion: doc.persistVersion ?? null,
        archiveVersion: doc.tarballVersion ?? null,
        sourceBson: fingerprint(doc),
        targetBson: fingerprint(projected),
      });
    }
    if (!forward) await sync(directory);
    if (r.action === 'apply') {
      // createCollection is exclusive. A crash leaves an unpublished staging
      // collection and never authorizes replacing a live snapshots collection.
      const target = await r.target.createCollection(incoming);
      await target.createIndex({ snapshotId: 1 }, { unique: true });
      await target.createIndex({ slug: 1 }, { unique: true, sparse: true });
      await target.insertMany(staged);
      await r.target.collection(receipts).insertMany(manifest);
      const reread = await target.find({}).sort({ _id: 1 }).toArray();
      check(
        fingerprint({ rows: reread.map(fingerprint) }) ===
          fingerprint({ rows: staged.map(fingerprint) }),
        'Staged catalog verification failed',
      );
    }
    for (const [file, info] of files)
      check(
        (await identityOf(file)) === info.identity,
        'Archive changed before publication',
      );
    check(
      (await readCatalog(r.source, r)).hash === catalog.hash,
      'Catalog changed before publication',
    );
    if (r.action === 'apply') {
      const names = await r.target
        .listCollections({}, { nameOnly: true })
        .toArray();
      check(
        names.every((x) => [receipts, incoming].includes(x.name)),
        'Destination changed',
      );
      await r.target
        .collection(incoming)
        .rename('snapshots', { dropTarget: false });
      result.published = true;
    }
    return result;
  } finally {
    storage.close();
    await rm(scratch, { recursive: true, force: true });
  }
}
