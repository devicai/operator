import { compatibleWorker } from './openstack/profile';
import { CapacityPending, RequestCapacity } from './openstack/demand';
import { Logger } from '@nestjs/common';
import { connect } from 'node:http2';
import { createServer, Server, TLSSocket } from 'node:tls';
import { createReadStream, createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { ControllerConfig, tlsOptions } from './config';
import {
  add,
  fits,
  Capacity,
  dimensions,
  Pin,
  placement,
  rank,
  WorkerStatus,
  workerName,
} from './placement';
import { Link, receiveWindow, setReceiveWindow, Unavailable } from './wire';
import { receiveFilesystem } from './filesystem-transfer';
import { FilesystemCapture } from '../runtime/filesystem-capture';
import { RemoteBox } from './remote-box';
import {
  DirectResult,
  ManagedSandboxInfo,
  RuntimeProvider,
  RuntimeSandboxConfig,
  RuntimeStatus,
} from '../runtime/runtime-provider.interface';
import { RemoteArtifact } from '../snapshots/remote-snapshots';
import { hashFile, verifyBlob } from './volume';

import { LaunchLatency, RestoreDemand } from './restore-policy';

interface Peer {
  latency: LaunchLatency;
  link: Link;
  last: number;
  status?: WorkerStatus;
  polling?: Promise<void>;
}
export class ControllerRuntime implements RuntimeProvider {
  private readonly managed = new Map<
    string,
    {
      fingerprint: string;
      draining: boolean;
      capacity: Capacity;
      volume?: string;
    }
  >();
  requestCapacity?: RequestCapacity;
  onPortableStart?: (need: Capacity) => void;
  onPlacement?: (id: string, need: Capacity) => void;

  // Managed workers have random identities. A matching SAN alone cannot join.
  authorize(
    id: string,
    fingerprint: string,
    draining: boolean,
    capacity: Capacity,
    volume?: string,
  ) {
    if (!this.c.openstack || this.c.workers.includes(id))
      throw Error('Invalid managed worker');
    const old = this.managed.get(id);
    if (old && old.fingerprint !== fingerprint) this.revoke(id);
    this.managed.set(id, { fingerprint, draining, capacity, volume });
  }

  revoke(id: string) {
    if (this.managed.delete(id)) this.peers.get(id)?.link.session.destroy();
  }

  isElastic(name: string) {
    return !!this.c.openstack && /^opw-os-[a-f0-9]{24}\./.test(name);
  }

  async confirmEmpty(id: string, volume: string) {
    const fenced = () =>
      this.managed.get(id)?.draining &&
      ![...this.reservations.keys()].some((n) => placement(n).workerId === id);
    if (!fenced()) return false;
    const pin = { workerId: id, volume };
    const p = this.peer(pin);
    const ack = await p.link.rpc<{
      volume: string;
      empty: boolean;
      incarnation: string;
    }>('retire');
    return (
      fenced() &&
      p === this.peer(pin) &&
      ack.volume === volume &&
      ack.incarnation === p.status?.incarnation &&
      ack.empty === true
    );
  }

  private readonly demand = new RestoreDemand();
  private readonly peers = new Map<string, Peer>();
  private readonly reservations = new Map<
    string,
    { need: Capacity; deadline: number; portable?: boolean; cacheKey?: string; protect?: string[] }
  >();
  private readonly logger = new Logger('Controller');
  onPrewarmChange?: () => void;
  onEnrolled?: (id: string) => void;
  private server?: Server;
  private timer?: NodeJS.Timeout;
  constructor(
    readonly c: ControllerConfig,
    readonly previewPort: number,
  ) {}
  async onModuleInit() {
    const server = (this.server = createServer(
      { ...tlsOptions(this.c), requestCert: true, handshakeTimeout: 5000 },
      (sock) => this.enroll(sock),
    ));
    server.maxConnections =
      this.c.workers.length + (this.c.openstack?.maxWorkers ?? 0) + 8;
    await new Promise<void>((ok, fail) => {
      server.once('error', fail);
      server.listen(this.c.port, this.c.listen, () => {
        server.off('error', fail);
        ok();
      });
    });
    this.timer = setInterval(() => {
      for (const [id, p] of this.peers) void this.poll(id, p);
      for (const [name, r] of this.reservations)
        if (r.deadline < Date.now()) this.reservations.delete(name);
    }, 2000);
  }
  onModuleDestroy() {
    clearInterval(this.timer);
    for (const p of this.peers.values()) p.link.session.destroy();
    this.server?.close();
  }
  private enroll(socket: TLSSocket) {
    const cert = socket.getPeerX509Certificate();
    const candidates = [...this.c.workers];
    for (const [id, m] of this.managed)
      if (cert?.fingerprint256 === m.fingerprint) candidates.push(id);
    const ids = candidates.filter(
      (id) =>
        cert?.checkHost(id, { subject: 'never', wildcards: false }) === id,
    );
    if (
      !socket.authorized ||
      socket.alpnProtocol !== 'operator/1' ||
      ids.length !== 1 ||
      this.peers.has(ids[0])
    ) {
      socket.destroy();
      return;
    }
    const id = ids[0];
    const session = connect('https://' + id, {
      createConnection: () => socket,
      settings: { enablePush: false, initialWindowSize: receiveWindow },
    });
    setReceiveWindow(session);
    const peer: Peer = {
      link: new Link(session),
      last: Date.now(),
      latency: new LaunchLatency(),
    };
    this.peers.set(id, peer);
    session.on('error', () => session.destroy());
    session.once('close', () => {
      if (this.peers.get(id) === peer) {
        this.peers.delete(id);
        this.onPrewarmChange?.();
      }
    });
    void this.poll(id, peer);
  }
  private async refresh(id: string, p: Peer) {
    // A heartbeat started before a lifecycle change can still describe the
    // old allocation. Wait for it, then read the worker again before returning.
    if (p.polling) await p.polling;
    if (this.peers.get(id) === p) await this.poll(id, p);
  }
  private poll(id: string, p: Peer) {
    return p.polling ??= this.readStatus(id, p).finally(() => {
      p.polling = undefined;
    });
  }
  private async readStatus(id: string, p: Peer) {
    if (Date.now() - p.last > 10000) {
      p.link.session.destroy();
      return;
    }
    try {
      const status = await p.link.rpc<WorkerStatus>('status');
      const managed = this.managed.get(id);
      if (
        (!managed && !this.c.workers.includes(id)) ||
        (managed?.volume && managed.volume !== status.volume) ||
        (managed &&
          dimensions.some((k) => managed.capacity[k] !== status.capacity[k])) ||
        (managed &&
          (!Number.isSafeInteger(status.freeDiskMib) ||
            status.freeDiskMib < 0)) ||
        status.id !== id ||
        status.pool !== this.c.pool ||
        status.platform !== this.c.platform ||
        !/^[a-f0-9]{32}$/.test(status.volume) ||
        !status.incarnation ||
        (status.cacheSlots !== undefined &&
          (!status.cacheKeys ||
            !Number.isSafeInteger(status.cacheSlots) ||
            status.cacheSlots < 1 ||
            status.cacheSlots > 256)) ||
        (status.cacheKeys !== undefined &&
          (!Array.isArray(status.cacheKeys) ||
            status.cacheKeys.length > 256 ||
            !status.cacheKeys.every(
              (k) => typeof k === 'string' && /^[a-f0-9]{64}$/.test(k),
            ))) ||
        (p.status &&
          (p.status.volume !== status.volume ||
            p.status.incarnation !== status.incarnation)) ||
        !dimensions.every(
          (k) =>
            Number.isSafeInteger(status.capacity[k]) &&
            status.capacity[k] > 0 &&
            Number.isSafeInteger(status.used[k]) &&
            status.used[k] >= 0,
        )
      )
        throw Error('Invalid worker heartbeat');
      const first = !p.status;
      if (first) this.logger.log('Enrolled ' + id);
      p.last = Date.now();
      p.status = status;
      if (first) {
        this.onEnrolled?.(id);
        this.onPrewarmChange?.();
      }
    } catch {
      p.link.session.destroy();
    }
  }
  private peer(pin: Pin) {
    const peer = this.peers.get(pin.workerId);
    if (
      !peer?.status ||
      peer.status.volume !== pin.volume ||
      Date.now() - peer.last > 10000
    )
      throw new Unavailable('Worker or volume offline');
    return peer;
  }
  private links() {
    const result: WorkerStatus[] = [];
    for (const [id, p] of this.peers) {
      if (!p.status || Date.now() - p.last > 10000) continue;
      const managed = this.managed.get(id);
      if (!managed && !this.c.workers.includes(id)) continue;
      const used = { ...p.status.used };
      let freeDiskMib = p.status.freeDiskMib;
      for (const [name, r] of this.reservations)
        if (placement(name).workerId === id && r.deadline > Date.now()) {
          add(used, r.need);
          freeDiskMib = Math.max(0, freeDiskMib - r.need.diskMib);
        }
      result.push({
        ...p.status,
        freeDiskMib,
        launchMs: this.c.preferLowLatency ? p.latency.estimate() : undefined,
        used,
        draining:
          !!managed?.draining ||
          (!!managed && !compatibleWorker(p.status)) ||
          p.status.draining ||
          p.status.captureVersion !== 2,
      });
    }
    return result;
  }
  workers() {
    return this.links().map(
      ({ id, capacity, used, freeDiskMib, draining, captureVersion, launchMs }) => ({
        ...(launchMs !== undefined && { launchMs }),
        captureVersion: captureVersion ?? 1,
        id,
        capacity,
        used,
        freeDiskMib,
        draining,
      }),
    );
  }
  prewarmInventory() {
    return this.links();
  }
  reservePrewarm(
    id: string,
    target: WorkerStatus,
    key: string,
    protect: string[],
  ) {
    const need = {
      slots: 1,
      cpus: 1,
      memoryMib: 256,
      diskMib: this.c.diskMibPerSandbox,
    };
    const worker = this.links().find(
      (w) =>
        w.id === target.id &&
        w.volume === target.volume &&
        w.incarnation === target.incarnation,
    );
    if (
      !worker?.cacheSlots ||
      worker.cacheKeys?.includes(key) ||
      !fits(worker, need)
    )
      return;
    const name = workerName({ workerId: worker.id, volume: worker.volume }, id);
    this.reservations.set(name, {
      need,
      deadline: Date.now() + 30000,
      cacheKey: key,
      protect,
    });
    return name;
  }
  private pick(need: Capacity, pin?: Pin, key?: string): Pin {
    const workers = [...this.c.workers, ...this.managed.keys()];
    const w = rank({ ...this.c, workers }, this.links(), need, pin, key);
    if (!w && !pin && this.requestCapacity?.(need)) throw new CapacityPending();
    if (!w)
      throw new Unavailable(
        pin
          ? 'Pinned worker or volume unavailable'
          : 'No eligible worker capacity',
      );
    return { workerId: w.id, volume: w.volume };
  }
  plan(id: string, cpus: number, memoryMib: number, pin?: Pin, key?: string) {
    const need = {
      slots: 1,
      diskMib: this.c.diskMibPerSandbox,
      cpus,
      memoryMib,
    };
    const w = this.pick(need, pin, key);
    this.onPlacement?.(w.workerId, need);
    const status = this.peer(w).status;
    const cacheKey = !pin && status?.cacheKeys ? key : undefined;
    const name = workerName(w, id);
    this.reservations.set(name, {
      need,
      deadline: Date.now() + 30000,
      portable: !pin,
      cacheKey,
    });
    return { ...w, name, cacheKey };
  }
  cancel(name: string) {
    this.reservations.delete(name);
  }
  private link(name: string) {
    return this.peer(placement(name)).link;
  }
  async create(cfg: RuntimeSandboxConfig) {
    const r = this.reservations.get(cfg.name);
    if (!r || r.deadline < Date.now())
      throw new Unavailable('Placement expired');
    const pin = placement(cfg.name);
    let cancelled = false;
    try {
      const peer = this.peer(pin);
      r.deadline = Date.now() + 300000;
      const restore = cfg.restore;
      const modern = peer.status?.restoreVersion === 1;
      const directObject = modern && peer.status?.directS3Version === 1
        ? restore?.directObject : undefined;
      const readDirect = directObject && peer.status?.parallelS3Version === 1
        ? restore?.readDirect : undefined;
      const reservation = readDirect && randomUUID();
      let pending: Promise<DirectResult> | undefined;
      const onDirectMiss = () => {
        if (pending || !readDirect || cancelled) return;
        // An informational 103 follows admission and a confirmed cache miss.
        // This RPC holds the verified file open until direct-apply supplies
        // the extraction target for this exact allocation.
        pending = readDirect((url) => {
          if (cancelled || this.peer(pin) !== peer) throw new Unavailable();
          return peer.link.rpc<DirectResult>('direct-prefetch', { name: cfg.name, reservation, url });
        });
        void pending.catch(() => undefined);
      };
      const lookup = !!(restore && r.cacheKey && !r.protect &&
        this.demand.lookupOnly(this.c.restorePolicy, r.cacheKey));
      // Older workers lack lookup-only. On a cold inventory bypass staging
      // without changing their strict request schema.
      const key = !modern && lookup && (this.c.restorePolicy === 'direct' || !peer.status?.cacheKeys?.includes(r.cacheKey!))
        ? undefined : r.cacheKey;
      if (!directObject && !key && r.cacheKey) restore?.onCacheMiss?.();
      const started = performance.now();
      const response = await peer.link.rpc<{
        mode?: 'hit' | 'stage';
        timings?: Record<string, number>;
        rootArchive?: boolean;
      } | null>(
        'create',
        {
          ...(key && { cacheKey: key }),
          ...(directObject && { directObject }),
          ...(reservation && { directReservation: reservation }),
          ...(restore && modern && { restore: lookup ? 'lookup' : 'build' }),
          ...(r.protect && { prewarm: r.protect }),
          name: cfg.name,
          image: cfg.image,
          cpus: cfg.cpus,
          memoryMib: cfg.memoryMib,
          diskMib: r.need.diskMib,
          workdir: cfg.workdir,
          env: cfg.env,
          networkPolicy: cfg.networkPolicy,
          exposedHttpPort: cfg.exposedHttpPort ?? this.previewPort,
          browserEnabled: cfg.browserEnabled,
        },
        reservation ? onDirectMiss : !directObject && modern && key ? restore?.onCacheMiss : undefined,
      );
      const elapsed = performance.now() - started;
      if (this.peer(pin) !== peer) throw new Unavailable();
      await this.refresh(pin.workerId, peer);
      if (response?.mode && !key) throw new Unavailable();
      if (restore) {
        if (modern) {
          for (const phase of ['admissionMs','networkMs','containerMs','startMs','setupMs']) {
            const value = response?.timings?.[phase];
            if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
              restore.timings[phase] = value;
          }
        }
        restore.timings.workerMs = Math.round(elapsed);
        restore.onReady = () => {
          if (r.portable) this.onPortableStart?.(r.need);
          if (r.cacheKey && this.c.restorePolicy === 'adaptive') this.demand.record(r.cacheKey);
          if (this.c.preferLowLatency && response?.mode !== 'stage') peer.latency.record(elapsed);
        };
      }
      if (!restore && r.portable) this.onPortableStart?.(r.need);
      const box = new RemoteBox(peer.link, cfg.name, response?.mode, () =>
        this.refresh(pin.workerId, peer),
      );
      if (directObject && response?.mode !== 'hit') {
        // A final miss is also authoritative if no informational header arrived.
        if (reservation && !pending) onDirectMiss();
        if (pending) {
          const result = pending;
          box.applyDirect = async (target) => {
            if (this.peer(pin) !== peer) throw new Unavailable();
            const [download] = await Promise.all([
              result,
              peer.link.rpc('direct-apply', { name: cfg.name, reservation, target }),
            ]);
            return download;
          };
        }
        box.directRestore = (url, target) => {
          if (this.peer(pin) !== peer) throw new Unavailable();
          return peer.link.rpc('direct-restore', { name: cfg.name, url, target });
        };
      }
      box.rootArchive = modern && response?.rootArchive === true;
      return box;
    } catch (error) {
      cancelled = true;
      throw error;
    } finally {
      this.cancel(cfg.name);
    }
  }
  readonly captureFilesystem: FilesystemCapture = async (source, options, dest, attempt) => {
    if (!('container' in source)) throw Error('Only the worker may select its image');
    const peer = this.peer(placement(source.container));
    if (peer.status?.filesystemCaptureVersion !== 1) return null;
    return receiveFilesystem(peer.link, source.container, options, dest, attempt);
  };

  async get(name: string) {
    const pin = placement(name);
    const peer = this.peer(pin);
    const { link } = peer;
    const refresh = () => this.refresh(pin.workerId, peer);
    const status = await link.rpc<RuntimeStatus | null>('get', { name });
    if (!status) return null;
    return {
      status,
      connect: async () => new RemoteBox(link, name, undefined, refresh),
      start: async () => {
        await link.rpc('start', { name });
        await refresh();
        return new RemoteBox(link, name, undefined, refresh);
      },
    };
  }
  async remove(name: string) {
    const pin = placement(name),
      p = this.peer(pin);
    await p.link.rpc('remove', { name });
    await this.refresh(pin.workerId, p);
  }
  async listManaged(options?: { withSize?: boolean }) {
    const results = await Promise.all(
      this.links().map((w) =>
        this.peer({ workerId: w.id, volume: w.volume })
          .link.rpc<ManagedSandboxInfo[]>('list', options)
          .then((rows) =>
            rows.filter((row) => {
              const pin = placement(row.name);
              return pin.workerId === w.id && pin.volume === w.volume;
            }),
          )
          .catch(() => []),
      ),
    );
    return results.flat();
  }
  async getAddress(name: string, port: number) {
    // A symbolic allocation, never an address from the worker or from Redis.
    await this.link(name).rpc('address', { name, port });
    return { host: name, port };
  }
  async tunnel(name: string, port: number, id: string) {
    if (!name.endsWith('.' + id)) throw new Unavailable();
    return this.link(name).tunnel({ name, port });
  }
  private pickStatic(need: Capacity): Pin {
    const w = rank(this.c, this.links(), need);
    if (!w) throw new Unavailable('No static worker available');
    return { workerId: w.id, volume: w.volume };
  }

  async storePinned(
    file: string,
    name?: string,
    pin?: Pin,
    prepare?: (artifact: RemoteArtifact) => Promise<void>,
  ) {
    const target =
      pin ??
      (name
        ? placement(name)
        : this.pickStatic({
            slots: 1,
            cpus: 1,
            memoryMib: 256,
            diskMib: this.c.diskMibPerSandbox,
          }));
    if (!this.c.workers.includes(target.workerId))
      throw new Unavailable('Local snapshots require a static worker');
    if (name && workerName(target, name.split('.')[2]) !== name)
      throw new Unavailable('Wrong local snapshot owner');
    const data = { ...(await hashFile(file)), key: randomUUID(), pin: target };
    await prepare?.(data);
    await this.peer(target).link.upload('put', data, createReadStream(file));
    return data;
  }
  async readPinned(meta: RemoteArtifact, dir: string) {
    const file = join(dir, '.saving-pinned-' + randomUUID());
    const release = () => rm(file, { force: true });
    try {
      const source = await this.peer(meta.pin!).link.receive('fetch', meta);
      await pipeline(
        source,
        verifyBlob(meta),
        createWriteStream(file, { flags: 'wx', mode: 0o600 }),
      );
      return { path: file, release };
    } catch {
      await release();
      throw new Unavailable('Pinned artifact unavailable or corrupt');
    }
  }
  async deletePinned(meta: RemoteArtifact) {
    await this.peer(meta.pin!).link.rpc('delete', meta);
  }
}
