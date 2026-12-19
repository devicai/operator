import {
  BadRequestException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { CONFIG } from '../config/config.loader';
import {
  HotPoolConfig,
  HotPoolHealthProbeConfig,
  ModuleConfig,
} from '../config/config.types';
import { SandboxRepository } from '../repositories/sandbox.repository';
import { SnapshotRepository } from '../repositories/snapshot.repository';
import { SnapshotsService } from '../snapshots/snapshots.service';
import { SandboxesService } from '../sandboxes/sandboxes.service';
import { ResourceUsageService } from '../providers/resource-usage.service';
import { SandboxDocument, SandboxStatus } from '../schemas/sandbox.schema';
import { SnapshotStatus } from '../schemas/snapshot.schema';
import {
  HOT_POOL_SETTINGS_KEY,
  ModuleSettings,
  ModuleSettingsDocument,
} from '../schemas/module-settings.schema';
import { UpdateHotPoolDto } from './dto/update-hot-pool.dto';
import { checkLinkMode } from '../ingress/access-policy';
import { ClaimHotDto } from './dto/claim-hot.dto';
import {
  HotPoolClaimView,
  HotPoolMetrics,
  HotPoolSandboxView,
  HotPoolStatus,
} from './hot-pool.types';

/** How many past claims `getStatus()` reports. */
const RECENT_CLAIMS_LIMIT = 10;

/** Fallbacks for {@link HotPoolHealthProbeConfig}. */
const PROBE_DEFAULTS = {
  enabled: true,
  timeoutMs: 10_000,
  intervalMs: 300_000,
  maxClaimAttempts: 3,
} as const;

/**
 * Maintains a fleet of pre-restored sandboxes, ready to be claimed instantly.
 *
 * Lifecycle:
 *  1. On boot, merges YAML config with the persisted overrides (Mongo).
 *  2. A reconciliation loop computes the desired pool size from the configured
 *     memory reserve and provisions / removes hot sandboxes accordingly.
 *  3. `claim()` pops the oldest hot sandbox atomically, transfers ownership
 *     and triggers an immediate reconcile to refill the slot.
 */
@Injectable()
export class HotPoolService implements OnModuleInit {
  private readonly logger = new Logger(HotPoolService.name);

  /** Live, in-memory config (YAML defaults overridden by DB-persisted settings). */
  private liveConfig: HotPoolConfig;

  private reconcileTimer: NodeJS.Timeout | null = null;
  private reconcileRunning = false;
  private lastReconcileAt: Date | null = null;
  private lastError: string | null = null;

  // Runtime claim counters (process-local; reset on restart).
  private totalClaims = 0;
  private lastClaimedAt: Date | null = null;

  /**
   * Last time each pooled sandbox proved it could run a process. Process-local
   * on purpose: after a restart every pod is re-probed, which is the safe
   * direction to be wrong in.
   */
  private readonly lastProbeOk = new Map<string, number>();
  /** Pods discarded by a probe, for the status endpoint. */
  private unhealthyEvictions = 0;

  constructor(
    @Inject(CONFIG) private readonly config: ModuleConfig,
    @InjectModel(ModuleSettings.name)
    private readonly settingsModel: Model<ModuleSettingsDocument>,
    private readonly sandboxRepo: SandboxRepository,
    private readonly snapshotRepo: SnapshotRepository,
    @Inject(forwardRef(() => SnapshotsService))
    private readonly snapshotsService: SnapshotsService,
    @Inject(forwardRef(() => SandboxesService))
    private readonly sandboxesService: SandboxesService,
    private readonly resourceUsage: ResourceUsageService,
  ) {
    this.liveConfig = this.cloneConfig(config.hotPool ?? { enabled: false });
  }

  async onModuleInit(): Promise<void> {
    await this.loadPersistedConfig();
    this.resourceUsage.registerHotAccountant({
      getReservedMemoryOverhead: () => this.getReservedMemoryOverhead(),
    });
    this.scheduleReconcile();
    this.logger.log(
      `Hot pool initialized — enabled=${this.liveConfig.enabled} ` +
        `snapshot=${this.liveConfig.snapshotId ?? 'none'}`,
    );
  }

  // ────────────────────────── public API ──────────────────────────

  getConfig(): HotPoolConfig {
    return this.cloneConfig(this.liveConfig);
  }

  /**
   * Replace the live config with the merged result of `current ⊕ patch` and
   * persist it. Triggers an immediate reconcile so the change is visible in
   * the metrics within milliseconds.
   */
  async updateConfig(patch: UpdateHotPoolDto): Promise<HotPoolConfig> {
    if (
      patch.minSize !== undefined &&
      patch.maxSize !== undefined &&
      patch.maxSize !== null &&
      patch.minSize > patch.maxSize
    ) {
      throw new BadRequestException('minSize cannot exceed maxSize');
    }

    // class-transformer materializes every optional field as `undefined` on
    // the DTO instance, which would clobber the live config on spread. Strip
    // explicit undefineds so the merge keeps existing values. An explicit
    // `null` means "clear this field" — fields that support it (e.g.
    // `maxSize`, `targetSize`) are removed from the merged config so their
    // fallback semantics kick back in.
    const sanitized: Partial<HotPoolConfig> = {};
    const cleared = new Set<string>();
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      if (v === null) cleared.add(k);
      else (sanitized as any)[k] = v;
    }

    const merged: any = {
      ...this.liveConfig,
      ...sanitized,
    };
    for (const k of cleared) delete merged[k];
    const next: HotPoolConfig = merged;

    if (next.enabled && !next.snapshotId) {
      throw new BadRequestException(
        'Cannot enable hot pool without a snapshotId',
      );
    }
    if (next.snapshotId) {
      const snapshot = await this.snapshotRepo.findOne(
        { snapshotId: next.snapshotId } as any,
        {},
      );
      if (!snapshot) {
        throw new NotFoundException(
          `Snapshot ${next.snapshotId} not found`,
        );
      }
      if (snapshot.status !== SnapshotStatus.READY) {
        throw new BadRequestException(
          `Snapshot ${next.snapshotId} is not ready (status: ${snapshot.status})`,
        );
      }
    }

    this.liveConfig = next;
    await this.persistConfig();

    // If interval changed, reschedule.
    this.scheduleReconcile();
    // Run once now so the UI sees an immediate effect.
    void this.reconcile().catch((err) => {
      this.logger.warn(
        `Post-update reconcile failed: ${(err as Error).message}`,
      );
    });

    return this.cloneConfig(this.liveConfig);
  }

  async getStatus(): Promise<HotPoolStatus> {
    const metrics = await this.computeMetrics();
    const hotDocs = await this.sandboxRepo.findHotReserved(
      this.liveConfig.snapshotId,
    );
    const now = Date.now();
    const hotSandboxes: HotPoolSandboxView[] = hotDocs.map((d) => ({
      sandboxId: d.sandboxId,
      name: d.name,
      memoryMib: d.memoryMib,
      cpus: d.cpus,
      ageSeconds: Math.max(
        0,
        Math.floor((now - new Date((d as any).createdAt).getTime()) / 1000),
      ),
    }));

    const claimDocs = await this.sandboxRepo.findRecentClaims(
      RECENT_CLAIMS_LIMIT,
    );
    const recentClaims: HotPoolClaimView[] = claimDocs.map((d) => ({
      sandboxId: d.sandboxId,
      name: d.name,
      status: d.status,
      ttlSeconds: d.ttlSeconds,
      claimedAt:
        (d.claimedAt ? new Date(d.claimedAt).toISOString() : null) ??
        ((d.metadata as any)?.hotClaimedAt ?? null),
      expiresAt: d.expiresAt ? new Date(d.expiresAt).toISOString() : null,
      bindingId: d.bindingId ?? null,
    }));

    let snapshotInfo: HotPoolStatus['snapshot'] = null;
    if (this.liveConfig.snapshotId) {
      const snap = await this.snapshotRepo.findOne(
        { snapshotId: this.liveConfig.snapshotId } as any,
        {},
      );
      if (snap) {
        snapshotInfo = { snapshotId: snap.snapshotId, name: snap.name };
      }
    }

    return {
      config: this.cloneConfig(this.liveConfig),
      effective: this.cloneConfig(this.liveConfig),
      metrics,
      snapshot: snapshotInfo,
      hotSandboxes,
      recentClaims,
      lastReconcileAt: this.lastReconcileAt
        ? this.lastReconcileAt.toISOString()
        : null,
      lastError: this.lastError,
    };
  }

  /**
   * Claim the oldest available hot sandbox for the configured snapshot,
   * transferring ownership. Triggers a refill in the background.
   * Throws BadRequest when no sandbox is available — caller is expected to
   * fall back to the regular create path.
   */
  async claim(
    dto: ClaimHotDto,
    terminalOnly = false,
  ): Promise<SandboxDocument> {
    checkLinkMode(this.config.ingress, dto.ingressAccess);
    if (!this.liveConfig.enabled || !this.liveConfig.snapshotId) {
      throw new BadRequestException(
        'Hot pool is disabled or has no snapshot configured',
      );
    }
    const ttlSeconds =
      dto.ttlSeconds ?? this.config.defaults.defaultTtlSeconds;

    // Pods are handed out oldest-first, so a fleet-wide breakage (see
    // HotPoolHealthProbeConfig) is served BEFORE the healthy pods — every
    // claim would land on a dead one. Discard those as we find them; each
    // discard is also a refill, so the pool self-heals as it is used.
    const probe = this.probeSettings();
    const maxAttempts = probe.enabled ? probe.maxClaimAttempts : 1;
    let claimed: SandboxDocument | null = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const candidate = await this.sandboxRepo.atomicClaimHot(
        this.liveConfig.snapshotId,
        {
          bindingId: dto.bindingId,
          ttlSeconds,
          maxTtlSeconds: this.config.defaults.maxTtlSeconds,
          autoExtend: dto.autoExtend,
          ingressAccess: dto.ingressAccess,
          ...(terminalOnly && { terminalOnly }),
        },
      );
      if (!candidate) break;

      if (!probe.enabled) {
        claimed = candidate;
        break;
      }

      const health = await this.sandboxesService.probeHealth(
        candidate,
        probe.timeoutMs,
      );
      if (health.healthy) {
        this.lastProbeOk.set(candidate.sandboxId, Date.now());
        claimed = candidate;
        break;
      }

      this.unhealthyEvictions += 1;
      this.logger.error(
        `Discarding unhealthy hot sandbox ${candidate.sandboxId} on claim ` +
          `(age=${this.ageSeconds(candidate)}s): ${health.reason}`,
      );
      await this.destroyHot(candidate);
    }

    if (!claimed) {
      throw new BadRequestException(
        'No hot sandbox available for the configured snapshot',
      );
    }

    this.totalClaims += 1;
    this.lastClaimedAt = new Date();

    // The pod was registered with the pool's year-long TTL; shrink the Redis
    // key to the claimed lifetime so the registry expires alongside the doc
    // instead of outliving the sandbox by up to a year.
    try {
      await this.sandboxesService.syncRegistryTtl(
        claimed.sandboxId,
        claimed.ttlSeconds,
      );
    } catch (err) {
      this.logger.warn(
        `Could not sync registry TTL for ${claimed.sandboxId}: ${(err as Error).message}`,
      );
    }

    this.logger.log(
      `Claimed hot sandbox ${claimed.sandboxId} (binding=${dto.bindingId ?? '-'}, ` +
        `ttl=${claimed.ttlSeconds}s, totalClaims=${this.totalClaims})`,
    );

    // Fire-and-forget refill.
    void this.reconcile().catch((err) => {
      this.logger.warn(
        `Post-claim reconcile failed: ${(err as Error).message}`,
      );
    });

    return claimed;
  }

  /**
   * Compute the slice of memory currently set aside for the pool. Used by
   * ResourceUsageService to keep on-demand sandboxes from filling the
   * reserved capacity.
   */
  async getReservedMemoryOverhead(): Promise<number> {
    if (!this.liveConfig.enabled || !this.liveConfig.snapshotId) return 0;
    const target = this.computeTargetSize();
    const current = await this.sandboxRepo.countHotReserved(
      this.liveConfig.snapshotId,
    );
    const missingSlots = Math.max(0, target - current);
    const memPer = this.liveConfig.memoryMibPerSandbox ?? 0;
    return missingSlots * memPer;
  }

  /** Public hook so the controller can trigger a one-off reconcile. */
  async forceReconcile(): Promise<HotPoolStatus> {
    await this.reconcile();
    return this.getStatus();
  }

  // ────────────────────────── reconciliation ──────────────────────────

  private scheduleReconcile(): void {
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    const intervalMs = Math.max(
      2000,
      this.liveConfig.reconcileIntervalMs ?? 15000,
    );
    this.reconcileTimer = setInterval(() => {
      void this.reconcile().catch((err) => {
        this.logger.warn(
          `Scheduled reconcile failed: ${(err as Error).message}`,
        );
      });
    }, intervalMs);
  }

  private async reconcile(): Promise<void> {
    if (this.reconcileRunning) return;
    this.reconcileRunning = true;
    try {
      this.lastReconcileAt = new Date();
      this.lastError = null;

      // Always sweep failed/orphan hot pods first — these can leak from a
      // crashed provision or a snapshot change. They occupy DB rows (and,
      // for orphans, real memory) until they're reaped.
      await this.cleanupFailedHotSandboxes();
      if (this.liveConfig.enabled && this.liveConfig.snapshotId) {
        await this.cleanupOrphanHotSandboxes();
        await this.cleanupUnhealthyHotSandboxes();
      }

      if (!this.liveConfig.enabled) {
        // Disabled → drain the pool down to zero.
        await this.drainPool('disabled');
        return;
      }

      if (!this.liveConfig.snapshotId) {
        this.logger.debug('Hot pool enabled but no snapshotId — skipping');
        return;
      }

      const target = this.computeTargetSize();
      const hotDocs = await this.sandboxRepo.findHotReserved(
        this.liveConfig.snapshotId,
      );
      const current = hotDocs.length;

      if (current > target) {
        const toRemove = current - target;
        this.logger.log(
          `Pool over-provisioned (current=${current}, target=${target}) — ` +
            `removing ${toRemove} hot sandbox(es)`,
        );
        // Remove the oldest first so claims always go to a freshly warmed pod.
        for (let i = 0; i < toRemove; i++) {
          const victim = hotDocs[i];
          await this.destroyHot(victim);
        }
        return;
      }

      if (current < target) {
        const toAdd = target - current;
        this.logger.log(
          `Pool under-provisioned (current=${current}, target=${target}) — ` +
            `provisioning ${toAdd} hot sandbox(es)`,
        );
        for (let i = 0; i < toAdd; i++) {
          await this.provisionOne();
        }
      }
    } catch (err) {
      this.lastError = (err as Error).message;
      this.logger.error(
        `Reconcile failed: ${this.lastError}`,
        (err as Error).stack,
      );
    } finally {
      this.reconcileRunning = false;
    }
  }

  /** When the pool is disabled, drain every hot pod regardless of snapshot. */
  private async drainPool(reason: string): Promise<void> {
    const all = await this.sandboxRepo.findHotReserved();
    for (const doc of all) {
      this.logger.log(`Draining hot sandbox ${doc.sandboxId} (${reason})`);
      await this.destroyHot(doc);
    }
  }

  /**
   * Reap hot pods whose `metadata.hotPoolSnapshotId` no longer matches the
   * configured snapshot — they would otherwise hold real memory invisibly
   * (the count() query filters by snapshot, so they aren't in `current`).
   */
  private async cleanupOrphanHotSandboxes(): Promise<void> {
    const all = await this.sandboxRepo.findHotReserved();
    const orphans = all.filter(
      (d) =>
        (d.metadata as any)?.hotPoolSnapshotId !==
        this.liveConfig.snapshotId,
    );
    for (const orphan of orphans) {
      this.logger.log(
        `Removing orphan hot sandbox ${orphan.sandboxId} ` +
          `(was=${(orphan.metadata as any)?.hotPoolSnapshotId ?? 'unknown'} ` +
          `now=${this.liveConfig.snapshotId})`,
      );
      await this.destroyHot(orphan);
    }
  }

  /**
   * Reap pods that no longer answer a probe.
   *
   * The claim path already discards them one by one, but only as fast as
   * sandboxes are claimed — an idle pool would keep a fleet of dead pods
   * warm for days and then serve them all at once. Probing here bounds how
   * long a broken pod stays claimable to `intervalMs`, and every eviction is
   * refilled by the same reconcile pass that found it.
   *
   * Probes are staggered by their own success: a pod that answered less than
   * `intervalMs` ago is skipped, so the steady-state cost is one exec per pod
   * per interval, not one per reconcile tick.
   */
  private async cleanupUnhealthyHotSandboxes(): Promise<void> {
    const probe = this.probeSettings();
    if (!probe.enabled) return;

    const hotDocs = await this.sandboxRepo.findHotReserved(
      this.liveConfig.snapshotId,
    );
    const live = new Set(hotDocs.map((d) => d.sandboxId));
    for (const id of this.lastProbeOk.keys()) {
      if (!live.has(id)) this.lastProbeOk.delete(id);
    }

    const now = Date.now();
    for (const doc of hotDocs) {
      const last = this.lastProbeOk.get(doc.sandboxId);
      if (last !== undefined && now - last < probe.intervalMs) continue;

      const health = await this.sandboxesService.probeHealth(
        doc,
        probe.timeoutMs,
      );
      if (health.healthy) {
        this.lastProbeOk.set(doc.sandboxId, Date.now());
        continue;
      }

      this.unhealthyEvictions += 1;
      this.logger.error(
        `Removing unhealthy hot sandbox ${doc.sandboxId} ` +
          `(age=${this.ageSeconds(doc)}s): ${health.reason}`,
      );
      this.lastProbeOk.delete(doc.sandboxId);
      await this.destroyHot(doc);
    }
  }

  /** Probe knobs with their defaults applied. */
  private probeSettings(): Required<HotPoolHealthProbeConfig> {
    const cfg = this.liveConfig.healthProbe ?? {};
    return {
      enabled: cfg.enabled ?? PROBE_DEFAULTS.enabled,
      timeoutMs: cfg.timeoutMs ?? PROBE_DEFAULTS.timeoutMs,
      intervalMs: cfg.intervalMs ?? PROBE_DEFAULTS.intervalMs,
      maxClaimAttempts:
        cfg.maxClaimAttempts ?? PROBE_DEFAULTS.maxClaimAttempts,
    };
  }

  private ageSeconds(doc: SandboxDocument): number {
    const createdAt = new Date((doc as any).createdAt).getTime();
    if (!Number.isFinite(createdAt)) return 0;
    return Math.max(0, Math.floor((Date.now() - createdAt) / 1000));
  }

  /**
   * Reap hot docs whose status drifted to `failed` (provisioning crashed
   * mid-flight). They don't count toward the live pool but pile up in the
   * DB if left untouched.
   */
  private async cleanupFailedHotSandboxes(): Promise<void> {
    const failed = await this.sandboxRepo.findFailedHotReserved();
    for (const doc of failed) {
      this.logger.warn(
        `Removing failed hot sandbox ${doc.sandboxId}`,
      );
      await this.destroyHot(doc);
    }
  }

  private computeTargetSize(): number {
    const cfg = this.liveConfig;
    const min = cfg.minSize ?? 0;
    // maxSize is an optional safety ceiling. When unset there is no upper
    // bound beyond what `memoryReservePercent` × `memoryMibPerSandbox` already
    // implies — that calculation is the real reserve cap.
    const cap = cfg.maxSize ?? Number.POSITIVE_INFINITY;

    // Explicit fixed size wins.
    if (cfg.targetSize !== undefined && cfg.targetSize !== null) {
      return Math.max(min, Math.min(cap, cfg.targetSize));
    }

    const limit = this.config.resourceLimits?.maxTotalMemoryMib;
    const memPer = cfg.memoryMibPerSandbox ?? 0;
    if (!limit || limit <= 0 || memPer <= 0) {
      // No total cap (or no per-sandbox sizing) → fall back to minSize.
      return Math.max(min, Math.min(cap, min));
    }

    const pct = cfg.memoryReservePercent ?? 0;
    const reserved = Math.floor((limit * pct) / 100);
    const slots = Math.floor(reserved / memPer);
    return Math.max(min, Math.min(cap, slots));
  }

  private async computeMetrics(): Promise<HotPoolMetrics> {
    const target = this.liveConfig.enabled ? this.computeTargetSize() : 0;
    const current = await this.sandboxRepo.countHotReserved(
      this.liveConfig.snapshotId,
    );
    const currentMemoryMib = await this.sandboxRepo.aggregateHotMemoryMib(
      this.liveConfig.snapshotId,
    );
    const memPer = this.liveConfig.memoryMibPerSandbox ?? 0;
    const targetMemoryMib = target * memPer;
    const totalLimit = this.config.resourceLimits?.maxTotalMemoryMib ?? null;
    const reservedPercent = this.liveConfig.memoryReservePercent ?? null;
    const reservedMib =
      totalLimit && reservedPercent !== null
        ? Math.floor((totalLimit * reservedPercent) / 100)
        : targetMemoryMib;

    return {
      current,
      currentMemoryMib,
      target,
      targetMemoryMib,
      reservedPercent,
      reservedMib,
      totalLimitMib: totalLimit,
      totalClaims: this.totalClaims,
      lastClaimedAt: this.lastClaimedAt
        ? this.lastClaimedAt.toISOString()
        : null,
      unhealthyEvictions: this.unhealthyEvictions,
    };
  }

  private async provisionOne(): Promise<void> {
    if (!this.liveConfig.snapshotId) return;
    try {
      const sandbox = await this.snapshotsService.provisionHotReserve(
        this.liveConfig.snapshotId,
        {
          cpus: this.liveConfig.cpus,
          memoryMib: this.liveConfig.memoryMibPerSandbox,
        },
      );
      this.logger.log(
        `Provisioned hot sandbox ${sandbox.sandboxId} ` +
          `(snapshot=${this.liveConfig.snapshotId}, mem=${sandbox.memoryMib}MiB)`,
      );
    } catch (err) {
      this.lastError = (err as Error).message;
      this.logger.error(
        `Failed to provision hot sandbox: ${this.lastError}`,
      );
    }
  }

  private async destroyHot(doc: SandboxDocument): Promise<void> {
    try {
      await this.sandboxesService.destroy(doc.sandboxId, {});
    } catch (err) {
      this.logger.warn(
        `Error destroying hot sandbox ${doc.sandboxId}: ${(err as Error).message}`,
      );
    }
  }

  // ────────────────────────── persistence ──────────────────────────

  private async loadPersistedConfig(): Promise<void> {
    try {
      const doc = await this.settingsModel
        .findOne({ key: HOT_POOL_SETTINGS_KEY })
        .lean()
        .exec();
      if (doc?.value) {
        // Drop null/undefined keys so YAML defaults survive when an older
        // persisted record has nulled-out fields.
        const sanitized: Partial<HotPoolConfig> = {};
        for (const [k, v] of Object.entries(doc.value)) {
          if (v !== null && v !== undefined) (sanitized as any)[k] = v;
        }
        this.liveConfig = {
          ...this.liveConfig,
          ...sanitized,
        };
        this.logger.log('Loaded persisted hot pool config');
      }
    } catch (err) {
      this.logger.warn(
        `Failed to load persisted hot pool config: ${(err as Error).message}`,
      );
    }
  }

  private async persistConfig(): Promise<void> {
    try {
      await this.settingsModel
        .findOneAndUpdate(
          { key: HOT_POOL_SETTINGS_KEY },
          { $set: { value: this.liveConfig } },
          { upsert: true, new: true },
        )
        .exec();
    } catch (err) {
      this.logger.error(
        `Failed to persist hot pool config: ${(err as Error).message}`,
      );
    }
  }

  private cloneConfig(c: HotPoolConfig): HotPoolConfig {
    return JSON.parse(JSON.stringify(c));
  }

  // For tests / shutdown.
  onApplicationShutdown(): void {
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
  }
}
