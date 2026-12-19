import { Inject, Injectable } from '@nestjs/common';
import { CONFIG } from '../config/config.loader';
import { ModuleConfig } from '../config/config.types';
import { SandboxRepository } from '../repositories/sandbox.repository';
import { SnapshotRepository } from '../repositories/snapshot.repository';
import { SandboxStatus } from '../schemas/sandbox.schema';
import { Access, LinkMode, resolveAccess } from './access-policy';
import type { IngressEntry } from './ingress-registry';
import { subdomainForSnapshot } from './subdomain.util';

interface Box {
  sandboxId: string;
  snapshotId?: string;
  ingressAccess?: LinkMode;
  metadata?: { restoredFrom?: string; hotPoolSnapshotId?: string };
}

interface Snapshot {
  snapshotId: string;
  ownerSandboxId?: string;
  ingressAccess?: LinkMode;
}

export interface LinkTarget {
  access: Access;
  entry?: IngressEntry;
  stale?: boolean;
  repairOwnerId?: string;
  snapshotId?: string;
}

function sourceId(box: Box) {
  return (
    box.snapshotId ||
    box.metadata?.restoredFrom ||
    box.metadata?.hotPoolSnapshotId
  );
}

/** Redis holds addresses only. Re-evaluate the current policy on every
 * request, including routes published before the access fields existed. */
@Injectable()
export class LinkPolicyService {
  constructor(
    @Inject(CONFIG) private readonly config: ModuleConfig,
    private readonly sandboxes: SandboxRepository,
    private readonly snapshots: SnapshotRepository,
  ) {}

  private describe(mode: LinkMode | undefined, access: Access) {
    return {
      ingressAccess: mode ?? 'inherit',
      effectiveIngressAccess: access,
      publicUrlRequiresToken: access === 'signed',
    };
  }

  private boxAccess(box: Box, parent?: Snapshot) {
    // An inherited fork may outlive its source. With signing provisioned,
    // a deleted parent must never expose an inherited protected fork.
    const orphan =
      sourceId(box) && !parent && this.config.ingress?.signingSecret;
    return resolveAccess(
      this.config.ingress,
      orphan ? 'signed' : parent?.ingressAccess,
      box.ingressAccess,
    );
  }

  async forSandboxes(boxes: Box[]) {
    const ids = boxes.map(sourceId).filter((id): id is string => !!id);
    const parents = new Map(
      (await this.snapshots.linkSettings(ids)).map((s) => [s.snapshotId, s]),
    );
    return boxes.map((box) => {
      const id = sourceId(box);
      const parent = id ? parents.get(id) : undefined;
      return this.describe(box.ingressAccess, this.boxAccess(box, parent));
    });
  }

  async forSnapshots(snapshots: Snapshot[]) {
    return (await this.snapshotRoutes(snapshots)).map((route) => route.policy);
  }

  private async snapshotRoutes(snapshots: Snapshot[]) {
    const ids = snapshots
      .map((s) => s.ownerSandboxId)
      .filter((id): id is string => !!id);
    const owners = new Map(
      (await this.sandboxes.linkSettings(ids)).map((b) => [b.sandboxId, b]),
    );
    return snapshots.map((s) => {
      const owner = s.ownerSandboxId && owners.get(s.ownerSandboxId);
      const live =
        owner &&
        owner.status === SandboxStatus.RUNNING &&
        owner.snapshotId === s.snapshotId &&
        !owner.hotReserved;
      return {
        ownerId: live ? owner.sandboxId : undefined,
        policy: this.describe(
          s.ingressAccess,
          resolveAccess(
            this.config.ingress,
            s.ingressAccess,
            live ? owner.ingressAccess : undefined,
          ),
        ),
      };
    });
  }

  async resolve(
    label: string,
    entry: IngressEntry | null,
  ): Promise<LinkTarget> {
    if (entry) {
      const [box] = await this.sandboxes.linkSettings([entry.sandboxId]);
      if (box && box.status === SandboxStatus.RUNNING) {
        // Publication can race the subdomain write. Refuse mismatches without
        // tearing down a healthy route or waking a second sandbox.
        if (box.hotReserved || box.subdomain !== label)
          return { access: 'signed' };
        const id = sourceId(box);
        const [parent] = id ? await this.snapshots.linkSettings([id]) : [];
        if (
          box.snapshotId &&
          (!parent || subdomainForSnapshot(parent) !== label)
        ) {
          return { access: 'signed' };
        }
        return {
          access: this.boxAccess(box, parent),
          entry: { ...entry, snapshotId: box.snapshotId },
          snapshotId: box.snapshotId,
        };
      }
    }
    const snapshot = await this.snapshots.findBySubdomain(label);
    if (!snapshot || subdomainForSnapshot(snapshot) !== label) {
      return { stale: !!entry, access: resolveAccess(this.config.ingress) };
    }
    // A missing Redis route does not mean the session ended. Honor the
    // running owner's override and only allow a repair of that session.
    const [route] = await this.snapshotRoutes([snapshot]);
    return {
      stale: !!entry,
      access: route.policy.effectiveIngressAccess,
      snapshotId: snapshot.snapshotId,
      repairOwnerId: route.ownerId,
    };
  }
}
