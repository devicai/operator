import type { WorkerEmail } from '../email-config';
import type { MailEvent } from '../worker-mailer';
import { publishForward } from './bootstrap';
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
import { DemandForecast } from './forecast';
import { digest, issue } from './enrollment';
import { Nova, MissingRegion, ProviderError } from './nova';
import {
  compatibleWorker,
  failureReason,
  hostProfile,
  HostProfile,
} from './profile';
import { targets, type LaunchTarget, type OpenStackSettings } from './settings';

type Outcome = 'removed' | 'rejected';
interface Attempt {
  priority: number;
  region: string;
  flavorId: string;
  serverId?: string;
  created: number;
  ended: number;
  rate: number;
  state: Outcome;
  reason: string;
}
type State =
  | 'requested'
  | 'booting'
  | 'joining'
  | 'ready'
  | 'draining'
  | 'deleting'
  | 'retrying'
  | Outcome;
interface Host {
  emailQueue?: MailEvent[];
  _id: string;
  deployment: string;
  project: string;
  region: string;
  nonce: string;
  request: string;
  target?: LaunchTarget;
  priority?: number;
  policy?: string;
  need?: Capacity;
  predicted?: boolean;
  history?: Attempt[];
  outcome?: Outcome;
  failedBuild?: boolean;
  fallbackStopped?: string;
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
type Intent = Pick<Host, 'request' | 'automatic' | 'need' | 'predicted'>;
const live = { state: { $nin: ['removed', 'rejected'] as State[] } };
const starting = (h: Host) =>
  ['requested', 'booting', 'joining', 'retrying'].includes(h.state);
const currentRate = (h: Host) => (h.state === 'retrying' ? 0 : h.rate);
const supports = (option: LaunchTarget, need: Capacity) =>
  dimensions.every(
    (k) =>
      Number.isSafeInteger(need[k]) &&
      need[k] > 0 &&
      need[k] <= option.capacity[k],
  );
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
  private readonly forecast?: DemandForecast;
  private forecastArmed = true;
  private readonly options: LaunchTarget[];
  private readonly policy: string;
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
    private readonly email?: Pick<WorkerEmail, 'started' | 'stopped'>,
  ) {
    this.options = targets(c);
    if (c.forecast) this.forecast = new DemandForecast(c.forecast);
    this.policy = digest(JSON.stringify(this.options));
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
        this.option(h).capacity,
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
      if (this.forecast)
        this.runtime.onPortableStart = (need) => this.forecast!.record(need);
      this.runtime.onPlacement = (id, need) => {
        // Sessions shorter than one reconciliation tick also reset idle time.
        this.idle.delete(id);
        this.requests.delete(JSON.stringify(need));
      };
      this.runtime.requestCapacity = (need) => {
        if (
          !this.options.some(
            (o) =>
              o.hourlyEur <= this.c.maxHourlyEur + 1e-10 && supports(o, need),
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
    this.runtime.onPortableStart = undefined;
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
          h.region !== this.option(h).region ||
          h.deployment !== this.c.deployment,
      )
    )
      throw Error(
        'Drain the existing OpenStack pool before changing project, region or deployment',
      );
    return rows;
  }
  private async change(h: Host, values: Change) {
    // Commit the notification with the state transition. A heartbeat loss or
    // drain request is not a confirmed cloud removal.
    const kind = values.state === 'ready' && values.joined && this.email?.started
      ? 'started'
      : values.state === 'removed' && h.joined && this.email?.stopped
        ? 'stopped' : undefined;
    const event: MailEvent | undefined = kind && {
      kind, at: values.joined ?? values.ended ?? Date.now(),
      due: Date.now(), attempts: 0, region: h.region,
    };
    const updated = await this.hosts.findOneAndUpdate(
      { _id: h._id, state: h.state },
      {
        $set: values,
        ...(event && { $push: { emailQueue: event } }),
        ...(values.state &&
          values.state !== 'booting' && { $unset: { ticket: '' as const } }),
      },
      { returnDocument: 'after' },
    );
    if (!updated) throw new ConflictException('Worker state changed');
    this.authorize(updated);
    return updated;
  }

  private option(h: Host): LaunchTarget {
    if (h.target) return h.target;
    // Records created by the original, single-region implementation.
    if (this.options.length !== 1 || h.region !== this.options[0].region)
      throw Error(
        'Drain legacy workers before changing their OpenStack region or adding priorities',
      );
    return this.options[0];
  }

  private async launch(
    request: string,
    automatic: boolean,
    need?: Capacity,
    predicted?: boolean,
  ) {
    const existing = await this.hosts.findOne({
      deployment: this.c.deployment,
      request,
    });
    if (existing) return existing;
    return this.attempt({ request, automatic, need, predicted });
  }

  // Count every POST in the rolling window, including failed attempts for the
  // same logical worker. The current creation time is always the most recent.
  private async starts() {
    const cutoff = Date.now() - HOUR;
    const rows = await this.hosts
      .find(
        { deployment: this.c.deployment, created: { $gt: cutoff } },
        { projection: { 'history.created': 1 } },
      )
      .limit(this.c.maxStartsPerHour)
      .toArray();
    return rows.reduce(
      (n, h) =>
        n + 1 + (h.history?.filter((a) => a.created > cutoff).length ?? 0),
      0,
    );
  }

  private async attempt(intent: Intent | Host): Promise<Host> {
    const previous = '_id' in intent ? intent : undefined;
    const { request, automatic, need, predicted } = intent;
    const rows = (await this.active()).filter(
      (row) => row._id !== previous?._id,
    );
    const stop = (message: string) => {
      if (!previous) throw new ConflictException(message);
      return this.change(previous, {
        state: previous.outcome!,
        fallbackStopped: message,
      });
    };
    if (previous && previous.policy !== this.policy)
      return stop('OpenStack priorities changed');
    if (
      predicted &&
      (!this.c.auto ||
        this.c.forecast?.mode !== 'proactive' ||
        rows.length ||
        !this.forecast?.assess(this.runtime.prewarmInventory()).recommend)
    )
      return stop('Forecast no longer applies');
    if (previous && automatic && !predicted) {
      if (!this.c.auto) return stop('Automatic scaling disabled');
      if (!need && !this.c.minWorkers) return stop('Minimum workers disabled');
      if (need && this.runtime.prewarmInventory().some((w) => fits(w, need)))
        return stop('Capacity already available');
    }
    if (rows.length >= this.c.maxWorkers)
      return stop('OpenStack pool or hourly spend limit reached');
    if ((await this.starts()) >= this.c.maxStartsPerHour)
      return stop('Hourly launch limit reached');

    const reserved = rows.reduce((sum, h) => sum + currentRate(h), 0);
    // Keep room for the rest of the configured minimum.
    const pending = Math.max(0, this.c.minWorkers - rows.length - 1);
    const cheapest = Math.min(...this.options.map((o) => o.hourlyEur));
    const remaining = this.c.maxHourlyEur - reserved - pending * cheapest;
    let missing = false;
    for (let i = previous?.priority ?? 0; i < this.options.length; i++) {
      const option = this.options[i];
      if (
        (need && !supports(option, need)) ||
        option.hourlyEur > remaining + 1e-10
      )
        continue;
      // Resolve the region before persisting a billable attempt. No POST was
      // sent if Keystone has no public compute endpoint for this region.
      try {
        await this.nova.connect(option.region);
      } catch (e) {
        if (!(e instanceof MissingRegion)) throw e;
        missing = true;
        continue;
      }
      // Capacity may have returned while the cloud connection was established.
      if (
        automatic &&
        need &&
        !predicted &&
        this.runtime.prewarmInventory().some((w) => fits(w, need))
      )
        return stop('Capacity already available');
      if (
        predicted &&
        !this.forecast?.assess(this.runtime.prewarmInventory()).recommend
      )
        return stop('Forecast no longer applies');
      return this.submit(
        { request, automatic, need, predicted },
        option,
        i + 1,
        previous,
      );
    }
    if (missing && !previous)
      throw new ServiceUnavailableException(
        'Missing regional compute endpoint',
      );
    return stop(
      previous
        ? 'No further eligible priority'
        : 'OpenStack pool or hourly spend limit reached',
    );
  }

  private async submit(
    intent: Intent,
    option: LaunchTarget,
    priority: number,
    previous?: Host,
  ): Promise<Host> {
    const secret = randomBytes(32).toString('hex');
    const h: Host = {
      ...intent,
      _id: previous?._id ?? 'os-' + randomBytes(12).toString('hex'),
      deployment: this.c.deployment,
      project: this.c.projectId,
      region: option.region,
      target: option,
      priority,
      policy: this.policy,
      rate: option.hourlyEur,
      created: Date.now(),
      nonce: randomUUID(),
      state: 'requested',
      ticket: digest(secret),
    };
    if (previous) {
      h.history = [
        ...(previous.history ?? []),
        {
          priority: previous.priority!,
          region: previous.region,
          flavorId: this.option(previous).flavorId,
          serverId: previous.serverId,
          created: previous.created,
          ended: previous.ended!,
          rate: previous.rate,
          state: previous.outcome!,
          reason: previous.reason!,
        },
      ];
      // Preserve idempotency and the public worker ID. Atomically replace all
      // bootstrap material and discard the old server ID before calling Nova.
      const result = await this.hosts.replaceOne(
        { _id: previous._id, state: 'retrying', nonce: previous.nonce },
        h,
      );
      if (!result.matchedCount)
        throw new ConflictException('Worker state changed');
    } else await this.hosts.insertOne(h);

    let serverId: string;
    try {
      serverId = await this.nova.create(h, secret, option);
    } catch (e) {
      if (
        e instanceof ProviderError &&
        [400, 401, 403, 404, 409, 413, 422, 429].includes(e.status)
      ) {
        const regional = [400, 404, 409, 422].includes(e.status);
        return this.complete(h, 'rejected', e.message, regional);
      }
      // A timeout, broken response or HTTP 5xx can hide a successful POST.
      this.blocked.set(h._id, 'Awaiting confirmation from Nova');
      return h;
    }
    return this.change(h, { serverId, state: 'booting' });
  }

  private complete(h: Host, outcome: Outcome, reason: string, retry: boolean) {
    const next =
      retry &&
      h.priority &&
      h.priority < this.options.length &&
      h.policy === this.policy;
    return this.change(h, {
      state: next ? 'retrying' : outcome,
      outcome,
      reason,
      ended: Date.now(),
    });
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
        image.id === this.option(h).imageId;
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
        capacity: this.option(h).capacity,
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
    if (h.state === 'retrying') {
      await this.attempt(h);
      return;
    }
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
        const forward = this.c.bootstrap?.forward;
        if (
          forward &&
          server?.status === 'ACTIVE' &&
          h.ticket &&
          server.image &&
          typeof server.image === 'object' &&
          'id' in server.image &&
          server.image.id === this.option(h).imageId
        ) {
          await publishForward(forward, server.id, h.ticket, server.addresses);
        }
        if (server?.status !== 'ERROR') return;
      }
      // Neither booting nor joining has ever been allowed placement.
      h = await this.change(h, {
        state: 'deleting',
        reason: overdue ? 'Boot timed out' : 'Nova build failed',
        failedBuild: !overdue,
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
        await this.complete(
          h,
          'removed',
          h.reason ?? 'Removed',
          !!h.failedBuild && !h.joined,
        );
    }
  }

  reconcile() {
    return this.exclusive(async () => {
      const rows = await this.active();
      const forecast = this.forecast?.assess(this.runtime.prewarmInventory());
      // A paid speculative launch is allowed once per pressure episode.
      // Its own empty capacity must not re-arm the trigger.
      if (!rows.length && forecast?.reason === 'capacity-available')
        this.forecastArmed = true;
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
      if (
        active.some((h) => starting(h) || (h.state === 'deleting' && !h.joined))
      )
        return;
      const workers = this.runtime.prewarmInventory();
      const need = needs.find((n) => !workers.some((w) => fits(w, n)));
      const deficit =
        active.filter(
          (h) =>
            h.state === 'ready' &&
            workers.some((w) => w.id === h._id && !w.draining),
        ).length < this.c.minWorkers;
      const predict =
        !deficit &&
        !need &&
        !active.length &&
        this.forecastArmed &&
        forecast?.mode === 'proactive' &&
        forecast.recommend &&
        !!forecast.lastRequest;
      if (!deficit && !need && !predict) return;
      this.nextStart = Date.now() + 15000;
      try {
        if (predict) this.forecastArmed = false;
        const h = await this.launch(
          randomUUID(),
          true,
          predict ? forecast.lastRequest : need,
          predict || undefined,
        );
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
    const history = h.history ?? [];
    const previousCost = history.reduce(
      (sum, a) =>
        sum +
        (a.state === 'rejected' ? 0 : ((a.ended - a.created) / HOUR) * a.rate),
      0,
    );
    const elapsed =
      h.outcome === 'rejected' || h.state === 'rejected'
        ? 0
        : Math.max(0, (h.ended ?? Date.now()) - h.created);
    return {
      id: h._id,
      region: h.region,
      flavorId: h.target?.flavorId,
      flavorName: h.target?.flavorName,
      capacity: h.target?.capacity,
      priority: h.priority,
      fallbackStopped: h.fallbackStopped,
      previousAttempts: history.map((a) => ({
        priority: a.priority,
        region: a.region,
        flavorId: a.flavorId,
        serverId: a.serverId,
        state: a.state,
        reason: a.reason,
        createdAt: new Date(a.created),
        endedAt: new Date(a.ended),
        hourlyEur: a.rate,
      })),
      serverId: h.serverId,
      state: h.state,
      automatic: h.automatic,
      ...(h.predicted && { predicted: true }),
      createdAt: new Date(history[0]?.created ?? h.created),
      attemptStartedAt: new Date(h.created),
      joinedAt: h.joined ? new Date(h.joined) : undefined,
      removedAt:
        h.ended && h.state !== 'retrying' ? new Date(h.ended) : undefined,
      profile: h.profile,
      reason: h.reason,
      blocked: this.blocked.get(h._id),
      hourlyEur: h.rate,
      estimatedEur: money(previousCost + (elapsed / HOUR) * h.rate),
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
      region: this.options[0].region,
      priorities: this.options.map((o, i) => ({
        priority: i + 1,
        region: o.region,
        flavorId: o.flavorId,
        flavorName: o.flavorName,
        capacity: o.capacity,
        hourlyEur: o.hourlyEur,
        hourlyEurPerFullSlot: money(o.hourlyEur / o.capacity.slots),
      })),
      auto: this.c.auto,
      ...(this.forecast && {
        forecast: {
          ...this.forecast.assess(this.runtime.prewarmInventory()),
          armed: this.forecastArmed,
        },
      }),
      maxWorkers: this.c.maxWorkers,
      minWorkers: this.c.minWorkers,
      maxHourlyEur: this.c.maxHourlyEur,
      maxStartsPerHour: this.c.maxStartsPerHour,
      hourlyEurPerFullSlot: money(
        this.options[0].hourlyEur / this.options[0].capacity.slots,
      ),
      hourlyEur: money(active.reduce((sum, h) => sum + currentRate(h), 0)),
      lastError: this.error,
      workers: [...active, ...recent].map((h) => ({
        ...this.view(h),
        heartbeat: workers.find((w) => w.id === h._id),
      })),
    };
  }
}
