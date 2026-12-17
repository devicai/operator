import {
  ConflictException,
  ForbiddenException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import type { mongo } from 'mongoose';
import type { ControllerRuntime } from '../controller';
import { Capacity, dimensions, fits } from '../placement';
import { digest, issue } from './enrollment';
import { Nova, ProviderError } from './nova';
import {
  compatibleWorker,
  failureReason,
  hostProfile,
  HostProfile,
} from './profile';
import type { OpenStackSettings } from './settings';

type State =
  | 'requested'
  | 'booting'
  | 'joining'
  | 'ready'
  | 'draining'
  | 'deleting'
  | 'removed'
  | 'rejected';
interface Host {
  _id: string;
  deployment: string;
  project: string;
  region: string;
  nonce: string;
  request: string;
  automatic: boolean;
  state: State;
  created: number;
  rate: number;
  ticket?: string;
  serverId?: string;
  fingerprint?: string;
  profile?: HostProfile;
  volume?: string;
  joined?: number;
  ended?: number;
  reason?: string;
}
type Change = Partial<Omit<Host, '_id'>>;
const live = { state: { $nin: ['removed', 'rejected'] as State[] } };
const starting = (h: Host) =>
  ['requested', 'booting', 'joining'].includes(h.state);
const money = (eur: number) => Number(eur.toFixed(6));
const HOUR = 3600000;

// One writer per dedicated controller DB (claimController). Persist intent
// before every cloud mutation. A missing heartbeat is never proof of deletion.
export class OpenStackPool {
  private readonly log = new Logger(OpenStackPool.name);
  private readonly hosts: mongo.Collection<Host>;
  private readonly idle = new Map<string, number>();
  private readonly blocked = new Map<string, string>();
  private readonly requests = new Map<string, Capacity>();
  private serial = Promise.resolve();
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopped = false;
  private nextStart = 0;
  private error?: string;

  constructor(
    readonly c: OpenStackSettings,
    private readonly db: mongo.Db,
    private readonly runtime: ControllerRuntime,
    private readonly nova: Nova,
  ) {
    this.hosts = db.collection<Host>('operator_openstack_workers', {
      writeConcern: { w: 'majority' },
    });
  }

  private exclusive<T>(f: () => Promise<T>) {
    const next = this.serial.then(() => {
      if (this.stopped) throw new ServiceUnavailableException();
      return f();
    });
    this.serial = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  private authorize(h: Host) {
    if (h.fingerprint && ['joining', 'ready', 'draining'].includes(h.state))
      this.runtime.authorize(
        h._id,
        h.fingerprint,
        h.state !== 'ready' || !hostProfile.safeParse(h.profile).success,
        h.volume,
      );
    else this.runtime.revoke(h._id);
  }

  async start() {
    await this.hosts.createIndex(
      { deployment: 1, request: 1 },
      { unique: true },
    );
    await this.hosts.createIndex({ deployment: 1, created: -1 });
    const previous = await this.active();
    for (const h of previous) this.authorize(h);
    // Allow existing workers to reconnect before satisfying the minimum.
    if (previous.some((h) => h.state === 'ready'))
      this.nextStart = Date.now() + 15000;
    if (this.c.auto) {
      this.runtime.onPlacement = (id, need) => {
        // Sessions shorter than one reconciliation tick also reset idle time.
        this.idle.delete(id);
        this.requests.delete(JSON.stringify(need));
      };
      this.runtime.requestCapacity = (need) => {
        if (
          !dimensions.every(
            (k) =>
              Number.isSafeInteger(need[k]) &&
              need[k] > 0 &&
              need[k] <= this.c.capacity[k],
          )
        )
          return false;
        // Coalesce retries and bursts. A fresh capacity check precedes each
        // launch. A single boot at a time bounds spend during demand spikes.
        const key = JSON.stringify(need);
        if (!this.requests.has(key) && this.requests.size < 256) {
          this.requests.set(key, need);
          this.schedule();
        }
        return true;
      };
    }
    this.timer = setInterval(() => this.schedule(), 5000);
    this.schedule();
  }
  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.runtime.requestCapacity = undefined;
    this.runtime.onPlacement = undefined;
    await this.serial;
  }

  private schedule() {
    if (this.running || this.stopped) return;
    this.running = true;
    void this.reconcile()
      .catch(() => {
        this.error = 'Reconciliation failed';
        this.log.warn(this.error);
      })
      .finally(() => {
        this.running = false;
      });
  }
  private async active() {
    const rows = await this.hosts.find(live).toArray();
    if (
      rows.some(
        (h) =>
          h.project !== this.c.projectId ||
          h.region !== this.c.region ||
          h.deployment !== this.c.deployment,
      )
    )
      throw Error(
        'Drain the existing OpenStack pool before changing project, region or deployment',
      );
    return rows;
  }
  private async change(h: Host, values: Change) {
    const updated = await this.hosts.findOneAndUpdate(
      { _id: h._id, state: h.state },
      {
        $set: values,
        ...(values.state &&
          values.state !== 'booting' && { $unset: { ticket: '' as const } }),
      },
      { returnDocument: 'after' },
    );
    if (!updated) throw new ConflictException('Worker state changed');
    this.authorize(updated);
    return updated;
  }

  private async launch(request: string, automatic: boolean) {
    const { deployment, region, hourlyEur: rate, projectId: project } = this.c;
    const existing = await this.hosts.findOne({ deployment, request });
    if (existing) return existing;
    const rows = await this.active();
    if (
      rows.length >= this.c.maxWorkers ||
      rows.reduce((v, h) => v + h.rate, rate) > this.c.maxHourlyEur + 1e-10
    )
      throw new ConflictException(
        'OpenStack pool or hourly spend limit reached',
      );
    const starts = await this.hosts.countDocuments({
      deployment,
      created: { $gt: Date.now() - HOUR },
    });
    if (starts >= this.c.maxStartsPerHour)
      throw new ConflictException('Hourly launch limit reached');
    // Authenticate before reserving an operation. Once sent, a failed POST
    // may still result in a billable instance.
    await this.nova.connect();
    const secret = randomBytes(32).toString('hex');
    const h: Host = {
      _id: 'os-' + randomBytes(12).toString('hex'),
      deployment,
      project,
      region,
      nonce: randomUUID(),
      request,
      rate,
      created: Date.now(),
      automatic,
      state: 'requested',
      ticket: digest(secret),
    };
    await this.hosts.insertOne(h);
    let serverId: string;
    try {
      serverId = await this.nova.create(h, secret);
    } catch (e) {
      if (
        e instanceof ProviderError &&
        [400, 401, 403, 404, 409, 413, 422, 429].includes(e.status)
      )
        return this.change(h, {
          state: 'rejected',
          ended: Date.now(),
          reason: e.message,
        });
      this.blocked.set(h._id, 'Awaiting confirmation from Nova');
      return h;
    }
    return this.change(h, { serverId, state: 'booting' });
  }

  create(key: string) {
    return this.exclusive(async () =>
      this.view(await this.launch(digest(key), false)),
    );
  }
  drain(id: string) {
    return this.exclusive(async () => {
      const h = await this.hosts.findOne({
        _id: id,
        deployment: this.c.deployment,
      });
      if (!h) throw new NotFoundException();
      if (
        h.state === 'draining' ||
        h.state === 'deleting' ||
        h.state === 'removed'
      )
        return this.view(h);
      if (h.state !== 'ready')
        throw new ConflictException('Worker has not joined');
      return this.view(
        await this.change(h, { state: 'draining', reason: 'Manual drain' }),
      );
    });
  }

  async enroll(
    id: string,
    serverId: string,
    secret: string,
    publicKey: string | undefined,
    report: unknown,
  ) {
    const check = {
      _id: id,
      deployment: this.c.deployment,
      ticket: digest(secret),
      serverId,
      state: 'booting' as const,
    };
    if (!(await this.hosts.findOne(check))) throw new ForbiddenException();
    return this.exclusive(async () => {
      const h = await this.hosts.findOne(check);
      if (!h || this.overdue(h)) throw new ForbiddenException();
      const server = await this.nova.get(h);
      if (server?.status !== 'ACTIVE') throw new ServiceUnavailableException();
      // A failure report can retire only a never-admitted VM with a valid
      // one-use ticket and a matching Nova identity. Never trust a client ID alone.
      const profile = hostProfile.safeParse(report);
      const image = server.image;
      const expectedImage =
        image &&
        typeof image === 'object' &&
        'id' in image &&
        image.id === this.c.imageId;
      if (!profile.success || !expectedImage) {
        const reason = expectedImage
          ? failureReason(report)
          : 'Unexpected Nova worker image';
        await this.change(h, { state: 'deleting', reason });
        this.schedule();
        throw new UnprocessableEntityException(reason);
      }
      if (!publicKey) throw new ForbiddenException();
      const { certificate, fingerprint } = await issue(this.c, id, publicKey);
      await this.change(h, {
        state: 'joining',
        fingerprint,
        profile: profile.data,
      });
      return {
        certificate,
        capacity: this.c.capacity,
        pool: this.runtime.c.pool,
        port: this.runtime.c.port,
      };
    });
  }

  private overdue(h: Host) {
    return Date.now() - h.created >= this.c.bootSeconds * 1000;
  }

  // Check all extension scopes. A terminal document may still be referenced
  // by a journal. The separate worker acknowledgement covers orphaned disks.
  private async retained(id: string) {
    const boxes = this.db.collection('sandboxes');
    const filter = { 'metadata.workerId': id };
    if (
      await boxes.findOne(
        {
          ...filter,
          $or: [
            { status: { $nin: ['expired', 'stopped', 'failed'] } },
            { savingSnapshotId: { $ne: null } },
            { savingAttemptId: { $ne: null } },
          ],
        },
        { projection: { _id: 1 } },
      )
    )
      return true;
    const ids = await boxes.distinct('sandboxId', filter);
    const snapshot = await this.db.collection('snapshots').findOne(
      {
        $or: [
          { 'remoteArtifact.pin.workerId': id },
          { 'pendingSave.artifact.pin.workerId': id },
          { 'recoveryGeneration.artifact.pin.workerId': id },
          { 'retiredArtifacts.artifact.pin.workerId': id },
          // Terminal owners linger until the next restore. Only the durable,
          // idle generation can safely outlive its terminal sandbox.
          {
            ownerSandboxId: { $in: ids },
            $or: [
              { saveState: { $ne: 'idle' } },
              { remoteArtifact: null },
              { pendingSave: { $ne: null } },
            ],
          },
          { savingSandboxId: { $in: ids } },
          { 'pendingSave.sandbox': { $in: ids } },
        ],
      },
      { projection: { _id: 1 } },
    );
    return !!snapshot;
  }

  private async check(host: Host, allowIdle: boolean) {
    let h = host;
    const id = h._id;
    this.blocked.delete(id);
    this.authorize(h);
    if (h.state === 'requested') {
      const match = await this.nova.find(h);
      if (!match) {
        this.blocked.set(
          id,
          this.overdue(h)
            ? 'Unknown creation outcome, inspect Nova'
            : 'Awaiting confirmation from Nova',
        );
        return;
      }
      h = await this.change(h, { state: 'booting', serverId: match.id });
    }
    const w = this.runtime.prewarmInventory().find((w) => w.id === id);
    if (starting(h)) {
      if (
        h.state === 'joining' &&
        w &&
        w.captureVersion === 2 &&
        !this.overdue(h)
      ) {
        if (!hostProfile.safeParse(h.profile).success || !compatibleWorker(w)) {
          await this.change(h, {
            state: 'deleting',
            reason: 'Incompatible worker heartbeat',
          });
          return;
        }
        await this.change(h, {
          state: 'ready',
          joined: Date.now(),
          volume: w.volume,
        });
        return;
      }
      // Nova can accept the POST and then fail to schedule the VM. Only
      // an explicit ERROR on our verified server is an early failure.
      const overdue = this.overdue(h);
      if (!overdue) {
        if (h.state !== 'booting') return;
        const server = await this.nova.get(h);
        if (server?.status !== 'ERROR') return;
      }
      // Neither booting nor joining has ever been allowed placement.
      h = await this.change(h, {
        state: 'deleting',
        reason: overdue ? 'Boot timed out' : 'Nova build failed',
      });
    }
    if (h.state === 'ready') {
      // Preserve workloads already admitted by an earlier release. These
      // workers can reconnect for recovery and explicit drain, never placement.
      if (
        !hostProfile.safeParse(h.profile).success ||
        (w && !compatibleWorker(w))
      ) {
        this.idle.delete(id);
        this.blocked.set(id, 'Incompatible worker profile, drain and replace');
        return;
      }
      const now = Date.now();
      if (
        !w ||
        w.draining ||
        w.used.slots ||
        !allowIdle ||
        !this.c.auto ||
        !h.automatic
      ) {
        this.idle.delete(id);
        if (!w) this.blocked.set(id, 'Worker offline');
        return;
      }
      if (!this.idle.has(id)) this.idle.set(id, now);
      if (
        now - h.joined! < this.c.minimumLifetimeSeconds * 1000 ||
        now - this.idle.get(id)! < this.c.cooldownSeconds * 1000
      )
        return;
      const idleSince = this.idle.get(id);
      if (await this.retained(id)) {
        this.blocked.set(id, 'Sandbox or snapshot retained');
        this.idle.delete(id);
        return;
      }
      if (this.idle.get(id) !== idleSince || this.requests.size) return;
      h = await this.change(h, { state: 'draining', reason: 'Idle' });
    }
    if (h.state === 'draining') {
      this.idle.delete(id);
      if (
        !w ||
        w.used.slots ||
        !h.volume ||
        (await this.retained(id)) ||
        !(await this.runtime.confirmEmpty(id, h.volume))
      ) {
        this.blocked.set(
          id,
          !w
            ? 'Worker offline'
            : 'Waiting for all containers, reservations and saves to clear',
        );
        return;
      }
      h = await this.change(h, { state: 'deleting' });
    }
    if (h.state === 'deleting') {
      if ((await this.nova.destroy(h)) === 'absent')
        await this.change(h, { state: 'removed', ended: Date.now() });
    }
  }

  reconcile() {
    return this.exclusive(async () => {
      const rows = await this.active();
      let failed = false;
      const online = new Set(
        this.runtime
          .workers()
          .filter((w) => !w.draining)
          .map((w) => w.id),
      );
      let spare =
        rows.filter((h) => h.state === 'ready' && online.has(h._id)).length -
        this.c.minWorkers;
      for (const h of rows) {
        try {
          const canDrain = spare > 0 && !this.requests.size;
          await this.check(h, canDrain);
          if (
            canDrain &&
            h.state === 'ready' &&
            h.automatic &&
            !(await this.hosts.findOne({ _id: h._id, state: 'ready' }))
          )
            spare--;
        } catch {
          this.idle.delete(h._id);
          this.blocked.set(h._id, 'Verification failed, retrying');
          failed = true;
          this.error = 'Worker reconciliation failed';
        }
      }
      if (failed || !this.c.auto || Date.now() < this.nextStart) return;
      const active = await this.active();
      const needs = [...this.requests.values()];
      this.requests.clear();
      if (active.some(starting)) return;
      const workers = this.runtime.prewarmInventory();
      const deficit =
        active.filter(
          (h) =>
            h.state === 'ready' &&
            workers.some((w) => w.id === h._id && !w.draining),
        ).length < this.c.minWorkers;
      if (!deficit && !needs.some((n) => !workers.some((w) => fits(w, n))))
        return;
      this.nextStart = Date.now() + 15000;
      try {
        const h = await this.launch(randomUUID(), true);
        this.error = h.state === 'rejected' ? h.reason : undefined;
      } catch (e) {
        this.error =
          e instanceof ConflictException
            ? e.message
            : 'OpenStack launch failed';
      }
    });
  }
  private view(h: Host) {
    const elapsed =
      h.state === 'rejected'
        ? 0
        : Math.max(0, (h.ended ?? Date.now()) - h.created);
    return {
      id: h._id,
      serverId: h.serverId,
      state: h.state,
      automatic: h.automatic,
      createdAt: new Date(h.created),
      joinedAt: h.joined ? new Date(h.joined) : undefined,
      removedAt: h.ended ? new Date(h.ended) : undefined,
      profile: h.profile,
      reason: h.reason,
      blocked: this.blocked.get(h._id),
      hourlyEur: h.rate,
      estimatedEur: money((elapsed / HOUR) * h.rate),
    };
  }
  async status() {
    const active = await this.active();
    const recent = await this.hosts
      .find({
        deployment: this.c.deployment,
        state: { $in: ['removed', 'rejected'] },
      })
      .sort({ created: -1 })
      .limit(20)
      .toArray();
    const workers = this.runtime.workers();
    return {
      deployment: this.c.deployment,
      region: this.c.region,
      auto: this.c.auto,
      maxWorkers: this.c.maxWorkers,
      minWorkers: this.c.minWorkers,
      maxHourlyEur: this.c.maxHourlyEur,
      maxStartsPerHour: this.c.maxStartsPerHour,
      hourlyEurPerFullSlot: money(this.c.hourlyEur / this.c.capacity.slots),
      hourlyEur: money(active.reduce((sum, h) => sum + h.rate, 0)),
      lastError: this.error,
      workers: [...active, ...recent].map((h) => ({
        ...this.view(h),
        heartbeat: workers.find((w) => w.id === h._id),
      })),
    };
  }
}
