import { LINK_MODES, LinkMode } from '../ingress/access-policy';
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';
import { ApiProperty } from '@nestjs/swagger';

export enum SnapshotStatus {
  CREATING = 'creating',
  READY = 'ready',
  RESTORING = 'restoring',
  FAILED = 'failed',
  DELETING = 'deleting',
}

/**
 * Whether a capture is currently writing this snapshot. Orthogonal to `status`
 * because a snapshot being re-saved is still restorable: the previous artifact
 * stays on disk untouched until the new one is renamed over it.
 */
export enum SnapshotSaveState {
  IDLE = 'idle',
  SAVING = 'saving',
}

/**
 * Where a save currently is. Written as it advances so the UI can show progress
 * instead of an opaque "saving" that used to sit there for ~two minutes.
 *
 * These are the stages a save actually goes through, not a generic progress
 * bar: `commit` and `capture` are alternatives (one per save strategy), and
 * `consolidate`/`tarball` belong to the background pass that runs after a
 * commit-based save, long after the caller was told the save finished.
 */
export enum SnapshotSaveStage {
  /** Claiming the snapshot, before anything is read from the sandbox. */
  CLAIMING = 'claiming',
  /** Deleting regenerable caches before sealing (terminal saves only). */
  CLEANING = 'cleaning',
  /** Sealing the sandbox's writable layer as an image. */
  COMMITTING = 'committing',
  /** Walking the filesystem and writing the tarball (the pre-commit path). */
  CAPTURING = 'capturing',
  /** Background: rebuilding base+1 to give back layer headroom. */
  CONSOLIDATING = 'consolidating',
  /** Background: refreshing the portable tarball from the image. */
  TARBALL = 'tarball',
}

@Schema({ timestamps: true, collection: 'snapshots' })
export class Snapshot {
  @Prop({ type: String, enum: [...LINK_MODES], default: 'inherit' })
  ingressAccess?: LinkMode;

  @Prop({ type: String, enum: ['allow-all', 'deny-all'], default: 'allow-all' })
  networkPolicy?: 'allow-all' | 'deny-all';

  @ApiProperty({ required: false, description: 'Override the controller default for portable restore images' })
  @Prop({ type: Number, min: 0, max: 256 })
  minReplicas?: number;

  @Prop({ default: false })
  browserEnabled?: boolean;

  /** Durable ownership, reserved only after the sandbox document exists. */
  @Prop()
  ownerSandboxId?: string;

  @ApiProperty()
  @Prop({ required: true, unique: true, index: true })
  snapshotId: string;

  @ApiProperty()
  @Prop({ required: true, index: true })
  sandboxId: string;

  @ApiProperty()
  @Prop({ required: true })
  name: string;

  @ApiProperty()
  @Prop()
  description: string;

  @ApiProperty({ enum: SnapshotStatus })
  @Prop({ default: SnapshotStatus.CREATING, enum: SnapshotStatus })
  status: SnapshotStatus;

  @ApiProperty()
  @Prop({ required: true })
  image: string;

  @ApiProperty()
  @Prop({ required: true })
  workdir: string;

  @ApiProperty()
  @Prop({ default: 1 })
  cpus: number;

  @ApiProperty()
  @Prop({ default: 256 })
  memoryMib: number;

  @ApiProperty()
  @Prop({ type: Object, default: {} })
  envVars: Record<string, string>;

  @ApiProperty()
  @Prop({ type: Object, default: {} })
  ports: Record<string, number>;

  @ApiProperty({
    description:
      'HTTP port the source sandbox exposed through the public ingress; ' +
      'restores default to it.',
    required: false,
  })
  @Prop()
  exposedHttpPort?: number;

  // ---------------------------------------------------------------------------
  // Stable public identity
  //
  // A sandbox restored from this snapshot gets a fresh `sandboxId` every time,
  // so publishing it under that id gives a URL that changes on every session.
  // These two fields move the public identity from the sandbox to the snapshot,
  // which is what actually survives: the URL of a service published inside a
  // sandbox stays the same across restores, and it keeps working while nothing
  // is running (see the ingress proxy's dormant-sandbox path).
  // ---------------------------------------------------------------------------

  /**
   * Subdomain this snapshot is served under. Optional: when absent the ingress
   * derives one from `snapshotId`, so every snapshot has a stable URL without
   * anyone configuring anything. Unique (sparse) because the subdomain is the
   * routing key — two snapshots answering the same hostname would be a silent
   * hijack, and `toDnsLabel` lowercases a nanoid that is case-sensitive, so
   * collisions are reachable rather than theoretical.
   */
  @ApiProperty({
    description:
      'Subdomain serving this snapshot, e.g. "my-app" for my-app.sandbox.devic.ai. ' +
      'Defaults to a label derived from snapshotId when unset.',
    required: false,
  })
  @Prop({ index: true, unique: true, sparse: true })
  slug?: string;

  /**
   * Whether visiting this snapshot's URL while nothing is running restores it
   * automatically. Opt-out: absent means enabled, so the feature applies to
   * snapshots that predate it without a migration.
   */
  @ApiProperty({
    description:
      'Restore this snapshot automatically when its public URL is visited and ' +
      'no sandbox is serving it. Enabled unless explicitly set to false.',
    required: false,
  })
  @Prop()
  autoRestart?: boolean;

  /**
   * Shell command that brings this snapshot's service up, run after every
   * restore.
   *
   * A snapshot captures files, not processes, so nothing is listening in a
   * freshly restored sandbox. This is where a snapshot says how to get its
   * service back — a property of the snapshot itself, not of whichever sandbox
   * happened to create it, which is why it lives here and not in the caller's
   * own configuration.
   *
   * Run detached and best-effort: a sandbox whose start command fails is still
   * a working sandbox, and the waiting page reports that nothing is serving.
   */
  @ApiProperty({
    description:
      'Command run after each restore to bring the service back up, e.g. ' +
      '"cd /workspace && npm start". A snapshot restores files, not processes, ' +
      'so without it nothing is listening in a restored sandbox.',
    required: false,
  })
  @Prop()
  startCommand?: string;

  @ApiProperty()
  @Prop({ required: true })
  snapshotPath: string;

  @Prop({ type: Object })
  remoteArtifact?: import('../snapshots/remote-snapshots').RemoteArtifact;

  @ApiProperty({
    description:
      "What the tarball captures: 'full' (whole-filesystem diff vs base image) " +
      "or 'workdir' (working directory only). New snapshots set this explicitly " +
      "at create time; the default is 'workdir' so legacy documents that predate " +
      'this field hydrate as workdir-only (their tarball is a workdir archive) ' +
      'and restore correctly.',
  })
  @Prop({ default: 'workdir' })
  scope: string;

  @ApiProperty({
    description:
      "Compression codec of the tarball: 'zstd' or 'gzip'. Recorded at create " +
      'time so restore decompresses with the matching tool.',
  })
  @Prop({ default: 'gzip' })
  compression: string;

  @ApiProperty()
  @Prop({ default: 0 })
  sizeBytes: number;

  @ApiProperty()
  @Prop({ type: Object, default: {} })
  metadata: Record<string, any>;

  // ---------------------------------------------------------------------------
  // Image cache
  //
  // A snapshot's tarball is its artifact of record. These fields describe an
  // OPTIONAL derived copy of the same content, pre-materialized as a container
  // image so a restore is just "create a container" instead of "create a
  // container and replay a tarball into it" (~2s flat vs 15-65s scaling with
  // size). Every field here is disposable: delete the image and the next
  // restore falls back to the tarball, which is exactly today's behaviour.
  // ---------------------------------------------------------------------------

  /**
   * Bumped on every capture (create and each persist). The image records which
   * version it was built from, so a build that finishes after a newer capture
   * landed is discarded instead of publishing stale content.
   */
  @ApiProperty({
    description: 'Monotonic counter incremented on every capture of this snapshot.',
  })
  @Prop({ default: 0 })
  persistVersion: number;

  @ApiProperty({
    description:
      "State of the derived image: 'none' (never built), 'building', " +
      "'ready' (usable for restore), 'failed' (build errored; restores use the " +
      'tarball). Absent on documents that predate the image cache.',
    required: false,
  })
  @Prop({ index: true })
  imageState?: string;

  @ApiProperty({
    description: 'Image reference holding this snapshot, e.g. devic-snapshot:abc123.',
    required: false,
  })
  @Prop()
  imageRef?: string;

  /** `persistVersion` the current image was built from. */
  @ApiProperty({ required: false })
  @Prop()
  imageSourceVersion?: number;

  @ApiProperty({ required: false })
  @Prop()
  imageBuiltAt?: Date;

  /**
   * Bytes the image adds on top of layers it shares with its base. Drives the
   * cache cap and eviction; the shared base is not attributed here because it
   * is paid once for every sandbox on the host, image cache or not.
   */
  @ApiProperty({ required: false })
  @Prop({ default: 0 })
  imageSizeBytes?: number;

  /** Last time a restore was served from the image. Drives LRU eviction. */
  @ApiProperty({ required: false })
  @Prop({ index: true })
  imageLastUsedAt?: Date;

  @ApiProperty({
    enum: SnapshotSaveState,
    description:
      "'saving' while a capture is writing this snapshot. The status stays " +
      'READY throughout: the artifact on disk is the PREVIOUS capture and is ' +
      'complete and restorable (captures write to a temp file and rename), so ' +
      'a caller that knowingly forces a restore gets the last saved version ' +
      'rather than a truncated tarball.',
  })
  @Prop({ default: SnapshotSaveState.IDLE, enum: SnapshotSaveState })
  saveState: SnapshotSaveState;

  @ApiProperty({ required: false, description: 'When the current save started.' })
  @Prop()
  savingSince?: Date;

  @ApiProperty({
    required: false,
    description: 'Sandbox whose filesystem the current save is capturing.',
  })
  @Prop()
  savingSandboxId?: string;

  @Prop()
  saveId?: string;

  @Prop()
  lastCommittedSaveId?: string;

  @Prop({ type: Object })
  pendingSave?: import('../snapshots/snapshot-journal').PendingSave;

  @Prop({ type: Object })
  recoveryGeneration?: import('../snapshots/snapshot-journal').RecoveryGeneration;

  @Prop()
  verifiedRestoreVersion?: number;

  @Prop({ type: [Object], default: undefined })
  retiredArtifacts?: import('../snapshots/snapshot-journal').RetiredArtifact[];

  // ---------------------------------------------------------------------------
  // Generations. A commit-based save seals the sandbox's writable layer instead
  // of replaying a tarball into a fresh container, which is ~7x faster but
  // stacks one layer per SESSION (repeated saves within one session replace the
  // top layer rather than adding to it). These fields let the consolidation
  // pass know when to rebuild base+1, and let the UI show where a save is.
  // ---------------------------------------------------------------------------

  @ApiProperty({
    enum: SnapshotSaveStage,
    required: false,
    description:
      'Stage the running save is in. Absent when no save is running. Advances ' +
      'as the save progresses so the UI can show more than "saving".',
  })
  @Prop({ enum: SnapshotSaveStage })
  saveStage?: SnapshotSaveStage;

  @ApiProperty({
    required: false,
    description: 'When the current stage began, for elapsed-time display.',
  })
  @Prop()
  saveStageSince?: Date;

  @ApiProperty({
    required: false,
    description: 'How long the last completed save took, end to end, in ms.',
  })
  @Prop()
  lastSaveDurationMs?: number;

  @ApiProperty({
    required: false,
    description:
      "How the last save was produced: 'commit' (sealed the live layer) or " +
      "'tarball' (walked the filesystem). Absent before the first save.",
  })
  @Prop()
  lastSaveMethod?: string;

  @ApiProperty({
    required: false,
    description: 'Layers in the current image. Consolidation targets base+1.',
  })
  @Prop()
  imageLayers?: number;

  @ApiProperty({
    required: false,
    description:
      'Commits stacked since the last consolidation. Zero right after one.',
  })
  @Prop({ default: 0 })
  imageGeneration?: number;

  @ApiProperty({
    required: false,
    description:
      '`persistVersion` the on-disk tarball holds. Lags behind `persistVersion` ' +
      'between a commit-based save and the background pass that refreshes it; ' +
      'the gap is the window in which the image is the only fresh copy.',
  })
  @Prop()
  tarballVersion?: number;

  @Prop() imageDigest?: string;
  @Prop() archiveAttempt?: string;
  @Prop() archiveFailures?: number;
  @Prop() archiveRetryAt?: Date;
  @Prop() archiveSha256?: string;
  @Prop() archiveState?: string;
  @Prop({ type: Object }) previousLocal?: { path: string; version: number };
}

export type SnapshotDocument = Snapshot & Document;
export const SnapshotSchema = SchemaFactory.createForClass(Snapshot);
