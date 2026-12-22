import { Inject, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { BaseRepository } from './base.repository';
import { ExtensionProperty } from '../config/config.types';
import { EXTENSIONS_TOKEN } from '../providers/extensions.provider';
import { Snapshot, SnapshotDocument } from '../schemas/snapshot.schema';
import { ExtensionScope } from '../interfaces';

@Injectable()
export class SnapshotRepository extends BaseRepository<SnapshotDocument> {
  constructor(
    @InjectModel(Snapshot.name)
    private readonly snapshotModel: Model<SnapshotDocument>,
    @Inject(EXTENSIONS_TOKEN) extensions: ExtensionProperty[],
  ) {
    super(snapshotModel, 'Snapshot', extensions);
  }

  /** Internal, read-only policy projection. Never load credentials or payloads into the proxy. */
  async linkSettings(ids: string[]) {
    if (!ids.length) return [];
    return this.snapshotModel
      .find({ snapshotId: { $in: [...new Set(ids)] } })
      .select({ slug: 1, ownerSandboxId: 1, snapshotId: 1, ingressAccess: 1 })
      .lean()
      .exec();
  }

  // One standalone writer reconciles interrupted or failed background saves.
  async *outstandingArchives() {
    const cursor = this.model.find({
      status: 'ready', imageState: 'ready', remoteArtifact: null,
      saveState: { $ne: 'saving' }, tarballVersion: { $type: 'number' },
      $expr: { $and: [
        { $lt: ['$tarballVersion', '$persistVersion'] },
        { $eq: ['$imageSourceVersion', '$persistVersion'] },
      ] },
      $or: [{ archiveRetryAt: null }, { archiveRetryAt: { $lte: new Date() } }],
    } as any).sort({ updatedAt: 1 }).limit(32).cursor({ batchSize: 4 });
    try {
      for await (const doc of cursor) yield doc as SnapshotDocument;
    } finally { await cursor.close(); }
  }

  async *journalEntries(kind: 'interrupted' | 'retired', now = new Date()) {
    const filter = kind === 'interrupted'
      ? { saveId: { $exists: true }, saveState: 'saving' }
      : { 'retiredArtifacts.after': { $lte: now } };
    const cursor = this.model.find(filter as any).cursor({ batchSize: 16 });
    try {
      for await (const doc of cursor) yield doc as SnapshotDocument;
    } finally {
      await cursor.close();
    }
  }

  // Controller maintenance across tenants. Never return the cursor to API callers.
  async *prewarmCandidates(defaultReplicas: number) {
    const cursor = this.model.find({
      status: 'ready',
      saveState: { $ne: 'saving' },
      'remoteArtifact.key': { $exists: true },
      'remoteArtifact.pin': { $exists: false },
      browserEnabled: { $ne: true },
      minReplicas: defaultReplicas ? { $ne: 0 } : { $gt: 0 },
    } as any)
      .select('snapshotId minReplicas persistVersion remoteArtifact image workdir scope compression metadata.deletes')
      .sort({ minReplicas: -1, updatedAt: -1, snapshotId: 1 })
      .cursor({ batchSize: 32 });
    try {
      for await (const doc of cursor) yield doc as SnapshotDocument;
    } finally {
      await cursor.close();
    }
  }

  async findBySandboxId(
    sandboxId: string,
    scope: ExtensionScope,
  ): Promise<SnapshotDocument[]> {
    const results = await this.model
      .find(this.applyScope({ sandboxId } as any, scope))
      .sort({ createdAt: -1 })
      .exec();
    return results as SnapshotDocument[];
  }

  /**
   * The snapshot served under a public subdomain, or null.
   *
   * Deliberately UNSCOPED: the caller is the ingress proxy resolving a hostname
   * that arrived from the internet. In signed mode the proxy authenticates the
   * grant and the wake-up service checks the resolved snapshot identity.
   *
   * Two lookups because a snapshot's label has two possible sources:
   *  1. an explicit `slug`, indexed and unique — the fast, normal path;
   *  2. otherwise one derived from `snapshotId` via `toDnsLabel`, which is
   *     lossy (lowercased, `_`→`-`). It cannot be indexed, so it is recovered
   *     by matching the id case-insensitively with each `-` allowed to stand
   *     for either character. This only runs for snapshots with no slug, and
   *     only on the dormant path — a live sandbox is answered from Redis and
   *     never reaches here.
   */
  async findBySubdomain(subdomain: string): Promise<SnapshotDocument | null> {
    const sub = subdomain.toLowerCase();

    const bySlug = await this.model.findOne({ slug: sub } as any).exec();
    if (bySlug) return bySlug as SnapshotDocument;

    // Escape regex metacharacters, then let '-' match the '_' it replaced.
    const pattern = sub.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/-/g, '[-_]');
    const byId = await this.model
      .findOne({
        slug: { $in: [null, undefined] },
        snapshotId: { $regex: `^${pattern}$`, $options: 'i' },
      } as any)
      .exec();
    return (byId as SnapshotDocument) ?? null;
  }
}
