import { mongo } from 'mongoose';
import { createHash } from 'node:crypto';
import { basename, posix } from 'node:path';
import { isSafeDeletePath } from '../snapshots/snapshot-fs.util';
import type { RemoteArtifact } from '../snapshots/remote-snapshots';

export type Direction = 'to-s3' | 'to-local';
export type Row = mongo.Document;
export type Pins = Record<string, string>;
export interface Options {
  direction: Direction;
  prefix: string;
  pins: Pins;
  runtimeDir: string;
  skipFailed: number;
}

export class MigrationError extends Error {}
export function check(value: unknown, reason: string): asserts value {
  if (!value) throw new MigrationError(reason);
}

// Hash raw BSON so that changing an ACL, extension, nested date, or even a
// previously omitted field invalidates the plan. Never print the documents.
export function fingerprint(value: Row) {
  return createHash('sha256').update(mongo.BSON.serialize(value)).digest('hex');
}

export function filename(doc: Row) {
  return doc.snapshotId + (doc.compression === 'zstd' ? '.tar.zst' : '.tar.gz');
}

export function validate(doc: Row, opts: Options) {
  const id = doc.snapshotId;
  check(
    typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id),
    'Invalid snapshot ID',
  );
  check(
    doc.status === 'ready' &&
      (doc.saveState ?? 'idle') === 'idle' &&
      !doc.saveStage &&
      !doc.saveId &&
      !doc.savingSandboxId &&
      !doc.pendingSave &&
      !doc.savingSince &&
      !doc.archiveAttempt &&
      !doc.archiveRetryAt &&
      !doc.metadata?.lastSaveError &&
      doc.imageState !== 'building' &&
      (doc.archiveState == null || doc.archiveState === 'verified'),
    'Unsettled capture',
  );
  const version = doc.persistVersion ?? 0;
  check(
    Number.isSafeInteger(version) &&
      version >= 0 &&
      (doc.tarballVersion == null
        ? doc.lastSaveMethod !== 'commit'
        : doc.tarballVersion === version) &&
      (doc.imageSourceVersion == null || doc.imageSourceVersion <= version),
    'Version mismatch',
  );
  check(
    typeof doc.image === 'string' &&
      Object.hasOwn(opts.pins, doc.image) &&
      /^sha256:[a-f0-9]{64}$/.test(opts.pins[doc.image]),
    'Missing immutable base',
  );
  const scope = doc.scope ?? 'workdir';
  const codec = doc.compression ?? 'gzip';
  const deletes = doc.metadata?.deletes ?? [];
  check(
    Number.isSafeInteger(doc.sizeBytes) &&
      doc.sizeBytes > 0 &&
      (scope === 'full' || scope === 'workdir') &&
      (codec === 'gzip' || (codec === 'zstd' && scope === 'full')) &&
      typeof doc.workdir === 'string' &&
      posix.isAbsolute(doc.workdir) &&
      Array.isArray(deletes) &&
      deletes.every(isSafeDeletePath),
    'Invalid restore metadata',
  );
  if (opts.direction === 'to-s3') {
    check(
      !doc.remoteArtifact &&
        !doc.recoveryGeneration &&
        !doc.retiredArtifacts?.length,
      'Expected a local catalog',
    );
    const path = doc.snapshotPath;
    check(
      typeof path === 'string' &&
        posix.isAbsolute(path) &&
        posix.normalize(path) === path &&
        !path.includes('\0'),
      'Invalid source path',
    );
    const name = basename(path);
    const suffix = codec === 'gzip' ? '.tar.gz' : '.tar.zst';
    const stem = name.slice(0, -suffix.length);
    // A repaired archive can keep its original recovery filename through
    // later saves. Bind it to this snapshot, never infer a version from it.
    const repaired =
      stem.startsWith(id + '-') &&
      /^(repair|recover|verif)[a-zA-Z0-9._-]*$/.test(stem.slice(id.length + 1));
    check(
      name.endsWith(suffix) &&
        (stem === id ||
          repaired ||
          /^generation-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(
            stem,
          )),
      'Unexpected archive name',
    );
  } else {
    validateRemote(doc, opts.prefix, doc.remoteArtifact);
  }
}

export function validateRemote(
  doc: Row,
  prefix: string,
  a?: RemoteArtifact,
): asserts a is RemoteArtifact {
  const root = prefix + '/' + doc.snapshotId + '/';
  check(
    a &&
      !a.pin &&
      typeof a.key === 'string' &&
      a.key.startsWith(root) &&
      /^[a-zA-Z0-9_-]+$/.test(a.key.slice(root.length)) &&
      a.size === doc.sizeBytes &&
      /^[a-f0-9]{64}$/.test(a.sha256),
    'Invalid S3 pointer or pinned placement',
  );
}

// Never import ownership or reclamation instructions into the new installation.
// The original catalog, including recovery generations, remains untouched.
const transient = [
  'ownerSandboxId',
  'imageState',
  'imageRef',
  'imageSourceVersion',
  'imageBuiltAt',
  'imageSizeBytes',
  'imageLastUsedAt',
  'imageLayers',
  'imageGeneration',
  'imageDigest',
  'previousLocal',
  'archiveState',
  'archiveSha256',
  'archiveFailures',
  'archiveRetryAt',
  'archiveAttempt',
  'pendingSave',
  'savingSince',
  'savingSandboxId',
  'saveId',
  'lastCommittedSaveId',
  'saveStage',
  'saveStageSince',
  'remoteArtifact',
  'retiredArtifacts',
  'recoveryGeneration',
  'verifiedRestoreVersion',
];

export function project(doc: Row, opts: Options, artifact: RemoteArtifact) {
  const out: Row = {
    ...doc,
    snapshotPath: posix.join(opts.runtimeDir, filename(doc)),
  };
  for (const key of transient) delete out[key];
  if (opts.direction === 'to-s3') out.remoteArtifact = artifact;
  else {
    out.archiveState = 'verified';
    out.archiveSha256 = artifact.sha256;
  }
  return out;
}

export async function readCatalog(db: mongo.Db, opts: Options) {
  const docs = await db
    .collection('snapshots')
    .find({})
    .sort({ _id: 1 })
    .toArray();
  const snapshots = docs.filter((d) => d.status !== 'failed');
  check(
    docs.length - snapshots.length === opts.skipFailed,
    'Unexpected failed snapshot count',
  );
  check(snapshots.length, 'Empty source');
  check(
    docs.every(
      (d) =>
        d.status !== 'failed' ||
        (!d.pendingSave &&
          !d.saveStage &&
          !d.archiveAttempt &&
          d.saveState !== 'saving' &&
          !d.ownerSandboxId),
    ),
    'Unresolved failed snapshot',
  );
  const ids = new Set<string>();
  for (const d of snapshots) {
    validate(d, opts);
    check(!ids.has(d.snapshotId), 'Duplicate snapshot ID');
    ids.add(d.snapshotId);
  }
  const sandboxes = db.collection('sandboxes');
  const terminal = ['expired', 'stopped', 'failed'];
  check(
    !(await sandboxes.findOne(
      {
        $or: [
          { status: { $nin: terminal }, hotReserved: { $ne: true } },
          { savingSnapshotId: { $ne: null } },
          { savingAttemptId: { $ne: null } },
        ],
      },
      { projection: { _id: 1 } },
    )),
    'Drain active sessions and pending saves first',
  );
  const owners = snapshots.filter((d) => d.ownerSandboxId);
  if (owners.length) {
    const rows = await sandboxes
      .find(
        {
          sandboxId: { $in: owners.map((d) => d.ownerSandboxId) },
          status: { $in: terminal },
        },
        { projection: { sandboxId: 1, snapshotId: 1 } },
      )
      .toArray();
    const previous = new Map(rows.map((d) => [d.sandboxId, d.snapshotId]));
    check(
      owners.every((d) => previous.get(d.ownerSandboxId) === d.snapshotId),
      'Unresolved snapshot owner',
    );
  }
  return { snapshots, hash: fingerprint({ documents: docs.map(fingerprint) }) };
}
