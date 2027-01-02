import { ConflictException, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { SnapshotRepository } from '../repositories/snapshot.repository';
import type { ExtensionScope } from '../interfaces';
import type { SnapshotDocument } from '../schemas/snapshot.schema';
import type { RemoteArtifact } from './remote-snapshots';

export interface PendingSave {
  id: string;
  artifact: RemoteArtifact;
  base: number;
  owner: string | null;
  sandbox: string;
  creating: boolean;
  path: string;
  cwd?: string;
  full?: { deletes: string[]; stats: Record<string, unknown> };
}
export interface RecoveryGeneration {
  version: number;
  artifact: RemoteArtifact;
  image: string;
  workdir: string;
  scope?: string;
  compression?: string;
  deletes: string[];
  fullCapture?: Record<string, unknown>;
  cwd?: string;
  verified: boolean;
}
export interface RetiredArtifact {
  artifact: RemoteArtifact;
  after: Date;
}

function retire(artifact?: RemoteArtifact) {
  return artifact
    ? {
        $push: {
          retiredArtifacts: { artifact, after: new Date(Date.now() + 3600000) },
        },
      }
    : {};
}

function generation(snapshot: SnapshotDocument): RecoveryGeneration {
  const version = snapshot.persistVersion ?? 0;
  return {
    version,
    artifact: snapshot.remoteArtifact!,
    image: snapshot.image,
    scope: snapshot.scope,
    workdir: snapshot.workdir,
    compression: snapshot.compression,
    deletes: snapshot.metadata?.deletes ?? [],
    fullCapture: snapshot.metadata?.fullCapture,
    cwd: snapshot.metadata?.currentCwd,
    verified: snapshot.verifiedRestoreVersion === version,
  };
}

function claim(snapshotId: string, p: PendingSave) {
  return {
    snapshotId,
    saveState: 'saving',
    saveId: p.id,
    savingSandboxId: p.sandbox,
    status: p.creating ? 'creating' : 'ready',
    ownerSandboxId: p.owner,
    persistVersion: p.base || { $in: [null, 0] },
  };
}

const release = {
  pendingSave: '',
  saveId: '',
  savingSandboxId: '',
  savingSince: '',
  saveStage: '',
  saveStageSince: '',
};

// The attempt and both references live in the same Mongo document. No external
// delete is part of the commit. The collector can only see displaced objects.
export class SnapshotJournal {
  private readonly log = new Logger(SnapshotJournal.name);
  constructor(private readonly repo: SnapshotRepository) {}

  async prepare(snapshotId: string, p: PendingSave) {
    const doc = await this.repo.updateOne(
      { ...claim(snapshotId, p), pendingSave: null } as any,
      { $set: { pendingSave: p } },
      {},
    );
    if (!doc) throw new ConflictException('Snapshot save reservation lost');
  }

  async commit(doc: SnapshotDocument, p: PendingSave) {
    const previous = doc.recoveryGeneration;
    const candidate = doc.remoteArtifact && generation(doc);
    // Keep the last actually replayed backup through arbitrarily many saves
    // of a running session that have not yet been restored from storage.
    const rotate = candidate && (candidate.verified || !previous);
    const displaced = rotate ? previous?.artifact : candidate?.artifact;
    const update = {
      $set: {
        status: 'ready',
        saveState: 'idle',
        remoteArtifact: p.artifact,
        sizeBytes: p.artifact.size,
        snapshotPath: p.path,
        tarballVersion: p.base + 1,
        lastCommittedSaveId: p.id,
        lastSaveDurationMs: Math.max(
          0,
          Date.now() - (doc.savingSince?.getTime() ?? Date.now()),
        ),
        lastSaveMethod: 'tarball',
        'metadata.lastSaveError': null,
        'metadata.lastSaveErrorAt': null,
        'metadata.currentCwd': p.cwd ?? null,
        'metadata.lastPersistedFrom': p.sandbox,
        'metadata.lastPersistedAt': new Date().toISOString(),
        ...(p.full && {
          'metadata.deletes': p.full.deletes,
          'metadata.fullCapture': p.full.stats,
        }),
        ...(rotate && { recoveryGeneration: candidate }),
      },
      $inc: { persistVersion: 1 },
      $unset: release,
      ...retire(displaced),
    };
    const filter = {
      ...claim(doc.snapshotId, p),
      'pendingSave.id': p.id,
      'pendingSave.artifact.key': p.artifact.key,
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const saved = await this.repo.updateOne(
          filter as any,
          update as any,
          {},
        );
        if (saved) return saved;
      } catch {
        // Even the final retry may have reached MongoDB.
      }
      // A lost Mongo response is not evidence that the write failed.
      const current = await this.repo.findOne(
        { snapshotId: doc.snapshotId },
        {},
      );
      if (
        current?.lastCommittedSaveId === p.id &&
        current.remoteArtifact?.key === p.artifact.key
      )
        return current;
      if (current?.pendingSave?.id !== p.id) break;
    }
    throw new ConflictException(
      'Snapshot generation changed during publication',
    );
  }

  async abort(snapshotId: string, id: string, message: string) {
    const doc = await this.repo.findOne({ snapshotId, saveId: id }, {});
    if (!doc) return;
    await this.repo.updateOne(
      { snapshotId, saveId: id, saveState: 'saving' } as any,
      {
        $set: {
          saveState: 'idle',
          'metadata.lastSaveError': message,
          'metadata.lastSaveErrorAt': new Date().toISOString(),
          ...(doc.status === 'creating' && { status: 'failed' }),
        },
        $unset: release,
        ...retire(doc.pendingSave?.artifact),
      } as any,
      {},
    );
  }

  async rollback(
    doc: SnapshotDocument,
    expected: number,
    scope: ExtensionScope,
  ) {
    const prev = doc.recoveryGeneration;
    if (!prev || !doc.remoteArtifact || expected !== doc.persistVersion)
      throw new ConflictException(
        'Recovery generation unavailable or version changed',
      );
    const restored = await this.repo.updateOne(
      {
        snapshotId: doc.snapshotId,
        status: 'ready',
        saveState: { $ne: 'saving' },
        ownerSandboxId: null,
        persistVersion: expected,
        'recoveryGeneration.artifact.key': prev.artifact.key,
      } as any,
      {
        $set: {
          remoteArtifact: prev.artifact,
          recoveryGeneration: generation(doc),
          image: prev.image,
          workdir: prev.workdir,
          scope: prev.scope ?? 'workdir',
          compression: prev.compression ?? 'gzip',
          sizeBytes: prev.artifact.size,
          'metadata.deletes': prev.deletes,
          ...(prev.fullCapture && { 'metadata.fullCapture': prev.fullCapture }),
          'metadata.currentCwd': prev.cwd ?? null,
          'metadata.rolledBackFrom': prev.version,
          lastCommittedSaveId: randomUUID(),
          tarballVersion: expected + 1,
          verifiedRestoreVersion: prev.verified ? expected + 1 : null,
        },
        $inc: { persistVersion: 1 },
        ...(!prev.fullCapture && { $unset: { 'metadata.fullCapture': '' } }),
      } as any,
      scope,
    );
    if (!restored)
      throw new ConflictException('Snapshot is busy or version changed');
    return restored;
  }

  async collect(remove: (artifact: RemoteArtifact) => Promise<boolean>) {
    const now = new Date();
    for await (const doc of this.repo.journalEntries('retired', now)) {
      for (const { artifact, after } of doc.retiredArtifacts ?? []) {
        if (
          after > now ||
          [
            doc.remoteArtifact,
            doc.pendingSave?.artifact,
            doc.recoveryGeneration?.artifact,
          ].some((a) => a?.key === artifact.key)
        )
          continue;
        try {
          if (await remove(artifact))
            await this.repo.updateOne(
              { snapshotId: doc.snapshotId },
              {
                $pull: { retiredArtifacts: { artifact, after } },
              } as any,
              {},
            );
        } catch {
          this.log.warn('Will retry retired snapshot cleanup');
        }
      }
    }
  }
}
