import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { signedUrl } from './signed-access';
import { CONFIG } from '../config/config.loader';
import { IngressConfig, ModuleConfig } from '../config/config.types';
import {
  RUNTIME_PROVIDER,
  RuntimeProvider,
} from '../runtime/runtime-provider.interface';
import { SandboxDocument } from '../schemas/sandbox.schema';
import { SandboxRepository } from '../repositories/sandbox.repository';
import { SnapshotRepository } from '../repositories/snapshot.repository';
import { IngressEntry, IngressRegistry } from './ingress-registry';
import { subdomainForSnapshot, toDnsLabel } from './subdomain.util';

export interface PublishResult {
  /** Subdomain assigned to the sandbox (label only, no domain). */
  subdomain: string;
  /** Public URL the sandbox is reachable at, including scheme. */
  publicUrl: string;
  /** Internal endpoint the proxy will forward to (host:port). */
  internalEndpoint: string;
}

/**
 * Coordinates assignment, persistence and teardown of public subdomains for
 * sandboxes. The actual request routing is done by `IngressProxyServer`,
 * which reads the same Redis registry this service writes to.
 */
@Injectable()
export class IngressService implements OnModuleInit {
  private readonly logger = new Logger(IngressService.name);

  constructor(
    @Inject(CONFIG) private readonly config: ModuleConfig,
    @Inject(RUNTIME_PROVIDER) private readonly runtime: RuntimeProvider,
    private readonly registry: IngressRegistry,
    private readonly snapshotRepo: SnapshotRepository,
    private readonly sandboxRepo: SandboxRepository,
  ) {}

  async onModuleInit(): Promise<void> {
    if (!this.isEnabled()) return;
    // Deliberately not awaited: a slow or unreachable runtime must not hold up
    // the whole application boot, and every sandbox is repaired independently.
    if (this.runtime.plan) {
      this.runtime.onEnrolled = (id) => void this.republishRunningSandboxes(id);
    }
    void this.republishRunningSandboxes();
  }

  /**
   * Reattach to sandboxes that were already published before this process
   * started.
   *
   * Reachability lives in the container, not in Redis. Docker puts each sandbox
   * on its own bridge network and `publish` joins THIS container to it — a
   * connection that dies with the container. So after any restart or redeploy
   * the routes in Redis still resolve, but the addresses they name are no
   * longer routable from here: packets vanish, requests hang until the upstream
   * timeout, and visitors get a slow 502. Worse, a route that exists blocks the
   * wake-up from replacing it, so nothing recovers until the sandbox expires.
   *
   * Republishing is idempotent and also picks up an address that changed while
   * we were away.
   */
  private async republishRunningSandboxes(workerId?: string): Promise<void> {
    let sandboxes: SandboxDocument[];
    try {
      sandboxes = await this.sandboxRepo.findPublished();
    } catch (err) {
      this.logger.warn(
        `Could not list published sandboxes to reattach: ${(err as Error).message}`,
      );
      return;
    }
    if (!sandboxes.length) return;

    let repaired = 0;
    for (const sandbox of sandboxes) {
      if (workerId && sandbox.metadata.workerId !== workerId) continue;
      try {
        const result = await this.publish(sandbox);
        if (result) {
          await this.sandboxRepo.updateById(
            sandbox._id.toString(),
            { $set: result },
            {},
          );
          repaired += 1;
        }
      } catch (err) {
        this.logger.warn(
          `Could not reattach sandbox ${sandbox.sandboxId}: ${(err as Error).message}`,
        );
      }
    }
    this.logger.log(
      `Reattached ${repaired}/${sandboxes.length} published sandbox(es) after startup`,
    );
  }

  /**
   * Move the live routes of a snapshot's running sandboxes to the subdomain
   * the snapshot now has.
   *
   * A route lives in the registry, not on the snapshot, so changing the slug
   * alone leaves every sandbox already serving it on the old subdomain until it
   * dies. When the slug is handed from one snapshot to another — what Devic
   * does when it re-bakes an Environment — that meant the address kept serving
   * the replaced snapshot for as long as a visit kept its sandbox alive, and
   * the new snapshot could not be reached at all. `publish` drops the old
   * route when the subdomain changes, so republishing is the whole move.
   *
   * Best-effort per sandbox; returns how many were moved.
   */
  async republishSnapshot(snapshotId: string): Promise<number> {
    if (!this.isEnabled()) return 0;
    const sandboxes = await this.sandboxRepo.findPublished({ snapshotId });
    let moved = 0;
    for (const sandbox of sandboxes) {
      try {
        const result = await this.publish(sandbox);
        if (!result) continue;
        await this.sandboxRepo.updateById(
          sandbox._id.toString(),
          { $set: result },
          {},
        );
        moved += 1;
      } catch (err) {
        this.logger.warn(
          `Could not move sandbox ${sandbox.sandboxId} to the new subdomain ` +
            `of snapshot ${snapshotId}: ${(err as Error).message}`,
        );
      }
    }
    return moved;
  }

  requiresToken(): boolean {
    return this.isEnabled() && this.config.ingress?.access === 'signed';
  }

  signSandbox(sandbox: SandboxDocument) {
    if (
      !sandbox.subdomain ||
      sandbox.status !== 'running' ||
      sandbox.hotReserved
    ) {
      throw new ConflictException('Sandbox is not published');
    }
    return signedUrl(
      this.config.ingress,
      sandbox.subdomain,
      'box-' + sandbox.sandboxId,
    );
  }

  signSnapshot(snapshot: { slug?: string; snapshotId: string }) {
    return signedUrl(
      this.config.ingress,
      subdomainForSnapshot(snapshot),
      'snap-' + snapshot.snapshotId,
    );
  }

  /** Whether the ingress feature is enabled in the loaded config. */
  isEnabled(): boolean {
    return Boolean(this.config.ingress?.enabled);
  }

  /** Resolve the configured ingress block. Throws when ingress is disabled. */
  private requireConfig(): Required<
    Pick<
      IngressConfig,
      | 'enabled'
      | 'wildcardDomain'
      | 'publicScheme'
      | 'proxyPort'
      | 'proxyHost'
      | 'defaultUpstreamPort'
      | 'upstreamTimeoutMs'
      | 'registryMaxTtlSeconds'
    >
  > {
    const cfg = this.config.ingress;
    if (!cfg?.enabled) {
      throw new Error('Ingress is disabled');
    }
    return {
      enabled: cfg.enabled,
      wildcardDomain: cfg.wildcardDomain,
      publicScheme: cfg.publicScheme ?? 'https',
      proxyPort: cfg.proxyPort ?? 8080,
      proxyHost: cfg.proxyHost ?? '0.0.0.0',
      defaultUpstreamPort: cfg.defaultUpstreamPort ?? 80,
      upstreamTimeoutMs: cfg.upstreamTimeoutMs ?? 30000,
      registryMaxTtlSeconds: cfg.registryMaxTtlSeconds ?? 24 * 60 * 60,
    };
  }

  /**
   * Publish a sandbox under its public subdomain. No-op (returns null) if
   * the ingress feature is disabled. Returns the publication metadata so the
   * caller can persist it on the sandbox doc.
   */
  async publish(sandbox: SandboxDocument): Promise<PublishResult | null> {
    if (!this.isEnabled()) return null;
    const cfg = this.requireConfig();

    if (sandbox.snapshotId) {
      const snapshot = await this.snapshotRepo.findOne(
        { snapshotId: sandbox.snapshotId } as any,
        {},
      );
      if (
        snapshot?.ownerSandboxId &&
        snapshot.ownerSandboxId !== sandbox.sandboxId
      ) {
        throw new Error('SNAPSHOT_OWNED_BY_ANOTHER_SANDBOX');
      }
    }

    // Allow the runtime to make the sandbox reachable from this process
    // (e.g. Docker connects the local container to the per-sandbox bridge).
    if (this.runtime.attachLocal) {
      try {
        await this.runtime.attachLocal(sandbox.name);
      } catch (err) {
        this.logger.warn(
          `attachLocal(${sandbox.name}) failed: ${(err as Error).message}`,
        );
      }
    }

    const upstreamPort = sandbox.exposedHttpPort ?? cfg.defaultUpstreamPort;
    const address = await this.runtime.getAddress(sandbox.name, upstreamPort);
    if (!address) {
      this.logger.warn(
        `Cannot publish sandbox ${sandbox.sandboxId}: runtime did not return an address for port ${upstreamPort}`,
      );
      return null;
    }

    const subdomain = await this.resolveSubdomain(sandbox);
    if (sandbox.subdomain && sandbox.subdomain !== subdomain) {
      await this.registry.unpublish(sandbox.subdomain, sandbox.sandboxId);
    }
    const entry: IngressEntry = {
      ...(sandbox.snapshotId ? { snapshotId: sandbox.snapshotId } : {}),
      sandboxId: sandbox.sandboxId,
      upstreamHost: address.host,
      upstreamPort: address.port,
    };
    const ttl = this.computeTtlSeconds(sandbox, cfg.registryMaxTtlSeconds);
    await this.registry.publish(subdomain, entry, ttl);

    const publicUrl = `${cfg.publicScheme}://${subdomain}.${cfg.wildcardDomain}`;
    const internalEndpoint = `${address.host}:${address.port}`;

    this.logger.log(
      `Published sandbox ${sandbox.sandboxId} at ${publicUrl} → ${internalEndpoint}`,
    );

    return { subdomain, publicUrl, internalEndpoint };
  }

  /** Remove a sandbox's subdomain entry. Idempotent. */
  async unpublish(
    sandbox: Pick<SandboxDocument, 'sandboxId' | 'subdomain' | 'name'>,
  ): Promise<void> {
    if (!this.isEnabled()) return;
    const subdomain = sandbox.subdomain ?? toDnsLabel(sandbox.sandboxId);
    // Only give up the route if it is still ours. The subdomain belongs to the
    // snapshot, so a later sandbox restored from it may already have taken the
    // address over — and this one going away must not take that one down.
    const removed = await this.registry.unpublish(subdomain, sandbox.sandboxId);

    if (this.runtime.detachLocal && sandbox.name) {
      try {
        await this.runtime.detachLocal(sandbox.name);
      } catch (err) {
        this.logger.debug(
          `detachLocal(${sandbox.name}) ignored: ${(err as Error).message}`,
        );
      }
    }

    this.logger.log(
      removed
        ? `Unpublished sandbox ${sandbox.sandboxId} (${subdomain})`
        : `Sandbox ${sandbox.sandboxId} released: ${subdomain} is served by another sandbox`,
    );
  }

  /**
   * Refresh the TTL on an already-published subdomain. Used when the caller
   * extends the sandbox lifetime via `extendTtl`.
   */
  async refreshTtl(
    sandbox: Pick<SandboxDocument, 'sandboxId' | 'subdomain' | 'expiresAt'>,
  ): Promise<void> {
    if (!this.isEnabled() || !sandbox.subdomain) return;
    const cfg = this.requireConfig();
    const ttl = this.computeTtlSeconds(
      sandbox as SandboxDocument,
      cfg.registryMaxTtlSeconds,
    );
    await this.registry.extendTtl(
      sandbox.subdomain.toLowerCase(),
      ttl,
      sandbox.sandboxId,
    );
  }

  /**
   * The public URL a snapshot is served at, or null when ingress is off.
   *
   * Callers (Devic, the UI) need this without a sandbox running: the address
   * belongs to the snapshot, so it is valid — and worth showing — even while
   * nothing is up. Only this module knows the wildcard domain, so deriving it
   * here keeps that configuration in one place.
   */
  publicUrlForSnapshot(snapshot: {
    slug?: string | null;
    snapshotId: string;
  }): string | null {
    if (!this.isEnabled()) return null;
    const cfg = this.requireConfig();
    return `${cfg.publicScheme}://${subdomainForSnapshot(snapshot)}.${cfg.wildcardDomain}`;
  }

  /**
   * The subdomain a sandbox is published under.
   *
   * A sandbox restored from a snapshot answers on the SNAPSHOT's subdomain, so
   * the URL of whatever it serves survives across sessions — `restoreInternal`
   * mints a new `sandboxId` every time, and publishing by that id would hand
   * out a different URL on every restore. Anything not born of a snapshot keeps
   * the historical behaviour of being published under its own id.
   *
   * Only linked owners use the stable snapshot URL. Forks and hot-pool
   * sessions publish their own sandbox ID, even when restoredFrom is present.
   */
  private async resolveSubdomain(sandbox: SandboxDocument): Promise<string> {
    const origin = sandbox.snapshotId;
    if (!origin) return toDnsLabel(sandbox.sandboxId);

    try {
      const snapshot = await this.snapshotRepo.findOne(
        { snapshotId: origin } as any,
        {},
      );
      if (snapshot) return subdomainForSnapshot(snapshot);
    } catch (err) {
      this.logger.warn(
        `Could not resolve the subdomain of snapshot ${origin}, falling back ` +
          `to the sandbox id: ${(err as Error).message}`,
      );
    }
    // The snapshot was deleted while this sandbox was running, or the lookup
    // failed. Publishing under the sandbox id keeps it reachable.
    return toDnsLabel(sandbox.sandboxId);
  }

  private computeTtlSeconds(
    sandbox: Pick<SandboxDocument, 'expiresAt'>,
    maxTtl: number,
  ): number {
    if (!sandbox.expiresAt) return maxTtl;
    const remainingMs = new Date(sandbox.expiresAt).getTime() - Date.now();
    if (remainingMs <= 0) return 60;
    return Math.min(maxTtl, Math.ceil(remainingMs / 1000) + 60);
  }
}
