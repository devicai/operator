import { checkLinkMode } from '../ingress/access-policy';
import { randomUUID } from 'node:crypto';
import { CaptureAttempt, hashFile } from '../cluster/volume';
import { PendingSave, SnapshotJournal } from './snapshot-journal';
import { ArtifactLease, RemoteArtifact, RemoteSnapshots } from './remote-snapshots';
import {
  Injectable,
  Inject,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  BadRequestException,
  ConflictException,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { nanoid } from 'nanoid';
import * as net from 'net';
import { dirname, join, basename } from 'path';
import { open, rename } from 'node:fs/promises';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  createReadStream,
  createWriteStream,
} from 'fs';
import { homedir } from 'os';
import * as zlib from 'zlib';
import { pipeline } from 'stream/promises';
import { SnapshotPrewarmer, PrewarmRuntime } from '../cluster/prewarm';
import { restoreKey } from '../cluster/restore-cache';
import { SnapshotRepository } from '../repositories/snapshot.repository';
import { SandboxRepository } from '../repositories/sandbox.repository';
import { SandboxRegistry } from '../sandboxes/sandbox-registry';
import { IngressService } from '../ingress/ingress.service';
import { SandboxWakeupService } from '../ingress/sandbox-wakeup.service';
import {
  SnapshotDocument,
  SnapshotSaveStage,
  SnapshotSaveState,
  SnapshotStatus,
} from '../schemas/snapshot.schema';
import { SandboxDocument, SandboxStatus } from '../schemas/sandbox.schema';
import { ExtensionScope, PaginatedResponse } from '../interfaces';
import { ModuleConfig } from '../config/config.types';
import { CONFIG } from '../config/config.loader';
import { CreateSnapshotDto, SnapshotScope } from './dto/create-snapshot.dto';
import { RestoreSnapshotDto } from './dto/restore-snapshot.dto';
import { ImportSnapshotDto } from './dto/import-snapshot.dto';
import { UpdateSnapshotDto } from './dto/update-snapshot.dto';
import { validateStartCommand } from './start-command.validation';
import { legacyBrowserDownloads, tarballToZipStream, zipToTarGz } from './snapshot-zip.util';
import { Readable } from 'stream';
import { ResourceUsageService } from '../providers/resource-usage.service';
import {
  RUNTIME_PROVIDER,
  RuntimeProvider,
  RuntimeSandbox,
  RestoreStartup,
  DirectTarget,
} from '../runtime/runtime-provider.interface';
import {
  buildExcludeMatcher,
  DOCKER_NETWORK_FILES,
  cleanupPrefixes,
  archiveFileList,
  partitionChanges,
  isSafeDeletePath,
  sh,
} from './snapshot-fs.util';
import { SnapshotImageService } from './snapshot-image.service';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

/**
 * Whether the `zstd` binary is on PATH. Probed once: it either ships with the
 * image or it does not, and the answer decides between a multi-core compressor
 * and Node's single-threaded one on every capture.
 */
let zstdCliAvailable: boolean | null = null;
async function hasZstdCli(): Promise<boolean> {
  if (zstdCliAvailable !== null) return zstdCliAvailable;
  try {
    await execFileAsync('zstd', ['--version'], { maxBuffer: 64 * 1024 });
    zstdCliAvailable = true;
  } catch {
    zstdCliAvailable = false;
  }
  return zstdCliAvailable;
}

const SNAPSHOTS_DIR = join(homedir(), '.devic-sandbox', 'snapshots');

/**
 * zstd level for full-snapshot artifacts.
 *
 * Was 19, which is a bad trade at any speed. Measured over a 762 MB tar with
 * `-T0` on ten cores:
 *
 *     -3    0.90 s   244 MB
 *     -9    1.47 s   214 MB      <- here
 *     -19  25.71 s   184 MB
 *     gzip -9        262 MB
 *
 * Level 19 costs 28x the time of level 3 to save a further 25%, and level 9
 * gets within 16% of it for a seventeenth of the work. Even at 9 this beats the
 * gzip default on both axes at once — smaller AND faster — which is the whole
 * reason to prefer zstd here.
 *
 * The number matters more than it used to: with `-T0` unavailable the fallback
 * below runs single-threaded, where 19 would take minutes.
 */
const ZSTD_LEVEL = 9;
/** gzip level used when zstd is unavailable. */
const GZIP_LEVEL = 9;
/**
 * Upper bound on how many delete paths we persist in the snapshot doc. Deletes
 * of base-image files are rare; this guards the 16 MB Mongo doc limit. When
 * exceeded we keep the first N and log — restore replays what it has.
 */
const MAX_PERSISTED_DELETES = 20000;

/**
 * Suffix of the file a capture writes to before it is renamed over the real
 * artifact. Also the marker the boot sweep uses to reclaim leftovers.
 */
const SAVING_SUFFIX = '.saving-';

type RestoreSource = string | ((target: DirectTarget) => Promise<void>);
type Codec = 'zstd' | 'gzip';

/**
 * What a save attempt did. Persisting is best-effort by design (a failed save
 * must never block a stop), so callers that DO care — the stop endpoint — read
 * this instead of relying on an exception.
 */
export type SnapshotSaveOutcome = 'saved' | 'skipped' | 'conflict' | 'failed';

/**
 * Stages that belong to the save the caller is waiting on, as opposed to the
 * background pass it schedules on its way out. Only these may be cleared when
 * the save releases its claim.
 */
const FOREGROUND_SAVE_STAGES = [
  SnapshotSaveStage.CLAIMING,
  SnapshotSaveStage.CLEANING,
  SnapshotSaveStage.COMMITTING,
  SnapshotSaveStage.CAPTURING,
];

/**
 * What a restore produced. `attached` says the caller was handed the sandbox
 * that already owns this snapshot rather than a new one — the snapshot was
 * already running, and a second linked sandbox would have meant one of the two
 * silently overwriting the other's work on the way out.
 */
export interface RestoreResult {
  sandbox: SandboxDocument;
  attached: boolean;
}

export interface PersistOptions {
  /**
   * The sandbox is being torn down and will not be used again.
   *
   * Two things hang off this. Regenerable caches are deleted before the layer
   * is sealed, which is free when the container is dying and destructive when
   * it is not; and the commit is allowed to freeze the container, which costs
   * nothing here and would stall a sandbox still serving requests.
   */
  terminal?: boolean;
  expectedVersion?: number;
}

@Injectable()
export class SnapshotsService implements OnModuleInit {
  private readonly logger = new Logger(SnapshotsService.name);
  private readonly remote?: RemoteSnapshots;

  private prewarmer?: SnapshotPrewarmer;
  private readonly journal?: SnapshotJournal;
  private collector?: NodeJS.Timeout;
  private collecting = false;
  private readonly pinReaders = new Map<string, number>();

  onModuleDestroy() {
    clearInterval(this.collector);
    this.prewarmer?.stop();
    this.remote?.close();
  }

  private requireRemote() {
    if (!this.remote) throw new Error('Remote snapshot storage is not configured');
    return this.remote;
  }

  private async acquireArtifact(snapshot: SnapshotDocument): Promise<ArtifactLease> {
    if (snapshot.remoteArtifact?.pin) {
      if (!this.runtime.readPinned)
        throw new ServiceUnavailableException('Worker storage is not configured');
      const key = snapshot.remoteArtifact.key;
      this.pinReaders.set(key, (this.pinReaders.get(key) ?? 0) + 1);
      try {
        return await this.runtime.readPinned(snapshot.remoteArtifact, SNAPSHOTS_DIR);
      } finally {
        const readers = this.pinReaders.get(key)! - 1;
        if (readers) this.pinReaders.set(key, readers);
        else this.pinReaders.delete(key);
      }
    }
    if (snapshot.remoteArtifact) {
      try {
        return await this.requireRemote().acquire(snapshot.remoteArtifact);
      } catch {
        throw new ServiceUnavailableException(
          'Remote snapshot is unavailable or failed integrity verification',
        );
      }
    }
    const path = this.resolveSnapshotPath(snapshot.snapshotPath);
    if (!existsSync(path)) throw new BadRequestException('Snapshot file not found on disk');
    return { path, release: async () => undefined };
  }

  private async deleteArtifact(meta: RemoteArtifact) {
    if (!meta.pin) return this.requireRemote().delete(meta);
    if (!this.runtime.deletePinned)
      throw new ServiceUnavailableException('Worker storage is not configured');
    return this.runtime.deletePinned(meta);
  }

  private async publishCapture(
    snapshot: SnapshotDocument, sandbox: SandboxDocument, attempt: CaptureAttempt,
    file: string, path: string, full?: PendingSave['full'], local = false,
  ) {
    if (this.config.cluster?.role === 'control-plane' && !attempt.stored)
      throw Error('Missing verified capture');
    const expected = attempt.stored ?? await hashFile(file);
    const pin = snapshot.remoteArtifact?.pin;
    const pending = (artifact: RemoteArtifact): PendingSave => ({
      artifact, id: attempt.id, base: snapshot.persistVersion ?? 0,
      owner: snapshot.ownerSandboxId ?? null, sandbox: sandbox.sandboxId,
      creating: snapshot.status === SnapshotStatus.CREATING,
      path, full, cwd: sandbox.currentCwd,
    });
    const check = (artifact: RemoteArtifact) => {
      if (!expected.size || artifact.size !== expected.size || artifact.sha256 !== expected.sha256)
        throw Error('Capture changed before storage');
    };
    const prepare = async (artifact: RemoteArtifact) => {
      check(artifact);
      await this.journal!.prepare(snapshot.snapshotId, pending(artifact));
    };
    let artifact: RemoteArtifact;
    if (this.runtime.storePinned && (!this.remote || local || pin)) {
      artifact = await this.runtime.storePinned(file, sandbox.name, pin, prepare);
    } else {
      if (pin || local) throw Error('Pinned storage unavailable');
      const remote = this.requireRemote();
      const key = remote.keyFor(snapshot.snapshotId);
      await prepare({ key, ...expected });
      artifact = await remote.upload(snapshot.snapshotId, file, key);
      check(artifact);
      await remote.verify(artifact);
    }
    return this.journal!.commit(snapshot, pending(artifact));
  }

  private async verifyGeneration(artifact: RemoteArtifact) {
    if (!artifact.pin) return this.requireRemote().verify(artifact);
    if (!this.runtime.readPinned) throw Error('Pinned storage unavailable');
    const lease = await this.runtime.readPinned(artifact, SNAPSHOTS_DIR);
    await lease.release();
  }

  private async reconcileSaves() {
    // At startup only the controller holding the database lock can reconcile.
    for await (const doc of this.snapshotRepo.journalEntries('interrupted')) {
      const pending = doc.pendingSave;
      if (pending && pending.id === doc.saveId) {
        try {
          await this.verifyGeneration(pending.artifact);
        } catch {
          await this.journal!.abort(doc.snapshotId, pending.id, 'Interrupted capture could not be verified');
          continue;
        }
        await this.journal!.commit(doc, pending);
      } else {
        await this.journal!.abort(doc.snapshotId, doc.saveId!, 'Interrupted before transfer completed');
      }
    }
    // A crash can also land *after* the atomic commit and before the sandbox
    // base is advanced. Repair only the session bearing the exact same attempt.
    for (let offset = 0; ; offset += 50) {
      const { data } = await this.sandboxRepo.find(
        { savingAttemptId: { $exists: true } } as any, {},
        { limit: 50, offset, sort: { _id: 1 } },
      );
      for (const box of data) {
        const snapshotId = box.savingSnapshotId;
        if (!snapshotId || (box.snapshotId !== snapshotId &&
            box.metadata?.restoredFrom !== snapshotId)) continue;
        const saved = await this.snapshotRepo.findOne({
          snapshotId, lastCommittedSaveId: box.savingAttemptId,
        }, {});
        if (saved) await this.sandboxRepo.updateOne({
          sandboxId: box.sandboxId, savingAttemptId: box.savingAttemptId,
        }, { $set: { 'metadata.baseVersion': saved.persistVersion } }, {});
      }
      if (data.length < 50) break;
    }
  }

  private async collectArtifacts() {
    if (this.collecting) return;
    this.collecting = true;
    try {
      await this.journal!.collect(async artifact => {
        if (this.pinReaders.has(artifact.key) || this.remote?.inUse(artifact.key)) return false;
        await this.deleteArtifact(artifact);
        return true;
      });
    } catch {
      this.logger.warn('Snapshot cleanup deferred');
    } finally { this.collecting = false; }
  }

  async rollback(id: string, expected: number, scope: ExtensionScope) {
    const doc = await this.findById(id, scope);
    if (!this.journal || !doc.recoveryGeneration || doc.persistVersion !== expected ||
        doc.saveState === SnapshotSaveState.SAVING ||
        await this.sandboxRepo.findOwningSandbox(doc.snapshotId))
      throw new ConflictException('Snapshot is busy or recovery generation unavailable');
    await this.clearTerminalOwner(doc);
    await this.verifyGeneration(doc.recoveryGeneration.artifact);
    const restored = await this.journal.rollback(doc, expected, scope);
    this.prewarmer?.wake();
    this.imageService.scheduleBuild(restored);
    return restored;
  }

  private async stageCapture(
    tmp: string,
    target: string,
    snapshotId: string,
    name?: string,
    local = false,
    pin?: RemoteArtifact['pin'],
  ) {
    if (this.runtime.storePinned && (!this.remote || local || pin)) {
      const remoteArtifact = await this.runtime.storePinned(tmp, name, pin);
      return { sizeBytes: remoteArtifact.size, remoteArtifact };
    }
    if (!this.remote) {
      if (!this.runtime.captureFilesystem) return { sizeBytes: this.commitCapture(tmp, target) };
      const digest = await this.sealLocal(tmp, target);
      return { sizeBytes: digest.size, archiveSha256: digest.sha256, archiveState: 'verified' };
    }
    const remoteArtifact = await this.remote.upload(snapshotId, tmp);
    return { sizeBytes: remoteArtifact.size, remoteArtifact };
  }

  private scheduleImage(snapshot: SnapshotDocument, tmp: string) {
    this.prewarmer?.wake();
    if (snapshot.remoteArtifact?.pin) {
      this.discardCapture(tmp);
      return;
    }
    if (!this.remote || !snapshot.remoteArtifact) {
      this.imageService.scheduleBuild(snapshot);
      return;
    }
    // A remote capture is already durable. Keep its temporary bytes only
    // while the optional image builder or concurrent restores need them.
    if (!this.imageService.isEnabled() || snapshot.browserEnabled) {
      this.discardCapture(tmp);
      return;
    }
    try {
      void this.remote
        .seed(snapshot.remoteArtifact, tmp)
        .then(async (lease) => {
          try {
            await this.imageService.build(snapshot);
          } finally {
            await lease.release();
          }
        })
        .catch(() => this.logger.warn('Remote snapshot cache build failed'));
    } catch {
      this.discardCapture(tmp);
      this.logger.warn('Could not retain temporary snapshot for the image cache');
    }
  }

  constructor(
    private readonly snapshotRepo: SnapshotRepository,
    private readonly sandboxRepo: SandboxRepository,
    private readonly registry: SandboxRegistry,
    @Inject(CONFIG) private readonly config: ModuleConfig,
    private readonly resourceUsage: ResourceUsageService,
    @Inject(RUNTIME_PROVIDER) private readonly runtime: RuntimeProvider,
    private readonly imageService: SnapshotImageService,
    @Optional() private readonly ingressService?: IngressService,
    @Optional() private readonly wakeupService?: SandboxWakeupService,
  ) {
    if (config.snapshots?.s3?.enabled) {
      this.remote = new RemoteSnapshots(config.snapshots.s3, SNAPSHOTS_DIR);
    }
    if (this.remote || config.cluster?.role === 'control-plane')
      this.journal = new SnapshotJournal(snapshotRepo);
    if (!existsSync(SNAPSHOTS_DIR)) {
      mkdirSync(SNAPSHOTS_DIR, { recursive: true });
    }
  }

  /**
   * Replay a snapshot's tarball into an already-running container. Shared by
   * the tarball restore path and by the image cache's build.
   */
  private async applyTarballTo(
    containerName: string,
    snapshot: SnapshotDocument,
  ): Promise<void> {
    const handle = await this.runtime.get(containerName);
    if (!handle) {
      throw new Error(`container ${containerName} is not reachable`);
    }
    const sandbox = await handle.connect();
    const lease = await this.acquireArtifact(snapshot);
    try {
      await this.extractArtifact(sandbox, snapshot, containerName, lease.path);
    } finally {
      await lease.release();
    }
  }

  private async extractArtifact(
    sandbox: RuntimeSandbox, snapshot: SnapshotDocument, containerName: string, onDiskPath: RestoreSource,
  ) {
    const scope: SnapshotScope = (snapshot.scope as SnapshotScope) ?? 'workdir';
    const codec: Codec = (snapshot.compression as Codec) ?? 'gzip';

    if (scope === 'full') {
      await this.restoreFull(
        sandbox,
        snapshot.workdir,
        containerName,
        onDiskPath,
        codec,
        (snapshot.metadata?.deletes as string[]) ?? [],
      );
      const downloads = snapshot.metadata?.fullCapture?.downloads ??
        (snapshot.browserEnabled && typeof onDiskPath === 'string'
          ? await legacyBrowserDownloads(onDiskPath, codec) : undefined);
      if (snapshot.browserEnabled && downloads?.length) {
        if (!sandbox.restoreDownloads) throw Error('Browser download restore unavailable');
        await sandbox.restoreDownloads(downloads);
      }
    } else {
      await this.restoreWorkdir(
        sandbox,
        snapshot.workdir,
        containerName,
        onDiskPath,
      );
    }
    if (this.journal && snapshot.remoteArtifact &&
        snapshot.verifiedRestoreVersion !== snapshot.persistVersion) {
      await this.snapshotRepo.updateOne({
        snapshotId: snapshot.snapshotId, persistVersion: snapshot.persistVersion,
        'remoteArtifact.key': snapshot.remoteArtifact.key,
      } as any, { $set: { verifiedRestoreVersion: snapshot.persistVersion } }, {})
        .catch(() => this.logger.warn('Could not record verified restore'));
    }
  }

  /**
   * Reclaim captures that a restart interrupted. Nothing survives the process
   * that was running them, so any `saving` snapshot or `creating` document
   * found at boot is dead: its temp file is garbage and its flag would
   * otherwise block every future save and force-less restore forever.
   *
   * Safe because the module owns its captures in-process — there is no other
   * writer that could legitimately be mid-save while we boot.
   */
  async onModuleInit(): Promise<void> {
    // The image cache materializes a snapshot by replaying its tarball into a
    // throwaway container. Hand it THIS service's extraction routine rather
    // than letting it grow its own: the image must contain exactly what a
    // tarball restore would produce, and the only way to guarantee that is to
    // run the same code.
    this.imageService.registerTarballApplier((containerName, snapshot) =>
      this.applyTarballTo(containerName, snapshot),
    );

    // The other direction, for the same reason: after a commit-based save the
    // tarball is behind, and rebuilding it means capturing from a container of
    // the image — which is this service's capture routine, not the cache's.
    this.imageService.registerTarballRefresher((snapshot) =>
      this.refreshTarballFromImage(snapshot),
    );

    // Same reason the image cache gets its applier injected rather than
    // importing this service: the ingress already sits below us (we publish
    // through it), so it cannot depend on us without closing a cycle.
    //
    // Linked, like any other restore. What gets served this way is an app with
    // users — a form, a database, anything that writes — and an unlinked
    // sandbox drops every one of those writes when its TTL runs out. Waking on
    // a visit is only useful if what visitors do then survives, so the snapshot
    // is the thing that persists and it has to be written back to.
    this.wakeupService?.registerRestorer((snapshotId, ttlSeconds) =>
      this.wakeRestore(snapshotId, ttlSeconds),
    );

    if (this.journal) {
      await this.reconcileSaves();
      this.collector = setInterval(() => void this.collectArtifacts(), 60000);
      this.collector.unref();
    }
    try {
      const stale = await this.snapshotRepo.updateMany(
        { saveState: SnapshotSaveState.SAVING, saveId: null } as any,
        {
          $set: { saveState: SnapshotSaveState.IDLE },
          $unset: {
            savingSince: '',
            savingSandboxId: '',
            saveStage: '',
            saveStageSince: '',
          },
        },
      );
      const orphanedCreates = await this.snapshotRepo.updateMany(
        { status: SnapshotStatus.CREATING, saveId: null } as any,
        { $set: { status: SnapshotStatus.FAILED } },
      );
      // Like capture cleanup above, this runs at boot of the sole Operator
      // process for this database. Interrupted creates/stops keep their disks
      // but must not reserve running memory or ownership forever.
      await this.sandboxRepo.updateMany(
        {
          status: { $in: [SandboxStatus.CREATING, SandboxStatus.STOPPING] },
        } as any,
        {
          $set: {
            status: SandboxStatus.RECOVERY_STOPPING,
            stoppedReason: 'interrupted-operation',
          },
        },
      );
      await this.sandboxRepo.updateMany(
        { savingSnapshotId: { $exists: true } } as any,
        { $unset: { savingSnapshotId: '', savingAttemptId: '' } },
      );
      const files = this.sweepPartialCaptures();
      if (stale || orphanedCreates || files) {
        this.logger.log(
          `Reclaimed interrupted captures at boot: ${stale} saving, ` +
            `${orphanedCreates} creating, ${files} partial file(s) removed`,
        );
      }
    } catch (err) {
      // Never keep the module from booting over a cleanup.
      this.logger.warn(
        `Could not reclaim interrupted captures: ${(err as Error).message}`,
      );
    }
    if (!this.journal) this.imageService.startReconciliation?.();
    if (this.config.cluster?.role === 'control-plane' && this.config.snapshots?.prewarm) {
      const count = this.config.snapshots.minReplicas ?? 1;
      this.prewarmer = new SnapshotPrewarmer(this.config.cluster, this.runtime as PrewarmRuntime, count, {
        candidates: () => this.snapshotRepo.prewarmCandidates(count),
        current: (snapshotId) => this.snapshotRepo.findOne({
          snapshotId, status: SnapshotStatus.READY, saveState: { $ne: SnapshotSaveState.SAVING },
        } as any, {}),
        acquire: (doc) => this.acquireArtifact(doc),
        replay: (box, doc, path) => this.extractArtifact(box, doc, box.name, path),
      });
      this.prewarmer.start();
    }
  }

  private checkReplicas(value: number | null | undefined, eligible: boolean) {
    if (value == null || value === 0) return;
    const c = this.config.cluster;
    if (!this.prewarmer || c?.role !== 'control-plane' || !eligible || !Number.isInteger(value) ||
        value < 0 || value > c.workers.length) {
      throw new BadRequestException('Replica count requires a portable S3 snapshot and enough configured workers');
    }
  }

  async prewarmStatus(id: string, scope: ExtensionScope) {
    const doc = await this.findById(id, scope);
    return this.prewarmer?.status(doc) ?? { enabled: false };
  }

  /** Delete `*.saving-*` leftovers in the snapshots dir. Returns how many. */
  private sweepPartialCaptures(): number {
    let removed = 0;
    for (const dir of [SNAPSHOTS_DIR]) {
      if (!existsSync(dir)) continue;
      for (const entry of readdirSync(dir)) {
        if (!entry.includes(SAVING_SUFFIX)) continue;
        try {
          unlinkSync(join(dir, entry));
          removed++;
        } catch {}
      }
    }
    return removed;
  }

  /**
   * Where a capture writes before it becomes the artifact of record. Captures
   * must never write the final path directly: a restore that lands mid-write
   * would read a truncated tarball, and a crash would leave one behind. The
   * rename at the end is atomic, so readers see either the previous capture or
   * the new one, never a half-written file.
   */
  private tempCapturePath(targetPath: string, id: string): string {
    return `${targetPath}${SAVING_SUFFIX}${id}`;
  }

  private async sealLocal(tmp: string, target: string, expected?: CaptureAttempt['stored']) {
    const file = await open(tmp, 'r');
    try { await file.sync(); } finally { await file.close(); }
    const digest = await hashFile(tmp);
    if (!digest.size || (expected && (digest.sha256 !== expected.sha256 || digest.size !== expected.size))) {
      throw Error('Stored capture differs from its export');
    }
    await rename(tmp, target);
    const directory = await open(dirname(target), 'r');
    try { await directory.sync(); } finally { await directory.close(); }
    return digest;
  }

  /** Rename a finished capture over its final path, failing if it is empty. */
  private commitCapture(tmpPath: string, targetPath: string): number {
    let size = 0;
    try {
      size = statSync(tmpPath).size;
    } catch {
      throw new Error('capture produced no artifact');
    }
    if (size === 0) throw new Error('capture produced an empty artifact');
    renameSync(tmpPath, targetPath);
    return size;
  }

  private retireLocal(snapshot: SnapshotDocument, current: string): void {
    const retired = snapshot.previousLocal?.path;
    if (!retired || retired === current || dirname(retired) !== dirname(current)) return;
    const name = basename(retired);
    const original = ['tar.gz', 'tar.zst'].some(ext => name === snapshot.snapshotId + '.' + ext);
    if (original || /^generation-[a-f0-9-]{36}\.tar\.(gz|zst)$/.test(name)) {
      this.discardCapture(retired);
    }
  }

  private discardCapture(tmpPath: string): void {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {}
    // zstd stages an uncompressed tar next to the target before compressing.
    try {
      const raw = `${tmpPath}.rawtar`;
      if (existsSync(raw)) unlinkSync(raw);
    } catch {}
  }

  /**
   * Resolve a stored snapshotPath to its current location.
   *
   * Snapshots used to live in ~/.microsandbox/snapshots/. Once the runtime
   * abstraction landed they moved to ~/.devic-sandbox/snapshots/. To keep
   * existing instances functional we transparently fall back to the legacy
   * path when the new one is missing.
   */
  private resolveSnapshotPath(stored: string): string {
    if (existsSync(stored)) return stored;
    if (stored.includes('/.microsandbox/snapshots/')) {
      const migrated = stored.replace(
        '/.microsandbox/snapshots/',
        '/.devic-sandbox/snapshots/',
      );
      if (existsSync(migrated)) return migrated;
    }
    if (stored.includes('/.devic-sandbox/snapshots/')) {
      const legacy = stored.replace(
        '/.devic-sandbox/snapshots/',
        '/.microsandbox/snapshots/',
      );
      if (existsSync(legacy)) return legacy;
    }
    return stored;
  }

  /**
   * Pick the compression codec for full snapshots. The codec also decides WHERE
   * compression runs:
   *   - 'gzip' (default): streamed INSIDE the sandbox (`tar | gzip`), so the CPU
   *     is charged to the tenant's cpu quota, nothing is staged uncompressed,
   *     and restore only needs the universally-present gzip. Scales well on a
   *     shared host.
   *   - 'zstd' (opt-in): the sandbox emits a plain tar and the HOST compresses
   *     it with Node's zlib. Smaller artifacts, but the CPU runs unmetered on
   *     the shared host. Docker streams the tar through the compressor. Restore
   *     decompresses host-side too, so the base image never needs zstd.
   * 'auto' resolves to gzip (the safe default for a multitenant host).
   */
  private resolveCodec(): Codec {
    const want = this.config.snapshots?.compression ?? 'auto';
    if (want !== 'zstd') return 'gzip';
    const hasZstd = typeof (zlib as any).createZstdCompress === 'function';
    if (!hasZstd) {
      this.logger.warn(
        'snapshots.compression=zstd but this Node build has no zstd support; falling back to gzip',
      );
      return 'gzip';
    }
    return 'zstd';
  }

  private extFor(scope: SnapshotScope, codec: Codec): string {
    if (scope === 'workdir') return 'tar.gz';
    return codec === 'zstd' ? 'tar.zst' : 'tar.gz';
  }

  // ---------------------------------------------------------------------------
  // Create
  // ---------------------------------------------------------------------------

  async create(
    dto: CreateSnapshotDto,
    scope: ExtensionScope,
  ): Promise<SnapshotDocument> {
    checkLinkMode(this.config.ingress, dto.ingressAccess);
    if (dto.storage === 'local' && this.config.snapshots?.s3?.requireRemote)
      throw new BadRequestException('This installation requires S3 snapshots');
    const sandboxDoc = await this.findSandbox(dto.sandboxId, scope);
    if (sandboxDoc.status !== SandboxStatus.RUNNING) {
      throw new BadRequestException(`Sandbox is not running (status: ${sandboxDoc.status})`);
    }

    await this.resourceUsage.assertDiskAvailable();

    const sandbox = await this.getSandboxInstance(sandboxDoc);
    if (dto.storage === 's3' && !this.remote)
      throw new BadRequestException('S3 is not configured');
    if (dto.storage === 'local' && this.runtime.isElastic?.(sandboxDoc.name))
      throw new BadRequestException('OpenStack workers require S3 snapshots');
    if (dto.storage === 'local' && this.remote && !this.runtime.storePinned)
      throw new BadRequestException('Per-snapshot local placement needs the control plane');
    this.checkReplicas(dto.minReplicas, dto.storage !== 'local' && !sandboxDoc.browserEnabled && !!this.remote);
    const captureScope: SnapshotScope =
      dto.scope ?? this.config.snapshots?.defaultScope ?? 'full';
    const codec: Codec = captureScope === 'full' ? this.resolveCodec() : 'gzip';

    const snapshotId = nanoid(12);
    const snapshotFileName = `${snapshotId}.${this.extFor(captureScope, codec)}`;
    const snapshotPath = join(SNAPSHOTS_DIR, snapshotFileName);

    const doc = await this.snapshotRepo.create(
      {
        snapshotId,
        sandboxId: sandboxDoc.sandboxId,
        ingressAccess: dto.ingressAccess,
        ...(dto.minReplicas != null && { minReplicas: dto.minReplicas }),
        name: dto.name || `snapshot-${snapshotId}`,
        description: dto.description || '',
        status: SnapshotStatus.CREATING,
        ...(this.journal && {
          saveState: SnapshotSaveState.SAVING, saveId: randomUUID(),
          savingSandboxId: sandboxDoc.sandboxId, savingSince: new Date(),
        }),
        image: sandboxDoc.image,
        browserEnabled: !!sandboxDoc.browserEnabled,
        workdir: sandboxDoc.workdir,
        scope: captureScope,
        compression: codec,
        cpus: sandboxDoc.cpus,
        memoryMib: sandboxDoc.memoryMib,
        envVars: sandboxDoc.envVars ?? {},
        ports: sandboxDoc.ports ?? {},
        networkPolicy: sandboxDoc.networkPolicy ?? 'allow-all',
        exposedHttpPort: sandboxDoc.exposedHttpPort,
        snapshotPath,
        sizeBytes: 0,
        metadata: {
          sourceSandboxName: sandboxDoc.name,
          currentCwd: sandboxDoc.currentCwd,
        },
      } as any,
      scope,
    );

    // Async mode hands back the `creating` document straight away and captures
    // in the background: a full capture of a large filesystem runs for minutes,
    // and a proxy that times the request out mid-capture leaves the caller
    // guessing (and, if it then stops the sandbox, kills the tar). Callers poll
    // GET /snapshots/:id for the outcome.
    if (dto.async) {
      void this.runCreateCapture(
        doc,
        sandbox,
        sandboxDoc,
        captureScope,
        codec,
        snapshotPath,
        scope,
        dto.storage,
      ).catch(() => undefined);
      return doc;
    }

    return this.runCreateCapture(
      doc,
      sandbox,
      sandboxDoc,
      captureScope,
      codec,
      snapshotPath,
      scope,
      dto.storage,
    );
  }

  private async runCreateCapture(
    doc: SnapshotDocument,
    sandbox: RuntimeSandbox,
    sandboxDoc: SandboxDocument,
    captureScope: SnapshotScope,
    codec: Codec,
    snapshotPath: string,
    scope: ExtensionScope,
    storage?: CreateSnapshotDto['storage'],
  ): Promise<SnapshotDocument> {
    const snapshotId = doc.snapshotId;
    const tmpPath = this.tempCapturePath(snapshotPath, snapshotId);
    // Same protection as a persist: while we read this container's filesystem,
    // nothing may stop or remove it.
    const attempt = this.journal ? { id: doc.saveId! } : undefined;
    let ownsCapture = false;
    try {
      await this.markSandboxSaving(sandboxDoc, snapshotId, attempt?.id);
      ownsCapture = true;
      this.logger.log(
        `Creating ${captureScope} snapshot ${snapshotId} from sandbox ${sandboxDoc.sandboxId}...`,
      );

      let deletes: string[] = [];
      let captureMeta: Record<string, any> = {};

      if (captureScope === 'full') {
        const result = await this.captureFullToHost(
          sandbox,
          sandboxDoc.workdir,
          snapshotId,
          codec,
          tmpPath, attempt, sandboxDoc.browserEnabled ? 'browser' : 'native',
        );
        deletes = result.deletes;
        captureMeta = result.stats;
      } else {
        await this.captureWorkdirToHost(sandbox, sandboxDoc.workdir, snapshotId, tmpPath, attempt);
      }

      if (attempt) {
        const saved = await this.publishCapture(doc, sandboxDoc, attempt, tmpPath,
          snapshotPath, captureScope === 'full' ? { deletes: this.capDeletes(deletes), stats: captureMeta } : undefined,
          storage === 'local');
        this.scheduleImage(saved, tmpPath);
        return saved;
      }
      const artifact = await this.stageCapture(
        tmpPath,
        snapshotPath,
        snapshotId,
        sandboxDoc.name,
        storage === 'local',
      );
      const { sizeBytes } = artifact;

      const updated = await this.snapshotRepo.updateById(
        (doc as any)._id.toString(),
        {
          $set: {
            status: SnapshotStatus.READY,
            ...artifact,
            ...(captureScope === 'full'
              ? {
                  'metadata.deletes': this.capDeletes(deletes),
                  'metadata.fullCapture': captureMeta,
                }
              : {}),
          },
          // Every capture invalidates whatever image exists for this snapshot.
          $inc: { persistVersion: 1 },
        },
        scope,
      );

      this.logger.log(
        `Snapshot ${snapshotId} (${captureScope}/${codec}) created (${(sizeBytes / 1024).toFixed(1)} KB)`,
      );

      // Background: the tarball above is the artifact of record and the
      // snapshot is already usable. The image only makes the next restore
      // faster, so nobody waits for it.
      this.scheduleImage(updated!, tmpPath);

      return updated!;
    } catch (err) {
      if (attempt) {
        await this.journal!.abort(snapshotId, attempt.id, (err as Error).message);
        throw err;
      }
      await this.snapshotRepo.updateById(
        (doc as any)._id.toString(),
        { $set: { status: SnapshotStatus.FAILED } },
        scope,
      );
      // Best-effort cleanup of a partially written artifact.
      this.discardCapture(tmpPath);
      try {
        if (existsSync(snapshotPath)) unlinkSync(snapshotPath);
      } catch {}
      this.logger.error(`Snapshot ${snapshotId} failed: ${(err as Error).message}`);
      throw err;
    } finally {
      if (attempt) this.discardCapture(tmpPath);
      if (ownsCapture) await this.clearSandboxSaving(sandboxDoc, attempt?.id);
    }
  }

  // ---------------------------------------------------------------------------
  // Restore
  // ---------------------------------------------------------------------------

  async restore(
    snapshotId: string,
    dto: RestoreSnapshotDto,
    scope: ExtensionScope,
  ): Promise<RestoreResult> {
    return this.restoreInternal(snapshotId, dto, scope, {
      skipMemoryCheck: false,
      hotReserved: false,
    });
  }

  /**
   * Hand back the sandbox that already owns this snapshot, instead of minting a
   * second writer for it.
   *
   * The TTL is pushed out to whatever the new caller asked for when that is
   * longer than what is left — an assistant starting a session on an instance
   * with four minutes to live should not inherit those four minutes. It is
   * never shortened: the other holder is still using it.
   *
   * The rest of the request (cpus, memory, ports) cannot be honoured on a
   * container that is already running, so a mismatch is logged rather than
   * quietly pretended away.
   */
  private async attachToOwner(
    owner: SandboxDocument,
    dto: RestoreSnapshotDto,
  ): Promise<SandboxDocument> {
    if (owner.status && owner.status !== SandboxStatus.RUNNING) {
      throw new ConflictException({
        code:
          owner.status === SandboxStatus.RECOVERY_PENDING
            ? 'SNAPSHOT_RECOVERY_REQUIRED'
            : 'SNAPSHOT_IN_USE',
        message: 'The snapshot owner is not available yet.',
        sandboxId: owner.sandboxId,
      });
    }
    if (
      this.config.cluster?.role === 'control-plane' &&
      (await this.runtime.get(owner.name))?.status !== 'running'
    )
      throw new ServiceUnavailableException('The linked owner is unavailable');
    const requested = dto.ttlSeconds ?? this.config.defaults.defaultTtlSeconds;
    const wantedExpiry = new Date(Date.now() + requested * 1000);
    const doc = await this.sandboxRepo.updateOne(
      {
        sandboxId: owner.sandboxId,
        status: SandboxStatus.RUNNING,
        expiresAt: { $gt: new Date() },
        savingSnapshotId: { $in: [null, ''] },
      } as any,
      { $max: { expiresAt: wantedExpiry } },
      {},
    );
    if (!doc)
      throw new ConflictException({
        code: 'SNAPSHOT_IN_USE',
        message: 'The owning session is expiring, saving or closing. Retry when it finishes.',
      });
    await this.registry?.extendTtl(
      doc.sandboxId,
      Math.max(1, Math.ceil((new Date(doc.expiresAt).getTime() - Date.now()) / 1000)),
    );
    await this.ingressService?.refreshTtl(doc);

    const mismatched: string[] = [];
    if (dto.cpus !== undefined && dto.cpus !== owner.cpus) {
      mismatched.push(`cpus ${dto.cpus} != ${owner.cpus}`);
    }
    if (dto.memoryMib !== undefined && dto.memoryMib !== owner.memoryMib) {
      mismatched.push(`memoryMib ${dto.memoryMib} != ${owner.memoryMib}`);
    }

    this.logger.log(
      `Snapshot ${owner.snapshotId} is already running as sandbox ` +
        `${owner.sandboxId}; attaching instead of starting a second one` +
        (mismatched.length
          ? ` (requested ${mismatched.join(', ')} ignored — it is already up)`
          : ''),
    );
    return doc;
  }

  /**
   * Provision a hot-reserve sandbox from a snapshot, bypassing the standard
   * memory check (the hot pool service already accounts for the slice it owns).
   * The sandbox is marked `hotReserved=true` and gets a far-future expiresAt
   * so the TTL service ignores it. Snapshot link is intentionally dropped —
   * a hot sandbox that is later claimed must not auto-persist back to the
   * pool's source snapshot.
   */
  async provisionHotReserve(
    snapshotId: string,
    overrides: { cpus?: number; memoryMib?: number },
  ): Promise<SandboxDocument> {
    const { sandbox } = await this.restoreInternal(
      snapshotId,
      {
        cpus: overrides.cpus,
        memoryMib: overrides.memoryMib,
        ttlSeconds: 60 * 60 * 24 * 365, // 1 year — effectively "no TTL"
        linked: false,
      },
      {},
      {
        skipMemoryCheck: true,
        hotReserved: true,
      },
    );
    return sandbox;
  }

  private async restoreInternal(
    snapshotId: string,
    dto: RestoreSnapshotDto,
    scope: ExtensionScope,
    options: { skipMemoryCheck: boolean; hotReserved: boolean },
  ): Promise<RestoreResult> {
    const requested = performance.now();
    checkLinkMode(this.config.ingress, dto.ingressAccess);
    const snapshot = await this.findById(snapshotId, scope);

    // Its very first capture is still running: same situation as a re-save,
    // except there is no previous version to fall back on — say so with the
    // same code so callers handle one case, and let `force` fall through to the
    // "not ready" error below rather than pretending there is something to
    // restore.
    if (snapshot.status === SnapshotStatus.CREATING && !dto.force) {
      throw new ConflictException({
        message:
          'This snapshot is still being captured for the first time. There is ' +
          'no previous version to start from yet.',
        code: 'SNAPSHOT_SAVE_IN_PROGRESS',
        firstCapture: true,
        snapshotId: snapshot.snapshotId,
      });
    }

    if (snapshot.status !== SnapshotStatus.READY) {
      throw new BadRequestException(`Snapshot is not ready (status: ${snapshot.status})`);
    }

    // A save in flight means the artifact on disk is still the PREVIOUS
    // capture. Restoring from it is a legitimate choice (it is complete and
    // consistent), but never a silent one: the caller would get a sandbox that
    // is missing whatever the running save is about to commit.
    if (snapshot.saveState === SnapshotSaveState.SAVING && !dto.force) {
      throw new ConflictException({
        message:
          'A save into this snapshot is still in progress. Restore with ' +
          'force=true to start from the last saved version instead.',
        code: 'SNAPSHOT_SAVE_IN_PROGRESS',
        snapshotId: snapshot.snapshotId,
        savingSince: snapshot.savingSince,
        savingSandboxId: snapshot.savingSandboxId,
      });
    }

    // A linked restore takes ownership of the snapshot: it writes its entire
    // filesystem back on stop or expiry. A second owner is a lost update by
    // construction — each saves its complete view, so the later one discards
    // whatever the earlier wrote, and nobody is told. The two creators do not
    // even know about each other: a visit waking the public URL restores inside
    // this service, while an assistant starting a session restores through the
    // API.
    //
    // So the second caller is handed the sandbox that already exists rather
    // than a second one. That is what the wake-up path has always done; doing
    // it here makes both paths agree, and it is what the caller wanted anyway —
    // to work on the instance this snapshot is currently running as.
    //
    // Forks are untouched: `linked: false` never writes back, so any number of
    // them can coexist.
    const wantsLink = dto.linked !== false && !options.hotReserved;
    if (wantsLink) {
      const owner = await this.sandboxRepo.findOwningSandbox(snapshot.snapshotId);
      if (owner) {
        // Attaching is idempotent and must never weaken an existing session.
        if (dto.ingressAccess !== undefined && dto.ingressAccess !== (owner.ingressAccess ?? 'inherit')) {
          throw new ConflictException('Update the running sandbox access explicitly before reattaching');
        }
        const attached = await this.attachToOwner(owner, dto);
        return { sandbox: attached, attached: true };
      }
    }

    if (snapshot.remoteArtifact && !snapshot.remoteArtifact.pin && !this.remote) {
      throw new ServiceUnavailableException('Remote snapshot storage is not configured');
    }
    if (
      !snapshot.remoteArtifact &&
      !snapshot.imageRef &&
      !existsSync(this.resolveSnapshotPath(snapshot.snapshotPath))
    ) {
      throw new BadRequestException('Snapshot file not found on disk');
    }

    // Documents created before scoped snapshots existed have no `scope` field;
    // they are workdir-only tarballs, so default reads to 'workdir'.
    const restoreScope: SnapshotScope = (snapshot.scope as SnapshotScope) ?? 'workdir';
    const defaults = this.config.defaults;
    const sandboxId = nanoid(12);
    const ttlSeconds = dto.ttlSeconds ?? defaults.defaultTtlSeconds;
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
    if (
      snapshot.browserEnabled &&
      (this.config.runtime.type !== 'docker' || snapshot.image !== this.config.browser?.image)
    ) {
      throw new BadRequestException('ISOLATED_BROWSER_IMAGE_REQUIRED');
    }
    if (snapshot.browserEnabled && this.imageService.tarballLag(snapshot) > 0) {
      throw new ConflictException({
        code: 'SNAPSHOT_TARBALL_BEHIND',
        message: 'The browser snapshot is waiting for its latest portable archive.',
      });
    }
    const restoreMemoryMib = snapshot.browserEnabled
      ? Math.max(dto.memoryMib ?? snapshot.memoryMib, 512)
      : (dto.memoryMib ?? snapshot.memoryMib);

    if (!options.skipMemoryCheck) {
      await this.resourceUsage.assertMemoryAvailable(restoreMemoryMib);
    }

    const isLinked = wantsLink;
    const exposedHttpPort = dto.exposedHttpPort ?? snapshot.exposedHttpPort;

    // When ingress is enabled and the runtime is microsandbox, the public
    // proxy reaches the sandbox over a forwarded host port — same reservation
    // logic as a fresh create.
    let ports = snapshot.ports ?? {};
    if (
      !options.hotReserved &&
      this.ingressService?.isEnabled() &&
      this.config.runtime.type === 'microsandbox'
    ) {
      const upstreamPort = exposedHttpPort ?? this.config.ingress?.defaultUpstreamPort ?? 80;
      const alreadyMapped = Object.values(ports).some(
        (guest) => Number(guest) === upstreamPort,
      );
      if (!alreadyMapped) {
        const hostPort = await this.findFreeHostPort();
        ports = { ...ports, [String(hostPort)]: upstreamPort };
      }
    }

    const restoreStarted = performance.now();
    const allocation = this.runtime.plan?.(
      sandboxId,
      dto.cpus ?? snapshot.cpus,
      restoreMemoryMib,
      snapshot.remoteArtifact?.pin,
      restoreKey(snapshot),
    );
    const containerName = allocation?.name ?? `sandbox-${sandboxId}`;
    const sandboxDoc = await this.sandboxRepo
      .create(
        {
          sandboxId,
          name: containerName,
          status: SandboxStatus.CREATING,
          image: snapshot.image,
          browserEnabled: !!snapshot.browserEnabled,
          workdir: snapshot.workdir,
          currentCwd: snapshot.metadata?.currentCwd ?? snapshot.workdir,
          cpus: dto.cpus ?? snapshot.cpus,
          memoryMib: restoreMemoryMib,
          envVars: snapshot.envVars ?? {},
          networkPolicy: snapshot.networkPolicy ?? 'allow-all',
          ports,
          exposedHttpPort,
          ttlSeconds,
          expiresAt,
          // Never for a pool pod: it must expire on the pool's terms, and the
          // flag is written for real at claim time.
          autoExtend: options.hotReserved ? false : (dto.autoExtend ?? false),
          ingressAccess: dto.ingressAccess,
          ...(isLinked ? { snapshotId: snapshot.snapshotId } : {}),
          hotReserved: options.hotReserved,
          commandCount: 0,
          recentCommands: [],
          metadata: {
            ...(allocation && { workerId: allocation.workerId, volume: allocation.volume }),
            restoredFrom: snapshot.snapshotId,
            restoredAt: new Date().toISOString(),
            linked: isLinked,
            // The version this sandbox's filesystem descends from. A save writes
            // the WHOLE filesystem back, so one made from a base the snapshot has
            // since moved past would erase everything written in between. Single
            // ownership should make that unreachable; this is what catches the
            // paths nobody thought of.
            baseVersion: snapshot.persistVersion ?? 0,
            ...(options.hotReserved
              ? { hotPool: true, hotPoolSnapshotId: snapshot.snapshotId }
              : {}),
          },
        } as any,
        scope,
      )
      .catch((err) => {
        this.runtime.cancel?.(containerName);
        throw err;
      });

    // Serve from the pre-built image when one matches this exact snapshot
    // version, which turns the restore into a plain container create. Checked
    // per restore rather than cached: the image may have been evicted to keep
    // the cache under its cap, or pruned out of band.
    let artifact: Promise<ArtifactLease> | undefined;
    const timing: Record<string, number | string> = {
      preflightMs: Math.round(restoreStarted - requested),
    };
    const startup: RestoreStartup = {
      timings: {},
      parallelIngress: !allocation && !options.hotReserved &&
        this.config.snapshots?.parallelIngress === true && !!this.ingressService?.isEnabled(),
    };
    let directStarted = 0;
    const blob = snapshot.remoteArtifact;
    const codec = snapshot.compression ?? 'gzip';
    // Legacy browser archives need a seekable copy for owner recovery.
    if (allocation && (!snapshot.browserEnabled || snapshot.metadata?.fullCapture?.downloads) &&
        snapshot.saveState !== SnapshotSaveState.SAVING &&
        this.config.snapshots?.s3?.directWorkerDownload && blob &&
        !blob.pin && (codec === 'gzip' || (codec === 'zstd' && restoreScope === 'full'))) {
      startup.directObject = { size: blob.size, sha256: blob.sha256, codec };
      startup.readDirect = async (send) => {
        directStarted = performance.now();
        for (let attempt = 0; attempt < 2; attempt++) {
          // Recheck the committed generation and linked owner before every
          // signature, including renewal during an in-flight create.
          const current = await this.snapshotRepo.findOne({
            snapshotId: snapshot.snapshotId, status: SnapshotStatus.READY,
            saveState: { $ne: SnapshotSaveState.SAVING },
            ...this.versionFilter(snapshot.persistVersion ?? 0),
            'remoteArtifact.key': blob.key, 'remoteArtifact.sha256': blob.sha256,
            'remoteArtifact.size': blob.size, 'remoteArtifact.pin': null,
            ...(isLinked && { ownerSandboxId: sandboxId }),
          } as any, scope);
          if (!current) throw new ConflictException('Snapshot generation changed');
          const result = await this.requireRemote().withSignedRead(blob, send);
          if (result.expired !== true) return result;
        }
        throw new ServiceUnavailableException('Snapshot download refused');
      };
    }
    const acquire = async () => {
      const start = performance.now();
      const lease = await this.acquireArtifact(snapshot);
      timing.acquireMs = Math.round(performance.now()-start);
      return lease;
    };
    let allocatingRuntime = false;
    let sandbox: RuntimeSandbox;
    try {
      if (isLinked) {
        // The document already exists: a crash after reservation cannot leave
        // an owner ID without a recoverable sandbox record.
        await this.clearTerminalOwner(snapshot);
        const claimed = await this.snapshotRepo.updateOne(
          {
            snapshotId: snapshot.snapshotId,
            status: SnapshotStatus.READY,
            ownerSandboxId: { $in: [null, sandboxId] },
            saveState: { $ne: SnapshotSaveState.SAVING },
            ...this.versionFilter(snapshot.persistVersion ?? 0),
          } as any,
          { $set: { ownerSandboxId: sandboxId } },
          {},
        );
        if (!claimed)
          throw new ConflictException({
            code: 'SNAPSHOT_IN_USE',
            message: 'Another restore, save or deletion acquired this snapshot. Retry.',
          });
      }
      // The browser executable and OS identities always come from the trusted
      // base. Restore snapshot writes through the unprivileged terminal user.
      const fromImage =
        !snapshot.browserEnabled && (await this.imageService.isUsable(snapshot));
      if (!fromImage) {
        if (
          (snapshot.tarballVersion ?? snapshot.persistVersion ?? 0) <
          (snapshot.persistVersion ?? 0)
        ) {
          throw new ConflictException('Latest snapshot archive is still pending');
        }
        // Overlap cold downloads with container creation. Observe rejection
        // immediately, then await it before unpacking or publishing the route.
        const download = () => {
          artifact ??= acquire();
          void artifact.catch(() => undefined);
        };
        if (allocation?.cacheKey || startup.directObject) {
          startup.onCacheMiss = () => {
            timing.missSignalMs = Math.round(performance.now() - restoreStarted);
            download();
          };
        } else download();
      }
      allocatingRuntime = true;
      const beforeCreate = performance.now();
      timing.reserveMs = Math.round(beforeCreate - restoreStarted);
      sandbox = await this.runtime.create({
        restore: startup,
        name: containerName,
        image: fromImage ? snapshot.imageRef! : snapshot.image,
        browserEnabled: !!snapshot.browserEnabled,
        workdir: snapshot.workdir,
        cpus: dto.cpus ?? snapshot.cpus,
        memoryMib: restoreMemoryMib,
        env: snapshot.envVars ?? {},
        ports,
        exposedHttpPort,
        networkPolicy: snapshot.networkPolicy ?? 'allow-all',
        // The container now starts from base+content, but this sandbox's own
        // snapshots must still be diffs against the base alone. Without this
        // the next capture would record only what changed after the restore,
        // and replaying that tarball onto the base image would silently lose
        // everything the snapshot already held.
        ...(fromImage ? { baselineImage: snapshot.image } : {}),
      });
      timing.createMs = Math.round(performance.now()-beforeCreate);
      const hit = sandbox.restoreMode === 'hit';
      Object.assign(timing, startup.timings);
      timing.cache = hit || fromImage ? 'hit' : 'bypass';
      if (!fromImage && !hit) {
        let source: RestoreSource;
        let acquisitionDuringReplay = 0;
        if (startup.readDirect && sandbox.directRestore && blob) {
          const read = startup.readDirect;
          let staged = sandbox.applyDirect;
          source = async (target) => {
            const start = performance.now();
            const parallel = staged;
            staged = undefined;
            const result = parallel
              ? await parallel(target)
              : await read((url) => sandbox.directRestore!(url, target));
            if (result.expired === true || result.bytes !== blob.size ||
                ![result.downloadMs, result.extractionMs, result.overlapMs ?? 0, result.waitForTargetMs ?? 0]
                  .every((v) => Number.isSafeInteger(v) && v >= 0) ||
                (result.overlapMs ?? 0) > result.downloadMs)
              throw new ServiceUnavailableException('Invalid download result');
            const acquiredAt = performance.now() - result.extractionMs - (result.waitForTargetMs ?? 0);
            acquisitionDuringReplay = Math.max(0, Math.round(acquiredAt - start));
            timing.transport = 'worker-s3';
            timing.workerDownloadBytes = Number(timing.workerDownloadBytes ?? 0) + blob.size;
            timing.workerDownloadMs = Number(timing.workerDownloadMs ?? 0) + result.downloadMs;
            timing.acquireMs = Math.max(0, Math.round(acquiredAt - directStarted));
            if (parallel) {
              timing.missSignalMs = Math.round(directStarted - restoreStarted);
              timing.workerOverlapMs = result.overlapMs ?? 0;
              timing.workerWaitForTargetMs = result.waitForTargetMs ?? 0;
            }
            sandbox.extractionMs = result.extractionMs;
          };
        } else {
          artifact ??= acquire();
          source = (await artifact).path;
        }
        const beforeReplay = performance.now();
        await this.extractArtifact(sandbox, snapshot, sandboxId, source);
        timing.replayMs = Math.max(0, Math.round(performance.now()-beforeReplay) -
          acquisitionDuringReplay);
        if (sandbox.extractionMs !== undefined) timing.extractMs = sandbox.extractionMs;
        if (sandbox.restoreMode === 'stage') {
          const result = await sandbox.finishRestore!();
          timing.commitMs = result.commitMs;
          timing.launchMs = result.createMs;
          timing.cache = result.built ? 'built' : 'fallback';
          if (!result.built) {
            // The final container can have a different effective user.
            sandbox.rootArchive = false;
            await this.extractArtifact(sandbox, snapshot, sandboxId, source);
          }
        }
      } else if (fromImage) {
        await this.imageService.markUsed(snapshot);
      }
      const registering = performance.now();
      await this.registry.register(sandboxId, containerName, ttlSeconds);
      timing.registerMs = Math.round(performance.now() - registering);
      timing.totalMs = Math.round(performance.now()-restoreStarted);

      await this.sandboxRepo.updateById(
        (sandboxDoc as any)._id.toString(),
        {
          $set: {
            status: SandboxStatus.RUNNING,
            expiresAt: new Date(Date.now() + ttlSeconds * 1000),
            'metadata.restoredFromImage': fromImage || hit || timing.cache === 'built',
            'metadata.restoreTiming': timing,
          },
        },
        scope,
      );

      this.logger.log(
        `Sandbox ${sandboxId} restored from ${restoreScope} snapshot ${snapshotId}` +
          (fromImage || hit || timing.cache === 'built' ? ' (image)' : ' (tarball)'),
      );
    } catch (err) {
      if (allocatingRuntime) {
        const cleanup = await Promise.allSettled([
          this.runtime.remove(containerName),
          this.registry.remove(sandboxId),
        ]);
        for (const result of cleanup) {
          if (result.status === 'rejected') {
            this.logger.error(`Restore cleanup failed for ${sandboxId}: ${result.reason}`);
          }
        }
      }
      await this.sandboxRepo.updateById(
        (sandboxDoc as any)._id.toString(),
        { $set: { status: SandboxStatus.FAILED } },
        scope,
      );
      if (isLinked) {
        await this.snapshotRepo.updateOne(
          { snapshotId, ownerSandboxId: sandboxId } as any,
          { $unset: { ownerSandboxId: '' } },
          scope,
        );
      }
      throw err;
    } finally {
      this.runtime.cancel?.(containerName);
      await artifact?.then((lease) => lease.release()).catch(() => undefined);
    }

    // Bring the snapshot's service back up.
    //
    // Deliberately here, AFTER the filesystem is in place, rather than
    // relying on the container's entrypoint: a tarball restore starts the
    // container and only then unpacks into it, so anything the snapshot
    // changed about the boot path has already been skipped by the time it
    // lands. Running it here is the only point that behaves the same whether
    // the restore came from the image or the tarball.
    const commandStart = performance.now();
    await this.runStartCommand(sandbox, snapshot, sandboxId);
    timing.startCommandMs = Math.round(performance.now() - commandStart);

    const updated = await this.sandboxRepo.findById((sandboxDoc as any)._id.toString(), scope);
    // Hot-reserve sandboxes stay unpublished until they are claimed — the
    // claim path publishes them, and idle pool entries must not hold
    // public subdomains.
    const publishing = performance.now();
    const ready = options.hotReserved
      ? updated!
      : await this.publishIfEnabled(updated!, scope, startup.ingressAttached);
    timing.publishMs = Math.round(performance.now() - publishing);
    timing.readyMs = Math.round(performance.now() - requested);
    // Preserve totalMs (through registration) for existing cluster clients.
    // The final telemetry write must never invalidate a successful restore.
    await this.sandboxRepo.updateById(
      (sandboxDoc as any)._id.toString(),
      { $set: { 'metadata.restoreTiming': timing } },
      scope,
    ).catch(() => this.logger.warn('Restore timing update failed'));
    if (ready?.metadata) ready.metadata.restoreTiming = timing;
    startup.onReady?.();
    return { sandbox: ready, attached: false };
  }

  /**
   * Publish the restored sandbox under its public subdomain when ingress is
   * enabled, persisting subdomain/publicUrl/internalEndpoint on the document.
   * No-op (returns the input) when ingress is disabled or publish fails.
   */
  private async publishIfEnabled(
    sandbox: SandboxDocument,
    scope: ExtensionScope,
    alreadyAttached = false,
  ): Promise<SandboxDocument> {
    if (!this.ingressService?.isEnabled()) return sandbox;
    try {
      const result = await this.ingressService.publish(sandbox, alreadyAttached);
      if (!result) return sandbox;
      await this.sandboxRepo.updateById(
        (sandbox as any)._id.toString(),
        {
          $set: {
            subdomain: result.subdomain,
            publicUrl: result.publicUrl,
            internalEndpoint: result.internalEndpoint,
          },
        },
        scope,
      );
      const refreshed = await this.sandboxRepo.findById(
        (sandbox as any)._id.toString(),
        scope,
      );
      return refreshed ?? sandbox;
    } catch (err) {
      this.logger.warn(
        `Ingress publish failed for ${sandbox.sandboxId}: ${(err as Error).message}`,
      );
      return sandbox;
    }
  }

  private async findFreeHostPort(): Promise<number> {
    return new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.unref();
      srv.on('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        if (!addr || typeof addr === 'string') {
          srv.close(() => reject(new Error('Failed to allocate ephemeral port')));
          return;
        }
        const port = addr.port;
        srv.close((err) => (err ? reject(err) : resolve(port)));
      });
    });
  }

  private versionFilter(version: number): Record<string, any> {
    return version === 0
      ? { $or: [{ persistVersion: 0 }, { persistVersion: null }] }
      : { persistVersion: version };
  }

  private async clearTerminalOwner(snapshot: SnapshotDocument): Promise<void> {
    if (!snapshot.ownerSandboxId) return;
    const owner = await this.sandboxRepo.findOne(
      { sandboxId: snapshot.ownerSandboxId } as any,
      {},
    );
    const live =
      owner &&
      owner.snapshotId === snapshot.snapshotId &&
      [
        SandboxStatus.CREATING,
        SandboxStatus.RUNNING,
        SandboxStatus.STOPPING,
        SandboxStatus.RECOVERY_PENDING,
        SandboxStatus.RECOVERY_STOPPING,
      ].includes(owner.status);
    if (!live)
      await this.snapshotRepo.updateOne(
        {
          snapshotId: snapshot.snapshotId,
          ownerSandboxId: snapshot.ownerSandboxId,
        } as any,
        { $unset: { ownerSandboxId: '' } },
        {},
      );
  }

  async findAll(
    scope: ExtensionScope,
    options?: { limit?: number; offset?: number; sandboxId?: string },
  ): Promise<PaginatedResponse<SnapshotDocument>> {
    const filter: Record<string, any> = {};
    if (options?.sandboxId) filter.sandboxId = options.sandboxId;
    return this.snapshotRepo.find(filter, scope, options);
  }

  async findById(
    id: string,
    scope: ExtensionScope,
  ): Promise<SnapshotDocument> {
    const doc =
      (await this.snapshotRepo.findOne({ snapshotId: id } as any, scope)) ??
      (await this.snapshotRepo.findById(id, scope));
    if (!doc) throw new NotFoundException(`Snapshot ${id} not found`);
    return doc;
  }

  /**
   * Update a snapshot's public identity: its subdomain and whether visiting it
   * revives it. Both are metadata about how the snapshot is served, so nothing
   * here touches the artifact or any running sandbox.
   *
   * A slug change also moves the live routes: a sandbox already serving this
   * snapshot is republished under the new subdomain (the ingress owns the
   * route and the upstream address, so it does the move). Without that, a
   * released slug kept answering from the old sandbox until it died, and the
   * snapshot that took the slug over could not be reached.
   */
  async update(
    id: string,
    dto: UpdateSnapshotDto,
    scope: ExtensionScope,
  ): Promise<SnapshotDocument> {
    const doc = await this.findById(id, scope);

    const set: Record<string, any> = {};
    const unset: Record<string, any> = {};

    if (dto.minReplicas !== undefined) {
      this.checkReplicas(dto.minReplicas, !!restoreKey(doc));
      if (dto.minReplicas === null) unset.minReplicas = '';
      else set.minReplicas = dto.minReplicas;
    }
    if (dto.slug !== undefined) {
      if (dto.slug === null || dto.slug.trim() === '') {
        // Releasing the slug is not "no subdomain": it falls back to the label
        // derived from the id, so the snapshot stays reachable.
        unset.slug = '';
      } else {
        const slug = dto.slug.trim().toLowerCase();
        const clash = await this.snapshotRepo.findBySubdomain(slug);
        if (clash && clash.snapshotId !== doc.snapshotId) {
          throw new ConflictException({
            code: 'SUBDOMAIN_TAKEN',
            message: `Subdomain "${slug}" is already serving snapshot ${clash.snapshotId}`,
          });
        }
        set.slug = slug;
      }
    }

    if (dto.ingressAccess !== undefined) {
      checkLinkMode(this.config.ingress, dto.ingressAccess);
      set.ingressAccess = dto.ingressAccess;
    }
    if (dto.autoRestart !== undefined) set.autoRestart = dto.autoRestart;

    if (dto.startCommand !== undefined) {
      const cmd = dto.startCommand?.trim();
      if (cmd) set.startCommand = cmd;
      else unset.startCommand = '';
    }

    if (!Object.keys(set).length && !Object.keys(unset).length) return doc;

    const update: Record<string, any> = {};
    if (Object.keys(set).length) update.$set = set;
    if (Object.keys(unset).length) update.$unset = unset;

    try {
      await this.snapshotRepo.updateById((doc as any)._id.toString(), update, scope);
    } catch (err) {
      // The unique index is the real arbiter: two concurrent updates can both
      // pass the check above and only one can win.
      if ((err as any)?.code === 11000) {
        throw new ConflictException({
          code: 'SUBDOMAIN_TAKEN',
          message: `Subdomain "${set.slug}" is already taken`,
        });
      }
      throw err;
    }

    if (dto.minReplicas !== undefined) this.prewarmer?.wake();
    const slugChanged =
      dto.slug !== undefined && (set.slug ?? null) !== (doc.slug ?? null);
    if (slugChanged && this.ingressService) {
      const moved = await this.ingressService
        .republishSnapshot(doc.snapshotId)
        .catch((err) => {
          this.logger.warn(
            `Could not move the routes of snapshot ${doc.snapshotId} to its ` +
              `new subdomain: ${(err as Error).message}`,
          );
          return 0;
        });
      if (moved) {
        this.logger.log(
          `Moved ${moved} running sandbox(es) of snapshot ${doc.snapshotId} ` +
            `to subdomain ${set.slug ?? '(derived)'}`,
        );
      }
    }

    return this.findById(id, scope);
  }

  async destroy(id: string, scope: ExtensionScope): Promise<void> {
    const doc = await this.findById(id, scope);
    await this.clearTerminalOwner(doc);
    const claimed = await this.snapshotRepo.updateOne(
      {
        snapshotId: doc.snapshotId,
        status: {
          $in: [SnapshotStatus.READY, SnapshotStatus.FAILED, SnapshotStatus.DELETING],
        },
        ownerSandboxId: null,
        saveState: { $ne: SnapshotSaveState.SAVING },
      } as any,
      { $set: { status: SnapshotStatus.DELETING } },
      scope,
    );
    if (!claimed)
      throw new ConflictException({
        code: 'SNAPSHOT_IN_USE',
        message: 'Close or discard the owning session and wait for captures before deleting.',
      });
    // Legacy sessions do not carry ownerSandboxId. The deleting claim fences
    // new restores/saves before checking these existing owners.
    if (await this.sandboxRepo.findOwningSandbox(doc.snapshotId)) {
      await this.snapshotRepo.updateOne(
        { snapshotId: doc.snapshotId, status: SnapshotStatus.DELETING } as any,
        { $set: { status: doc.status } },
        scope,
      );
      throw new ConflictException({
        code: 'SNAPSHOT_IN_USE',
        message: 'A session still owns this snapshot.',
      });
    }

    // Best-effort: a sandbox restored from this image still holds it and the
    // daemon will refuse. The cache sweep reclaims it once that sandbox is
    // gone, so a failure here leaks nothing permanently.
    await this.imageService
      .discard(doc)
      .catch((err) =>
        this.logger.warn(
          `Could not drop image for snapshot ${doc.snapshotId}: ${(err as Error).message}`,
        ),
      );

    for (const artifact of [
      claimed.remoteArtifact, claimed.recoveryGeneration?.artifact,
      ...(claimed.retiredArtifacts ?? []).map(item => item.artifact),
    ]) if (artifact) await this.deleteArtifact(artifact);
    const onDiskPath = this.resolveSnapshotPath(claimed.snapshotPath);
    this.retireLocal(claimed, onDiskPath);
    try {
      if (existsSync(onDiskPath)) {
        unlinkSync(onDiskPath);
      }
    } catch (err) {
      this.logger.warn(
        `Failed to delete snapshot file ${onDiskPath}: ${(err as Error).message}`,
      );
    }

    await this.snapshotRepo.deleteById((doc as any)._id.toString(), scope);
    this.logger.log(`Snapshot ${doc.snapshotId} destroyed`);
  }

  // ---------------------------------------------------------------------------
  // ZIP export / import
  // ---------------------------------------------------------------------------

  /**
   * Stream the snapshot contents as a ZIP archive. The on-disk tarball is
   * converted entry by entry, so memory stays flat for large snapshots.
   * Symlinks/devices have no ZIP representation and are skipped (logged).
   */
  async downloadAsZip(
    id: string,
    scope: ExtensionScope,
  ): Promise<{ stream: Readable; filename: string }> {
    const doc = await this.findById(id, scope);
    if (doc.status !== SnapshotStatus.READY) {
      throw new BadRequestException(
        `Snapshot is not ready (status: ${doc.status})`,
      );
    }

    if ((doc.tarballVersion ?? doc.persistVersion ?? 0) < (doc.persistVersion ?? 0)) {
      throw new ConflictException('Latest snapshot archive is still pending');
    }
    const codec: Codec = doc.compression === 'zstd' ? 'zstd' : 'gzip';
    if (
      codec === 'zstd' &&
      typeof (zlib as any).createZstdDecompress !== 'function'
    ) {
      throw new BadRequestException(
        'This snapshot is zstd-compressed but the server Node build has no zstd support',
      );
    }

    const lease = await this.acquireArtifact(doc);
    const { outputStream, done } = tarballToZipStream(lease.path, codec);
    done.finally(() => lease.release())
      .then(({ files, skipped }) => {
        if (skipped > 0) {
          this.logger.warn(
            `ZIP export of snapshot ${doc.snapshotId}: ${skipped} non-file entries (symlinks/devices) were skipped (${files} files exported)`,
          );
        }
      })
      .catch((err) =>
        this.logger.error(
          `ZIP export of snapshot ${doc.snapshotId} failed mid-stream: ${(err as Error).message}`,
        ),
      );

    const safeName = (doc.name || 'snapshot').replace(/[^\w.-]+/g, '_');
    return { stream: outputStream, filename: `${safeName}-${doc.snapshotId}.zip` };
  }

  /**
   * Create a workdir-scope snapshot from an uploaded ZIP of files: the archive
   * is repacked into the tar.gz layout restore expects, so its entries land in
   * the working directory of any sandbox restored from it. The document
   * self-references `sandboxId` (there is no source sandbox) and is flagged
   * with `metadata.importedFromZip`.
   */
  async importFromZip(
    file: Express.Multer.File,
    dto: ImportSnapshotDto,
    scope: ExtensionScope,
  ): Promise<SnapshotDocument> {
    if (!file) {
      throw new BadRequestException("multipart field 'file' is required");
    }

    const snapshotId = nanoid(12);
    const snapshotPath = join(SNAPSHOTS_DIR, `${snapshotId}.tar.gz`);

    try {
      checkLinkMode(this.config.ingress, dto.ingressAccess);
      await this.resourceUsage.assertDiskAvailable();
      const { files } = await zipToTarGz(file.path, snapshotPath, {
        bytes: (this.config.uploads?.maxExpandedSnapshotMb ?? 2048) * 1024 ** 2,
        entries: this.config.uploads?.maxSnapshotEntries ?? 100000,
      });
      const remoteArtifact = this.remote
        ? await this.remote.upload(snapshotId, snapshotPath)
        : await this.runtime.storePinned?.(snapshotPath);

      let sizeBytes = 0;
      try {
        sizeBytes = statSync(snapshotPath).size;
      } catch {}

      const doc = await this.snapshotRepo.create(
        {
          snapshotId,
          sandboxId: snapshotId,
          ingressAccess: dto.ingressAccess,
          name: dto.name || `imported-${snapshotId}`,
          description: dto.description || '',
          status: SnapshotStatus.READY,
          image: dto.image || this.config.defaults.defaultImage,
          workdir: dto.workdir || '/workspace',
          scope: 'workdir',
          compression: 'gzip',
          cpus: this.config.defaults.defaultCpus,
          memoryMib: this.config.defaults.defaultMemoryMib,
          envVars: {},
          ports: {},
          snapshotPath,
          remoteArtifact,
          sizeBytes,
          metadata: {
            importedFromZip: true,
            originalFilename: file.originalname,
            fileCount: files,
          },
        } as any,
        scope,
      );

      if (remoteArtifact) this.discardCapture(snapshotPath);
      this.prewarmer?.wake();
      this.logger.log(
        `Snapshot ${snapshotId} imported from ZIP '${file.originalname}' (${files} files, ${sizeBytes} bytes)`,
      );
      return doc;
    } catch (err) {
      try {
        if (existsSync(snapshotPath)) unlinkSync(snapshotPath);
      } catch {}
      if (err instanceof BadRequestException) throw err;
      throw new BadRequestException(`Could not import ZIP: ${(err as Error).message}`);
    } finally {
      try {
        if (file?.path && existsSync(file.path)) unlinkSync(file.path);
      } catch {}
    }
  }

  /**
   * Persist the current sandbox filesystem state back to its linked snapshot.
   * Called automatically when a snapshot-linked sandbox is stopped or expires.
   * Re-captures with the same scope/codec the snapshot was created with.
   */
  async persistToSnapshot(
    sandboxDoc: SandboxDocument,
    targetSnapshotId?: string,
    options: PersistOptions = {},
  ): Promise<SnapshotSaveOutcome> {
    const startedAt = Date.now();
    // Callers may name the snapshot instead of relying on the link the sandbox
    // was restored with — the only way to save a sandbox restored unlinked.
    const snapshotId = targetSnapshotId ?? sandboxDoc.snapshotId;
    if (!snapshotId) return 'skipped';

    let snapshotDoc: SnapshotDocument | null;
    try {
      snapshotDoc = await this.snapshotRepo.findOne({ snapshotId } as any, {});
    } catch {
      return 'failed';
    }

    if (!snapshotDoc || snapshotDoc.status !== SnapshotStatus.READY) {
      this.logger.warn(`Snapshot ${snapshotId} not found or not ready, skipping persist`);
      return 'skipped';
    }

    // A save writes the sandbox's WHOLE filesystem back, so one made from a
    // base the snapshot has since moved past does not merge with what came
    // after — it erases it. Refusing costs this session's work; proceeding
    // costs somebody else's, already saved, with nobody told either way.
    //
    // `baseVersion` is only compared when the sandbox has one: a sandbox that
    // predates the field, or one saving into a snapshot it was not restored
    // from (`targetSnapshotId`), has nothing meaningful to compare.
    const baseVersion = (sandboxDoc.metadata as any)?.baseVersion;
    const currentVersion = snapshotDoc.persistVersion ?? 0;
    if (
      typeof baseVersion === 'number' &&
      (snapshotId === sandboxDoc.snapshotId ||
        snapshotId === sandboxDoc.metadata?.restoredFrom) &&
      currentVersion > baseVersion
    ) {
      const message =
        `Refusing to save sandbox ${sandboxDoc.sandboxId} into snapshot ` +
        `${snapshotId}: it started from version ${baseVersion} and the snapshot ` +
        `is now at ${currentVersion}. Saving would overwrite the ` +
        `${currentVersion - baseVersion} version(s) written since.`;
      this.logger.error(message);
      await this.snapshotRepo
        .updateById(
          (snapshotDoc as any)._id.toString(),
          {
            $set: {
              'metadata.lastSaveError': message,
              'metadata.lastSaveErrorAt': new Date().toISOString(),
              'metadata.lastSaveErrorFrom': sandboxDoc.sandboxId,
            },
          },
          {},
        )
        .catch(() => undefined);
      return 'conflict';
    }

    // Explicit saves to unrelated snapshots require an expected version. A
    // caller naming its linked/origin snapshot must still pass the base guard.
    const sameOrigin =
      snapshotId === sandboxDoc.snapshotId || snapshotId === sandboxDoc.metadata?.restoredFrom;
    if (!sameOrigin && options.expectedVersion !== currentVersion) return 'conflict';
    if (await this.sandboxRepo.findOwningSandbox(snapshotId, sandboxDoc.sandboxId))
      return 'conflict';
    await this.clearTerminalOwner(snapshotDoc);

    // Claim the snapshot before touching anything. Two sessions saving into the
    // same snapshot would interleave their tars over one file; the loser is
    // told so rather than silently corrupting the winner's artifact.
    const attempt = this.journal ? { id: randomUUID() } : undefined;
    const claimed = await this.snapshotRepo.updateOne(
      {
        snapshotId: snapshotDoc.snapshotId,
        status: SnapshotStatus.READY,
        ownerSandboxId: { $in: [null, sandboxDoc.sandboxId] },
        ...this.versionFilter(currentVersion),
        saveState: { $ne: SnapshotSaveState.SAVING },
      } as any,
      {
        $set: {
          saveState: SnapshotSaveState.SAVING,
          ...(attempt && { saveId: attempt.id }),
          savingSince: new Date(),
          savingSandboxId: sandboxDoc.sandboxId,
          saveStage: SnapshotSaveStage.CLAIMING,
          saveStageSince: new Date(),
        },
      },
      {},
    );
    if (!claimed) {
      this.logger.warn(
        `Snapshot ${snapshotDoc.snapshotId} is already being saved by ` +
          `${snapshotDoc.savingSandboxId ?? 'another sandbox'}; skipping ` +
          `persist from ${sandboxDoc.sandboxId}`,
      );
      return 'conflict';
    }
    snapshotDoc = claimed;

    // Mirrored on the sandbox so stop/destroy can refuse to tear down a
    // container whose filesystem is being read right now.
    try {
      await this.markSandboxSaving(sandboxDoc, snapshotDoc.snapshotId, attempt?.id);
    } catch {
      await this.releaseSnapshotSave(snapshotDoc, sandboxDoc, false);
      return 'conflict';
    }

    const persistScope: SnapshotScope = (snapshotDoc.scope as SnapshotScope) ?? 'workdir';
    const codec: Codec = (snapshotDoc.compression as Codec) ?? 'gzip';

    // Always write to the canonical (current) location even if the snapshot
    // was originally created under the legacy path.
    const targetPath = this.remote
      ? join(SNAPSHOTS_DIR, snapshotDoc.snapshotId + '.' + this.extFor(persistScope, codec))
      : snapshotDoc.snapshotPath.replace(
          '/.microsandbox/snapshots/',
          '/.devic-sandbox/snapshots/',
        );
    const tmpPath = this.tempCapturePath(targetPath, sandboxDoc.sandboxId);

    try {
      this.logger.log(
        `Persisting sandbox ${sandboxDoc.sandboxId} to ${persistScope} snapshot ${snapshotDoc.snapshotId}...`,
      );

      const containerName = (await this.registry.get(sandboxDoc.sandboxId)) ?? sandboxDoc.name;
      const handle = await this.runtime.get(containerName);
      if (!handle || handle.status !== 'running') {
        this.logger.warn(
          `Sandbox ${sandboxDoc.sandboxId} not running (status: ${handle?.status ?? 'missing'}), skipping persist`,
        );
        return 'skipped';
      }
      const sandbox = await handle.connect();

      // Seal the writable layer instead of walking, tarring and replaying it.
      // Returns null when it declines or fails, and the tarball path below runs
      // exactly as it always has — the artifact of record is never at risk.
      if (snapshotDoc.remoteArtifact && !snapshotDoc.remoteArtifact.pin) this.requireRemote();
      const committed = this.remote
        ? null
        : await this.persistByCommit(
            snapshotDoc,
            sandboxDoc,
            sandbox,
            containerName,
            persistScope,
            startedAt,
            options,
          );
      if (committed) return committed;

      if (targetPath !== snapshotDoc.snapshotPath && !existsSync(SNAPSHOTS_DIR)) {
        mkdirSync(SNAPSHOTS_DIR, { recursive: true });
      }

      await this.setSaveStage(snapshotDoc, SnapshotSaveStage.CAPTURING);

      let deletes: string[] = [];
      let captureMeta: Record<string, any> = {};

      if (persistScope === 'full') {
        const result = await this.captureFullToHost(
          sandbox,
          sandboxDoc.workdir,
          sandboxDoc.sandboxId,
          codec,
          tmpPath, attempt, sandboxDoc.browserEnabled ? 'browser' : 'native',
        );
        deletes = result.deletes;
        captureMeta = result.stats;
      } else {
        await this.captureWorkdirToHost(
          sandbox,
          sandboxDoc.workdir,
          sandboxDoc.sandboxId,
          tmpPath, attempt,
        );
      }

      if (attempt) {
        const saved = await this.publishCapture(snapshotDoc, sandboxDoc, attempt, tmpPath,
          targetPath, persistScope === 'full' ? { deletes: this.capDeletes(deletes), stats: captureMeta } : undefined);
        await this.advanceBaseVersion(sandboxDoc, saved.persistVersion, snapshotDoc.snapshotId);
        this.scheduleImage(saved, tmpPath);
        return 'saved';
      }

      const local = !this.remote && !this.runtime.storePinned && !!this.runtime.captureFilesystem;
      const publicationPath = local
        ? join(dirname(targetPath), 'generation-' + randomUUID() + '.' + this.extFor(persistScope, codec))
        : targetPath;
      if (persistScope === 'full') this.capDeletes(deletes);
      const artifact = await this.stageCapture(
        tmpPath,
        publicationPath,
        snapshotDoc.snapshotId,
        sandboxDoc.name,
        false,
        snapshotDoc.remoteArtifact?.pin,
      );
      const { sizeBytes } = artifact;

      const patch = {
          $set: {
            ...artifact,
            snapshotPath: publicationPath,
            ...(local ? { previousLocal: {
              path: this.resolveSnapshotPath(snapshotDoc.snapshotPath),
              version: snapshotDoc.tarballVersion ?? snapshotDoc.persistVersion ?? 0,
            }, archiveFailures: 0 } : {}),
            'metadata.lastPersistedFrom': sandboxDoc.sandboxId,
            'metadata.lastPersistedAt': new Date().toISOString(),
            'metadata.currentCwd': sandboxDoc.currentCwd,
            // A previous failure is history now.
            'metadata.lastSaveError': null,
            'metadata.lastSaveErrorAt': null,
            lastSaveMethod: 'tarball',
            lastSaveDurationMs: Date.now() - startedAt,
            // This path IS the tarball, so it is current by construction.
            tarballVersion: (snapshotDoc.persistVersion ?? 0) + 1,
            ...(persistScope === 'full'
              ? {
                  'metadata.deletes': this.capDeletes(deletes),
                  'metadata.fullCapture': captureMeta,
                }
              : {}),
          },
          // The tarball just changed, so any existing image is now stale.
          // Bumping first means a restore landing between here and the rebuild
          // sees a version mismatch and falls back to the tarball rather than
          // serving the previous contents.
          $inc: { persistVersion: 1 },
          ...(local ? { $unset: { archiveAttempt: '', archiveRetryAt: '' } } : {}),
        };
      const persisted = local
        ? await this.snapshotRepo.updateOne({
            _id: snapshotDoc._id, ...this.versionFilter(snapshotDoc.persistVersion ?? 0),
            status: SnapshotStatus.READY, ownerSandboxId: snapshotDoc.ownerSandboxId ?? null,
            saveState: SnapshotSaveState.SAVING, savingSandboxId: sandboxDoc.sandboxId,
          } as any, patch, {})
        : await this.snapshotRepo.updateById((snapshotDoc as any)._id.toString(), patch, {});

      if (!persisted) {
        if (local) this.discardCapture(publicationPath);
        throw new Error('Snapshot disappeared during save');
      }
      // Release the previous generation only after publishing the new pointer.
      if (snapshotDoc.remoteArtifact) {
        await this.deleteArtifact(snapshotDoc.remoteArtifact).catch(() =>
          this.logger.warn('Could not retire the previous remote snapshot generation'),
        );
      } else if (local) {
        this.retireLocal(snapshotDoc, this.resolveSnapshotPath(snapshotDoc.snapshotPath));
      } else if (this.remote || targetPath !== snapshotDoc.snapshotPath) {
        this.discardCapture(snapshotDoc.snapshotPath);
      }
      this.logger.log(
        `Snapshot ${snapshotDoc.snapshotId} updated from sandbox ${sandboxDoc.sandboxId} (${(sizeBytes / 1024).toFixed(1)} KB)`,
      );

      await this.advanceBaseVersion(
        sandboxDoc,
        (snapshotDoc.persistVersion ?? 0) + 1,
        snapshotDoc.snapshotId,
      );

      // Only now, with the tarball renamed into place, can a rebuild publish an
      // image: it replays the artifact of record, so scheduling it any earlier
      // would bake the PREVIOUS capture under the new persistVersion.
      this.scheduleImage(persisted, tmpPath);
      return 'saved';
    } catch (err) {
      const message = (err as Error).message;
      this.logger.error(`Failed to persist snapshot ${snapshotDoc.snapshotId}: ${message}`);
      if (attempt) {
        await this.journal!.abort(snapshotDoc.snapshotId, attempt.id, message)
          .catch(() => this.logger.warn('Save pending reconciliation'));
        return 'failed';
      }
      // Nobody is waiting on this call any more — it runs after the response
      // went out — so the failure has to be readable from the snapshot itself,
      // or the session's work is lost without anyone being told.
      try {
        await this.snapshotRepo.updateById(
          (snapshotDoc as any)._id.toString(),
          {
            $set: {
              'metadata.lastSaveError': message,
              'metadata.lastSaveErrorAt': new Date().toISOString(),
              'metadata.lastSaveErrorFrom': sandboxDoc.sandboxId,
            },
          },
          {},
        );
      } catch {}
      return 'failed';
    } finally {
      this.discardCapture(tmpPath);
      await this.releaseSnapshotSave(snapshotDoc, sandboxDoc);
    }
  }

  /**
   * Save by sealing the sandbox's writable layer as the snapshot's image.
   *
   * Returns the outcome when it took the save, or `null` to decline — in which
   * case the caller runs the tarball path unchanged. Declining is not failure:
   * it is how a workdir snapshot, a runtime without commits, or a layer stack
   * that has run out of headroom keeps working exactly as before.
   *
   * Why this is the fast path: the runtime already holds the delta as the
   * container's writable layer. The tarball path re-derives it by walking the
   * filesystem, tarring it, compressing it, copying it out, and then replaying
   * it into a fresh container to rebuild the image — measured ~115 s against
   * 14.9 s for a 1.2 GB delta, of which 83.8 s was gzip alone.
   *
   * It also removes the window this design has always had. The tarball path
   * bumps `persistVersion` when the artifact lands and rebuilds the image
   * afterwards, so for ~30 s the image is stale, `isUsable()` says no, and
   * every restore falls back to replaying a tarball. Here the commit IS the new
   * version: one write, no window.
   */
  private async persistByCommit(
    snapshotDoc: SnapshotDocument,
    sandboxDoc: SandboxDocument,
    sandbox: RuntimeSandbox,
    containerName: string,
    persistScope: SnapshotScope,
    startedAt: number,
    options: PersistOptions,
  ): Promise<SnapshotSaveOutcome | null> {
    if (persistScope !== 'full' || snapshotDoc.browserEnabled) return null;

    const docId = (snapshotDoc as any)._id.toString();

    // Everything below is inside the net, guards included: this method promises
    // that declining costs nothing, and a guard that threw would instead take
    // down a save the tarball path was perfectly able to complete.
    let publishing = false;
    try {
      if (!this.imageService.canCommitLive()) return null;
      // Limit outstanding local generations only when explicitly configured.
      // Decline the commit before mutating the image or its version.
      const threshold = this.config.snapshots?.imageCache?.consolidateAtTarballLag;
      if (this.runtime.captureFilesystem && threshold && Number.isSafeInteger(threshold) &&
          threshold > 0 && this.imageService.tarballLag(snapshotDoc) >= threshold) {
        return null;
      }

      // Committing on top of an image that is already deep would produce one
      // the runtime refuses to start. Hand this save to the tarball path and
      // let the consolidation pass give the headroom back.
      if (this.imageService.isOutOfLayerHeadroom(snapshotDoc)) {
        this.logger.log(
          `Snapshot ${snapshotDoc.snapshotId} has ${snapshotDoc.imageLayers} layers; ` +
            'saving via the tarball and scheduling a consolidation',
        );
        this.imageService.scheduleConsolidation(snapshotDoc);
        return null;
      }

      // Only for a sandbox that is being torn down: the caches are
      // regenerable, but deleting them under a session that is still running
      // is not this code's call to make.
      if (options.terminal) {
        await this.setSaveStage(snapshotDoc, SnapshotSaveStage.CLEANING);
        await this.dropRegenerableCaches(sandbox, snapshotDoc.snapshotId);
      }

      await this.setSaveStage(snapshotDoc, SnapshotSaveStage.COMMITTING);
      const ref = this.imageService.refFor(snapshotDoc.snapshotId) +
        (this.runtime.captureFilesystem ? '.g-' + nanoid(16) : '');
      const info = await this.runtime.commitImage!(containerName, ref, {
        labels: { 'devic-sandbox.snapshot': snapshotDoc.snapshotId },
        // The freeze lasts the whole commit. Free for a container about to be
        // destroyed; not something to inflict on one still serving requests.
        pause: options.terminal === true,
      });

      // The claim makes this the only writer, so the next version can be
      // computed and written rather than incremented — which is what lets the
      // image and the version it describes land in a single update.
      const nextVersion = (snapshotDoc.persistVersion ?? 0) + 1;

      // First commit-based save of a snapshot that predates the field: the
      // tarball sitting on disk holds the version we are about to leave behind,
      // so record that rather than let it stay unset. Without this the lag is
      // unknowable from the document alone, and the reader has to keep guessing
      // forever.
      const backfillTarballVersion =
        snapshotDoc.tarballVersion === undefined ||
        snapshotDoc.tarballVersion === null
          ? { tarballVersion: snapshotDoc.persistVersion ?? 0 }
          : {};

      const patch = {
          $set: {
            archiveState: 'local_committed',
            archiveFailures: 0,
            imageDigest: info.id,
            ...backfillTarballVersion,
            persistVersion: nextVersion,
            imageState: 'ready',
            imageRef: info.ref,
            imageSourceVersion: nextVersion,
            imageBuiltAt: new Date(),
            imageSizeBytes: info.uniqueSizeBytes,
            imageLayers: info.layers,
            imageGeneration: (snapshotDoc.imageGeneration ?? 0) + 1,
            lastSaveMethod: 'commit',
            lastSaveDurationMs: Date.now() - startedAt,
            'metadata.lastPersistedFrom': sandboxDoc.sandboxId,
            'metadata.lastPersistedAt': new Date().toISOString(),
            'metadata.currentCwd': sandboxDoc.currentCwd,
            'metadata.lastSaveError': null,
            'metadata.lastSaveErrorAt': null,
          },
          $unset: { archiveAttempt: '', archiveRetryAt: '' },
        };
      // Never fall through to a second write on a lost publication response.
      publishing = true;
      const persisted = this.runtime.captureFilesystem
        ? await this.snapshotRepo.updateOne({
            _id: docId, ...this.versionFilter(snapshotDoc.persistVersion ?? 0),
            status: SnapshotStatus.READY, ownerSandboxId: snapshotDoc.ownerSandboxId ?? null,
            saveState: SnapshotSaveState.SAVING, savingSandboxId: sandboxDoc.sandboxId,
          } as any, patch, {})
        : await this.snapshotRepo.updateById(docId, patch, {});
      if (!persisted) return 'conflict';

      this.logger.log(
        `Snapshot ${snapshotDoc.snapshotId} committed from sandbox ` +
          `${sandboxDoc.sandboxId} (${info.layers} layers, ` +
          `${(info.uniqueSizeBytes / 1048576).toFixed(1)} MB unique, ` +
          `${Date.now() - startedAt} ms)`,
      );

      await this.advanceBaseVersion(
        sandboxDoc,
        nextVersion,
        snapshotDoc.snapshotId,
      );

      // The tarball is now behind. It stays the artifact of record — export,
      // backups and migration all read it — so the background pass refreshes
      // it, and until it does `tarballVersion` says how far behind it is.
      if (persisted) this.imageService.scheduleConsolidation(persisted);
      return 'saved';
    } catch (err) {
      if (publishing) throw err;
      // The tarball on disk is untouched and still restorable, so the honest
      // move is to fall through to the path that produces it rather than fail
      // the save over an optimisation.
      this.logger.warn(
        `Commit-based save of snapshot ${snapshotDoc.snapshotId} failed, ` +
          `falling back to the tarball: ${(err as Error).message}`,
      );
      return null;
    }
  }

  /**
   * Delete the caches a full snapshot excludes, before the layer is sealed.
   *
   * The tarball path filters these out of its file list; a commit has no list,
   * so they have to leave the container. Never throws: an image carrying a
   * package cache is worse than it needs to be, not broken.
   */
  private async dropRegenerableCaches(
    sandbox: RuntimeSandbox,
    snapshotId: string,
  ): Promise<void> {
    const prefixes = cleanupPrefixes({
      cleanup: this.config.snapshots?.cleanup ?? 'conservative',
      extra: this.config.snapshots?.excludePaths,
    });
    if (!prefixes.length) return;
    try {
      const res = await sandbox.exec(
        `rm -rf ${prefixes.map((p) => sh(p)).join(' ')} 2>/dev/null; exit 0`,
      );
      if (res.code !== 0) {
        this.logger.debug(
          `Cache cleanup for ${snapshotId} exited ${res.code}: ${res.stderr}`,
        );
      }
    } catch (err) {
      this.logger.debug(
        `Cache cleanup for ${snapshotId} failed: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Rebuild a snapshot's tarball from its image, so the portable artifact
   * catches up with what a commit-based save published.
   *
   * The tarball is not an optimisation: `downloadAsZip`, backups and moving a
   * snapshot between hosts all read it, and it is the copy that survives the
   * daemon losing its images. A commit-based save leaves it behind by one
   * version, and this is what closes that gap.
   *
   * Runs against a throwaway container of the image rather than the original
   * sandbox, which by now is usually gone — and would be the wrong source
   * anyway, since the image is what the version describes.
   */
  private async refreshTarballFromImage(
    snapshot: SnapshotDocument,
  ): Promise<SnapshotDocument | null> {
    const version = snapshot.persistVersion ?? 0;
    const imageRef = snapshot.imageRef;
    if (!imageRef) return null;

    const attempt = randomUUID();
    const helper = `snaptar-${nanoid(10)}`;
    const codec: Codec = (snapshot.compression as Codec) ?? 'gzip';
    const old = this.resolveSnapshotPath(snapshot.snapshotPath);
    const target = join(dirname(old), `generation-${attempt}.${this.extFor('full', codec)}`);
    const tmp = this.tempCapturePath(target, helper);
    const generation = {
      _id: snapshot._id, status: SnapshotStatus.READY, persistVersion: version,
      imageRef, imageSourceVersion: version, imageGeneration: snapshot.imageGeneration ?? null,
      tarballVersion: snapshot.tarballVersion, snapshotPath: snapshot.snapshotPath,
      imageDigest: snapshot.imageDigest ?? null, imageState: 'ready', remoteArtifact: null,
    };
    const claim = await this.snapshotRepo.updateOne({
      ...generation, ownerSandboxId: snapshot.ownerSandboxId ?? null,
      // Never replace a different foreground writer's progress marker.
      ...(snapshot.saveState === SnapshotSaveState.SAVING && snapshot.savingSandboxId
        ? { $or: [{ saveState: SnapshotSaveState.IDLE }, { saveState: SnapshotSaveState.SAVING,
            savingSandboxId: snapshot.savingSandboxId, saveStage: SnapshotSaveStage.COMMITTING }] }
        : { saveState: { $ne: SnapshotSaveState.SAVING } }),
      archiveAttempt: snapshot.archiveAttempt ?? null,
    } as any, { $set: { archiveAttempt: attempt, archiveState: 'archiving',
      saveStage: SnapshotSaveStage.TARBALL, saveStageSince: new Date() } }, {});
    if (!claim) return null;
    const match = { ...generation, archiveAttempt: attempt };
    let created = false;
    try {
      let result: { deletes: string[]; stats: Record<string, any> };
      let expected: CaptureAttempt['stored'];
      if (this.runtime.captureFilesystem) {
        const measured: CaptureAttempt = { id: attempt };
        const report = await this.runtime.captureFilesystem({
          image: imageRef, base: snapshot.image, snapshotId: snapshot.snapshotId,
          expectedId: snapshot.imageDigest,
        }, this.captureOptions(codec), tmp, measured);
        expected = measured.stored;
        if (!expected) throw Error('Missing capture checksum');
        if (!report) throw Error('Image export unavailable');
        result = this.captureResult(report, codec);
      } else {
        // Compatibility with runtimes without a stopped export capability.
        await this.runtime.create({
          name: helper, image: imageRef, workdir: snapshot.workdir,
          cpus: snapshot.cpus, memoryMib: snapshot.memoryMib,
          env: snapshot.envVars ?? {}, networkPolicy: 'deny-all', baselineImage: snapshot.image,
        });
        created = true;
        const handle = await this.runtime.get(helper);
        if (!handle) throw Error('Capture helper unavailable');
        result = await this.captureFullToHost(await handle.connect(), snapshot.workdir, helper, codec, tmp);
      }
      const deletes = this.capDeletes(result.deletes);
      const digest = await this.sealLocal(tmp, target, expected);
      // Never overwrite the referenced file. A stale completion is allowed
      // to abandon only its own unique file, not a subsequent generation.
      const exact = {
        ...match, saveState: { $ne: SnapshotSaveState.SAVING }, savingSandboxId: null,
      };
      const publish = (owner: string | null) => this.snapshotRepo.updateOne({
        ...exact, ownerSandboxId: owner,
      } as any, {
        $set: {
          snapshotPath: target, sizeBytes: digest.size, tarballVersion: version,
          previousLocal: { path: old, version: snapshot.tarballVersion },
          archiveState: 'verified', archiveSha256: digest.sha256, archiveFailures: 0,
          'metadata.deletes': deletes, 'metadata.fullCapture': result.stats,
        },
        $unset: { archiveAttempt: '', archiveRetryAt: '', saveStage: '', saveStageSince: '' },
      }, {});
      let updated = await publish(snapshot.ownerSandboxId ?? null);
      // A new session can acquire the same immutable generation during
      // capture. Retry once with its observed owner, only for a digest-pinned
      // export with a verified checksum. Never write the owner itself.
      if (!updated && snapshot.imageDigest && /^sha256:[a-f0-9]{64}$/.test(snapshot.imageDigest) &&
          this.runtime.captureFilesystem && expected) {
        const current = await this.snapshotRepo.findOne(exact as any, {});
        if (current && current.ownerSandboxId !== snapshot.ownerSandboxId) {
          updated = await publish(current.ownerSandboxId ?? null);
        }
      }
      if (!updated) {
        this.discardCapture(target);
        throw Error('Publication superseded');
      }
      this.retireLocal(snapshot, old);
      return updated;
    } catch {
      const failures = (claim.archiveFailures ?? 0) + 1;
      const retryAt = new Date(Date.now() + Math.min(3600000, 30000 * 2 ** Math.min(failures - 1, 7)));
      await this.snapshotRepo.updateOne(match as any, {
        $set: { archiveState: failures >= 3 ? 'recovery_required' : 'retrying',
          archiveFailures: failures, archiveRetryAt: retryAt },
        $unset: { archiveAttempt: '' },
      }, {});
      await this.snapshotRepo.updateOne({ ...generation, archiveAttempt: null,
        saveStage: SnapshotSaveStage.TARBALL } as any,
        { $unset: { saveStage: '', saveStageSince: '' } }, {});
      this.logger.warn(`Portable snapshot v${version} not published, retry scheduled`);
      return null;
    } finally {
      this.discardCapture(tmp);
      if (created) await this.runtime.remove(helper).catch(() => undefined);
    }
  }

  private async setSaveStage(
    snapshotDoc: SnapshotDocument,
    stage: SnapshotSaveStage,
  ): Promise<void> {
    await this.snapshotRepo
      .updateById(
        (snapshotDoc as any)._id.toString(),
        { $set: { saveStage: stage, saveStageSince: new Date() } },
        {},
      )
      .catch(() => undefined);
  }

  /**
   * Move the sandbox's base forward to the version it just wrote.
   *
   * Without this every save after the first would conflict with itself: the
   * sandbox's base would still name the version it was restored from while the
   * snapshot sits at the one this very sandbox just published.
   */
  private async advanceBaseVersion(
    sandboxDoc: SandboxDocument,
    version: number,
    snapshotId: string,
  ): Promise<void> {
    if (
      snapshotId !== sandboxDoc.snapshotId &&
      snapshotId !== sandboxDoc.metadata?.restoredFrom
    )
      return;
    await this.sandboxRepo
      .updateById(
        (sandboxDoc as any)._id.toString(),
        { $set: { 'metadata.baseVersion': version } },
        {},
      )
      .catch(() => undefined);
    if (sandboxDoc.metadata) {
      (sandboxDoc.metadata as any).baseVersion = version;
    }
  }

  /** Flag the sandbox as being captured, so stop/destroy refuse to kill it. */
  private async markSandboxSaving(
    sandboxDoc: SandboxDocument,
    snapshotId: string,
    attemptId?: string,
  ): Promise<void> {
    const claimed = await this.sandboxRepo.updateOne(
      {
        sandboxId: sandboxDoc.sandboxId,
        status: { $in: [SandboxStatus.RUNNING, SandboxStatus.STOPPING] },
        savingSnapshotId: { $in: [null, ''] },
      } as any,
      { $set: { savingSnapshotId: snapshotId, ...(attemptId && { savingAttemptId: attemptId }) } },
      {},
    );
    if (!claimed)
      throw new ConflictException('Sandbox is not available for capture');
    sandboxDoc.savingSnapshotId = snapshotId;
  }

  /** Clear the capture flag on the sandbox. Never throws. */
  private async clearSandboxSaving(sandboxDoc: SandboxDocument, attemptId?: string): Promise<void> {
    if (attemptId) {
      await this.sandboxRepo.updateOne(
        { sandboxId: sandboxDoc.sandboxId, savingAttemptId: attemptId },
        { $unset: { savingSnapshotId: '', savingAttemptId: '' } }, {},
      ).catch(() => this.logger.warn('Could not clear sandbox save attempt'));
      return;
    }
    try {
      await this.sandboxRepo.updateById(
        (sandboxDoc as any)._id.toString(),
        { $unset: { savingSnapshotId: '' } },
        {},
      );
      (sandboxDoc as any).savingSnapshotId = undefined;
    } catch {}
  }

  /**
   * Release the save claim on both documents. Never throws.
   *
   * The stage is cleared with a FILTER, not unconditionally. A commit-based
   * save schedules the background pass before returning, so by the time this
   * runs the snapshot may already be reporting `consolidating` or `tarball` —
   * work that outlives the save by minutes. Wiping it here left the field empty
   * for the whole refresh, which is precisely the long stage worth showing.
   */
  private async releaseSnapshotSave(
    snapshotDoc: SnapshotDocument,
    sandboxDoc: SandboxDocument,
    clearSandbox = true,
  ): Promise<void> {
    if (snapshotDoc.saveId && this.journal) {
      await this.journal.abort(snapshotDoc.snapshotId, snapshotDoc.saveId, 'Capture did not complete')
        .catch(() => this.logger.warn('Save pending reconciliation'));
      if (clearSandbox) await this.clearSandboxSaving(sandboxDoc, snapshotDoc.saveId);
      return;
    }
    try {
      const id = (snapshotDoc as any)._id.toString();
      await this.snapshotRepo.updateById(
        id,
        {
          $set: { saveState: SnapshotSaveState.IDLE },
          $unset: { savingSince: '', savingSandboxId: '' },
        },
        {},
      );
      await this.snapshotRepo.updateOne(
        { _id: id, saveStage: { $in: FOREGROUND_SAVE_STAGES } } as any,
        { $unset: { saveStage: '', saveStageSince: '' } },
        {},
      );
    } catch (err) {
      this.logger.warn(
        `Could not clear save state on snapshot ${snapshotDoc.snapshotId}: ${(err as Error).message}`,
      );
    }
    if (clearSandbox) await this.clearSandboxSaving(sandboxDoc);
  }

  // ---------------------------------------------------------------------------
  // Capture / restore implementations
  // ---------------------------------------------------------------------------

  /**
   * Workdir-only capture (legacy behaviour). Lightweight tar.gz of the working
   * directory, produced inside the sandbox. Kept byte-for-byte compatible with
   * pre-existing snapshots.
   */
  private async captureWorkdirToHost(
    sandbox: RuntimeSandbox,
    workdir: string,
    id: string,
    hostPath: string,
    attempt?: CaptureAttempt,
  ): Promise<void> {
    if (sandbox.captureArchive) {
      return sandbox.captureArchive(
        `tar czf - --exclude='./.devic-runtime-*' -C ${sh(workdir)} .; rc=$?; [ "$rc" -eq 0 ]`, hostPath, undefined, attempt,
      );
    }
    const guestTarPath = `${workdir}/.devic-runtime-snapshot-${id}.tar.gz`;

    // No `--warning=no-file-changed`: that flag is GNU-only and busybox tar
    // (alpine et al.) treats it as an unrecognized option, prints usage to
    // stderr and silently produces no archive. GNU tar emits the mtime-changed
    // warning to stderr instead, which is harmless; the code-1 exit it triggers
    // is tolerated below.
    const tarResult = await sandbox.exec(
      `tar czf ${sh(guestTarPath)} --exclude='./.devic-runtime-*' -C ${sh(workdir)} . && [ -s ${sh(guestTarPath)} ]`,
    );

    if (tarResult.code !== 0) {
      throw new Error(
        `Snapshot archive not produced (tar code=${tarResult.code}): ${tarResult.stderr || tarResult.stdout}`,
      );
    }

    await sandbox.copyToHost(guestTarPath, hostPath);
    await sandbox.exec(`rm -f ${sh(guestTarPath)}`);
  }

  /**
   * Build the shell that tars the listed paths to `outputArgs` (e.g. `-cf -` to
   * stream, or `-cf "$RAW"` to a file), capturing tar's real exit code into
   * `rcPath` even when it runs inside a pipe. GNU tar uses `--no-recursion` so
   * directory members keep their metadata without pulling unchanged children;
   * busybox/alpine tar (no `--no-recursion`) gets a pre-filtered list with real
   * directories dropped (parents are recreated on extract).
   */
  private tarEmitBlock(
    listPath: string,
    filesPath: string,
    rcPath: string,
    outputArgs: string,
  ): string {
    return [
      `if tar --version 2>/dev/null | grep -qi 'GNU tar'; then`,
      `  ( tar --no-recursion --verbatim-files-from -T ${sh(listPath)} ${outputArgs} ; echo $? > ${sh(rcPath)} )`,
      `else`,
      `  while IFS= read -r p; do if [ -d "/$p" ] && [ ! -L "/$p" ]; then :; else printf '%s\\n' "$p"; fi; done < ${sh(listPath)} > ${sh(filesPath)}`,
      `  ( tar -T ${sh(filesPath)} ${outputArgs} ; echo $? > ${sh(rcPath)} )`,
      `fi`,
    ].join('\n');
  }

  private captureOptions(codec: Codec) {
    return { codec, cleanup: this.config.snapshots?.cleanup ?? 'conservative',
      extra: this.config.snapshots?.excludePaths };
  }

  private captureResult(report: import('../runtime/filesystem-capture').CaptureReport, codec: Codec) {
    return { deletes: report.deletes, stats: { ...(report.browser && { downloads: report.downloads ?? [] }), changed: report.changed,
      excluded: report.excluded, deleted: report.deletes.length, where: 'docker-export', codec } };
  }

  // Prefer a stopped Docker export. Older non-browser runtimes
  // use the guest manifest and tar pipeline below.
  private async captureFullToHost(
    sandbox: RuntimeSandbox,
    workdir: string,
    id: string,
    codec: Codec,
    hostPath: string,
    attempt?: CaptureAttempt,
    workerCapture?: 'browser' | 'native',
  ): Promise<{ deletes: string[]; stats: Record<string, any> }> {
    if (workerCapture && this.runtime.captureFilesystem) {
      const report = await this.runtime.captureFilesystem(
        { container: sandbox.name },
        { ...this.captureOptions(codec), ...(workerCapture === 'browser' && { browser: true }) },
        hostPath, attempt,
      );
      // Only a peer without the capability may decline. An export error must
      // never fall through to a less complete manifest walk.
      if (report) return this.captureResult(report, codec);
    }
    // A non-root walk cannot inventory protected system directories.
    if (workerCapture === 'browser') throw Error('Browser filesystem export unavailable');
    const cleanup = this.config.snapshots?.cleanup ?? 'conservative';
    const isExcluded = buildExcludeMatcher({
      cleanup,
      extra: this.config.snapshots?.excludePaths,
    });

    const changes = await sandbox.diff();
    const { present, deletes, excludedCount } = partitionChanges(
      changes,
      isExcluded,
    );

    const listPath = `${workdir}/.devic-runtime-snaplist-${id}`;
    const filesPath = `${workdir}/.devic-runtime-snapfiles-${id}`;
    const rcPath = `${workdir}/.devic-runtime-snaprc-${id}`;
    if (deletes.some(p => !isSafeDeletePath(p))) throw Error('Unsafe deletion in snapshot');
    const safeDeletes = deletes;

    // Degenerate case: nothing changed vs the base image. tar refuses to build
    // an empty archive, so write a sentinel file, include it, and mark it for
    // deletion on restore so it leaves no trace.
    if (present.length === 0) {
      const sentinelRel = `.devic-runtime-snapsentinel-${id}`;
      await sandbox.exec(`: > ${sh(`${workdir}/${sentinelRel}`)}`);
      present.push(`${workdir.replace(/^\/+/, '')}/${sentinelRel}`);
      safeDeletes.push(`${workdir}/${sentinelRel}`);
    }

    await sandbox.writeFile(listPath, archiveFileList(present));

    const cleanupCmd = `rm -f ${sh(listPath)} ${sh(filesPath)} ${sh(rcPath)}`;

    if (sandbox.captureArchive) {
      // gzip is metered inside the sandbox. zstd runs on the host without
      // staging a raw tar in either filesystem.
      const tar = this.tarEmitBlock(listPath, filesPath, rcPath, '-cf -');
      const command = [
        'set -u',
        'cd / || exit 90',
        codec === 'gzip' ? `{ ${tar} ; } | gzip -c || exit 91` : tar,
        `rc=$(cat ${sh(rcPath)} 2>/dev/null || echo 99)`,
        '[ "$rc" -eq 0 ]',
      ].join('\n');
      try {
        await sandbox.captureArchive(command, hostPath, codec === 'zstd'
          ? (zlib as any).createZstdCompress({ params: { [(zlib as any).constants.ZSTD_c_compressionLevel]: 3 } })
          : undefined, attempt);
      } finally {
        await sandbox.exec(cleanupCmd).catch(() => undefined);
      }
      return {
        deletes: safeDeletes,
        stats: { changed: present.length, deleted: safeDeletes.length, excluded: excludedCount, codec, where: 'stream' },
      };
    }

    if (codec === 'gzip') {
      // Stream tar -> gzip in one pass; no uncompressed staging. The compound
      // is grouped so the whole thing pipes into gzip; tar's rc is recovered
      // from rcPath. A changed file makes the capture incomplete.
      const guestGz = `${workdir}/.devic-runtime-snapshot-${id}.tar.gz`;
      const script = [
        'set -u',
        'cd / || exit 90',
        `{ ${this.tarEmitBlock(listPath, filesPath, rcPath, '-cf -')} ; } | gzip -c > ${sh(guestGz)}`,
        `rc=$(cat ${sh(rcPath)} 2>/dev/null || echo 99)`,
        cleanupCmd,
        `if [ "$rc" -ne 0 ]; then echo "tar rc=$rc" >&2; rm -f ${sh(guestGz)}; exit "$rc"; fi`,
        `[ -s ${sh(guestGz)} ] || { echo "empty archive" >&2; exit 5; }`,
        'echo OK',
      ].join('\n');

      const res = await sandbox.exec(script);
      if (res.code !== 0) {
        throw new Error(
          `Full snapshot tar failed (code=${res.code}): ${res.stderr || res.stdout}`,
        );
      }
      await sandbox.copyToHost(guestGz, hostPath);
      await sandbox.exec(`rm -f ${sh(guestGz)}`);

      return {
        deletes: safeDeletes,
        stats: {
          changed: present.length,
          deleted: safeDeletes.length,
          excluded: excludedCount,
          codec,
          where: 'sandbox',
        },
      };
    }

    // zstd: emit a plain tar in the sandbox, compress host-side.
    const rawTar = `${workdir}/.devic-runtime-snapraw-${id}.tar`;
    const script = [
      'set -u',
      'cd / || exit 90',
      this.tarEmitBlock(listPath, filesPath, rcPath, `-cf ${sh(rawTar)}`),
      `rc=$(cat ${sh(rcPath)} 2>/dev/null || echo 99)`,
      cleanupCmd,
      `if [ "$rc" -ne 0 ]; then echo "tar rc=$rc" >&2; rm -f ${sh(rawTar)}; exit "$rc"; fi`,
      `[ -s ${sh(rawTar)} ] || { echo "empty raw tar" >&2; exit 5; }`,
      'echo OK',
    ].join('\n');

    const res = await sandbox.exec(script);
    if (res.code !== 0) {
      throw new Error(
        `Full snapshot tar failed (code=${res.code}): ${res.stderr || res.stdout}`,
      );
    }

    const rawHost = `${hostPath}.rawtar`;
    await sandbox.copyToHost(rawTar, rawHost);
    await sandbox.exec(`rm -f ${sh(rawTar)}`);

    let rawBytes = 0;
    try {
      rawBytes = statSync(rawHost).size;
    } catch {}

    try {
      await this.compressFile(rawHost, hostPath, codec);
    } finally {
      try {
        unlinkSync(rawHost);
      } catch {}
    }

    return {
      deletes: safeDeletes,
      stats: {
        changed: present.length,
        deleted: safeDeletes.length,
        excluded: excludedCount,
        rawBytes,
        codec,
        where: 'host',
      },
    };
  }

  /**
   * Bring a snapshot's public address back to life after a visit found it
   * dormant.
   *
   * Restoring is the second choice, not the first. A sandbox of this snapshot
   * may already be running and have merely lost the address — its route
   * evicted, or deleted by an older sibling of its own snapshot expiring, since
   * the subdomain belongs to the snapshot and every sandbox from it shares the
   * key. Restoring another then puts two sandboxes of one snapshot in the air:
   * they compete for the address and, being linked, race to write themselves
   * back into the snapshot. Republishing the one already up costs nothing and
   * is the entire repair.
   */
  private async wakeRestore(
    snapshotId: string,
    ttlSeconds: number,
  ): Promise<{ sandboxId: string }> {
    const existing = await this.sandboxRepo
      .findOwningSandbox(snapshotId)
      .catch(() => null);

    if (existing) {
      if (existing.status && existing.status !== SandboxStatus.RUNNING)
        throw new ConflictException({
          code: 'SNAPSHOT_IN_USE',
          message: 'The owning session is not available.',
        });
      this.logger.log(
        `Republishing running sandbox ${existing.sandboxId} for snapshot ` +
          `${snapshotId} instead of restoring another`,
      );
      await this.publishIfEnabled(existing, {});
      return { sandboxId: existing.sandboxId };
    }

    // `restore` now enforces single ownership itself, so this is belt and
    // braces: if something came up between the lookup above and here, it hands
    // back that one rather than adding a second writer.
    const { sandbox } = await this.restore(snapshotId, { ttlSeconds }, {});
    return { sandboxId: sandbox.sandboxId };
  }

  /**
   * Run a snapshot's `startCommand` in a freshly restored sandbox.
   *
   * Detached and not awaited for completion: a start command is a server, so it
   * does not return, and holding the restore open on it would turn every
   * restore into a hang. `nohup` + `&` inside a subshell so the process
   * survives the exec channel closing, and output goes to a log inside the
   * sandbox where it can be read afterwards.
   *
   * Best-effort: a sandbox whose service fails to start is still a working
   * sandbox. The failure surfaces where it is actionable — the waiting page
   * reports that nothing is listening, rather than the restore erroring out.
   */
  private async runStartCommand(
    sandbox: RuntimeSandbox,
    snapshot: SnapshotDocument,
    sandboxId: string,
  ): Promise<void> {
    const command = snapshot.startCommand?.trim();
    if (!command) return;

    // Launching detached means the shell reports success no matter what the
    // command then does, so a command that cannot work is invisible here. Say
    // so at the one moment the logs tie it to a specific restore.
    for (const w of validateStartCommand(command)) {
      this.logger.warn(
        `Start command for snapshot ${snapshot.snapshotId} looks broken ` +
          `(${w.code}): ${w.message}`,
      );
    }

    const log = '/tmp/.devic-start.log';
    const script =
      `( nohup sh -c ${sh(command)} </dev/null >${log} 2>&1 & ) ; echo started`;

    try {
      const res = await sandbox.exec(script);
      if (res.code !== 0) {
        this.logger.warn(
          `Start command for ${sandboxId} (snapshot ${snapshot.snapshotId}) ` +
            `exited ${res.code}: ${res.stderr || res.stdout}`,
        );
        return;
      }
      this.logger.log(
        `Start command launched in ${sandboxId} (snapshot ${snapshot.snapshotId})`,
      );
    } catch (err) {
      this.logger.warn(
        `Could not launch the start command in ${sandboxId}: ${(err as Error).message}`,
      );
    }
  }

  private extractCommand(
    archive: string,
    destination: string,
    flags: string,
  ): string {
    const tar = `tar ${flags} ${sh(archive)}`;
    // Old full archives may use either "etc/..." or "./etc/...". Only exclude
    // these members at the filesystem root, never names under the workdir.
    const networkExcludes = destination === '/'
      ? DOCKER_NETWORK_FILES.flatMap((p) => [p.slice(1), '.' + p])
          .map((member) => '--exclude=' + sh(member)).join(' ')
      : '';


    // GNU tar attempts to chmod even existing directories before restoring
    // them. A protected sandbox can write children of /workspace but cannot
    // change the root-owned directory itself. Exclude only the exact existing
    // directory headers owned by another user; keep their archived children.
    return [
      '(',
      'set -e',
      // A stream cannot be rewound for the non-root verification pass.
      ...(archive === '-' ? ['[ "$(id -u)" = 0 ] || exit 67'] : []),
      `cd ${sh(destination)}`,
      // Root can restore directory metadata directly. Minimal images may use
      // BusyBox tar, which does not provide GNU's exact member exclusions.
      `set -- ${networkExcludes}`,
      `if ! tar --version 2>/dev/null | grep -q 'GNU tar'; then exec ${tar} "$@"; fi`,
      'set -- --anchored --no-wildcards "$@"',
      'if [ "$(id -u)" = 0 ]; then',
      // GNU tar infers ownership privileges from uid 0. Application-mode
      // sandboxes drop all capabilities, including CAP_CHOWN. Check in
      // the guest so the same command works on remote workers.
      "  if grep -Eq '^CapEff:[[:space:]]+0+$' /proc/self/status 2>/dev/null &&",
      "     grep -Eq '^NoNewPrivs:[[:space:]]+1$' /proc/self/status 2>/dev/null; then",
      '    set -- --no-same-owner "$@"',
      '  fi',
      `  exec ${tar} "$@"`,
      'fi',
      'dirs=$(mktemp)',
      `trap 'rm -f "$dirs"' EXIT`,
      `tar --quoting-style=literal -tf ${sh(archive)} | while IFS= read -r entry; do`,
      '  case "$entry" in */) dir=${entry%/};',
      `    if [ -d "$dir" ] && [ ! -O "$dir" ]; then printf '%s\\n' "$dir"; fi ;;`,
      '  esac',
      'done > "$dirs"',
      'set -- "$@" --no-recursion --exclude-from="$dirs"',
      // Older Sysbox captures can contain unchanged, read-only base files.
      // Accept an extraction error only when GNU tar verifies every member
      // against the resulting filesystem, including regular file contents.
      `${tar} "$@" || tar -df ${sh(archive)} "$@"`,
      ')',
    ].join('\n');
  }

  /** Restore a workdir-only snapshot (legacy path): extract tar.gz into workdir. */
  private async restoreWorkdir(
    sandbox: RuntimeSandbox,
    workdir: string,
    sandboxId: string,
    onDiskPath: RestoreSource,
  ): Promise<void> {
    if (sandbox.extractArchive &&
        (sandbox.rootArchive || (await sandbox.exec('id -u')).stdout.trim() === '0')) {
      const command = this.extractCommand('-', workdir, '-xzf');
      if (typeof onDiskPath !== 'string') return onDiskPath({command});
      return sandbox.extractArchive(command, onDiskPath);
    }
    const guestTarPath = `${workdir}/.devic-runtime-restore-${sandboxId}.tar.gz`;
    if (typeof onDiskPath === 'string') await sandbox.copyFromHost(onDiskPath, guestTarPath);
    else await onDiskPath({guestPath: guestTarPath});

    const extractResult = await sandbox.exec(
      `${this.extractCommand(guestTarPath, workdir, '-xzf')} && rm -f ${sh(guestTarPath)}`,
    );
    if (extractResult.code !== 0) {
      throw new Error(
        `Snapshot extraction failed: ${extractResult.stderr}`,
      );
    }
  }

  /**
   * Restore a full snapshot into the fresh (base-image) sandbox: extract the
   * diff at `/` preserving perms, then replay deletes. For gzip the compressed
   * artifact is pushed straight in and extracted with `tar -xzpf` (gzip is
   * universal). For zstd the host decompresses to a plain tar first, so the
   * base image never needs a zstd binary. `rm -rf` of deletes is guarded to
   * concrete absolute paths.
   */
  private async restoreFull(
    sandbox: RuntimeSandbox,
    workdir: string,
    sandboxId: string,
    onDiskPath: RestoreSource,
    codec: Codec,
    deletes: string[],
  ): Promise<void> {
    const safe = (deletes ?? []).filter(isSafeDeletePath);
    const delListPath = `${workdir}/.devic-runtime-deletes-${sandboxId}`;
    const deletesCmd = safe.length
      ? `if [ -f ${sh(delListPath)} ]; then while IFS= read -r p; do case "$p" in /|"") ;; *) rm -rf "$p";; esac; done < ${sh(delListPath)}; rm -f ${sh(delListPath)}; fi`
      : ':';

    // Non-root restores may need a second tar pass to verify directory
    // ownership and read-only files, so retain the seekable path for them.
    if (sandbox.extractArchive &&
        (sandbox.rootArchive || (await sandbox.exec('id -u')).stdout.trim() === '0')) {
      const command = this.extractCommand('-', '/', codec === 'gzip' ? '-xzpf' : '-xpf');
      if (typeof onDiskPath !== 'string') await onDiskPath({command});
      else await sandbox.extractArchive(
        command,
        onDiskPath,
        codec === 'zstd' ? (zlib as any).createZstdDecompress() : undefined,
      );
      if (safe.length) {
        await sandbox.writeFile(delListPath, Buffer.from(safe.join('\n') + '\n'));
        const result = await sandbox.exec(deletesCmd);
        if (result.code !== 0) throw new Error('Snapshot deletion replay failed');
      }
      return;
    }
    const runExtract = async (guestTarPath: string, tarFlags: string) => {
      if (safe.length) {
        await sandbox.writeFile(
          delListPath,
          Buffer.from(safe.join('\n') + '\n', 'utf-8'),
        );
      }
      const script = [
        'set -u',
        'cd / || exit 90',
        `T=${sh(guestTarPath)}`,
        `${this.extractCommand(guestTarPath, '/', tarFlags)}; rc=$?`,
        `rm -f "$T"`,
        '[ "$rc" -eq 0 ] || exit "$rc"',
        deletesCmd,
        'echo OK',
      ].join('\n');
      const res = await sandbox.exec(script);
      if (res.code !== 0) {
        throw new Error(
          `Full snapshot extraction failed: ${res.stderr}`,
        );
      }
    };

    if (codec === 'gzip') {
      // Push the compressed artifact straight in; gzip extract is universal.
      const guestGz = `${workdir}/.devic-runtime-restore-${sandboxId}.tar.gz`;
      if (typeof onDiskPath === 'string') await sandbox.copyFromHost(onDiskPath, guestGz);
      else await onDiskPath({guestPath: guestGz});
      await runExtract(guestGz, '-xzpf');
      return;
    }

    // zstd: decompress host-side to a plain tar, then push + extract plain.
    if (typeof onDiskPath !== 'string') {
      const guestTarPath = `${workdir}/.devic-runtime-restore-${sandboxId}.tar`;
      await onDiskPath({command: `umask 077; set -C; cat > ${sh(guestTarPath)}`});
      await runExtract(guestTarPath, '-xpf');
      return;
    }
    const rawHost = `${onDiskPath}.${sandboxId}.restoretar`;
    try {
      await this.decompressFile(onDiskPath, rawHost, codec);
      const guestTarPath = `${workdir}/.devic-runtime-restore-${sandboxId}.tar`;
      await sandbox.copyFromHost(rawHost, guestTarPath);
      await runExtract(guestTarPath, '-xpf');
    } finally {
      try {
        unlinkSync(rawHost);
      } catch {}
    }
  }

  // ---------------------------------------------------------------------------
  // Host-side (de)compression — streamed so large diffs don't block or buffer.
  // ---------------------------------------------------------------------------

  private async compressFile(
    srcTar: string,
    destPath: string,
    codec: Codec,
  ): Promise<void> {
    // Node's zstd is single-threaded. The CLI with -T0 uses every core, and on
    // a 1.13 GB tar that was 6.7 s against ~12 s — and 16 s all-in against the
    // 83.8 s the inline gzip takes for the same content, at a BETTER ratio
    // (373 MB vs 398 MB). Worth shelling out for; falls back when absent.
    if (codec === 'zstd' && (await hasZstdCli())) {
      await execFileAsync(
        'zstd',
        ['-q', '-f', `-${ZSTD_LEVEL}`, '-T0', srcTar, '-o', destPath],
        { maxBuffer: 1024 * 1024 },
      );
      return;
    }
    const transform =
      codec === 'zstd'
        ? (zlib as any).createZstdCompress({
            params: {
              [(zlib as any).constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL,
            },
          })
        : zlib.createGzip({ level: GZIP_LEVEL });
    await pipeline(
      createReadStream(srcTar),
      transform,
      createWriteStream(destPath),
    );
  }

  private async decompressFile(
    srcPath: string,
    destTar: string,
    codec: Codec,
  ): Promise<void> {
    const transform =
      codec === 'zstd'
        ? (zlib as any).createZstdDecompress()
        : zlib.createGunzip();
    await pipeline(
      createReadStream(srcPath),
      transform,
      createWriteStream(destTar),
    );
  }

  /** Refuse an incomplete delete list. */
  private capDeletes(deletes: string[]): string[] {
    if (deletes.length <= MAX_PERSISTED_DELETES) return deletes;
    throw new Error('Deletion list exceeds snapshot metadata limit');
  }

  private async findSandbox(
    id: string,
    scope: ExtensionScope,
  ): Promise<SandboxDocument> {
    const doc =
      (await this.sandboxRepo.findOne({ sandboxId: id } as any, scope)) ??
      (await this.sandboxRepo.findById(id, scope));
    if (!doc) throw new NotFoundException(`Sandbox ${id} not found`);
    return doc;
  }

  private async getSandboxInstance(doc: SandboxDocument): Promise<RuntimeSandbox> {
    const containerName = await this.registry.get(doc.sandboxId);
    const name = containerName ?? doc.name;

    const handle = await this.runtime.get(name);
    if (!handle) {
      throw new BadRequestException(
        `Sandbox ${doc.sandboxId} is not reachable: not found`,
      );
    }

    try {
      if (handle.status === 'running') return handle.connect();
      return handle.start();
    } catch (err) {
      throw new BadRequestException(
        `Sandbox ${doc.sandboxId} is not reachable: ${(err as Error).message}`,
      );
    }
  }
}
