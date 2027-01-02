import { captureOptions } from '../runtime/filesystem-capture';
import { Logger } from '@nestjs/common';
import { connect as tlsConnect } from 'node:tls';
import {
  performServerHandshake,
  ServerHttp2Stream,
  IncomingHttpHeaders,
} from 'node:http2';
import { connect } from 'node:net';
import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { statfs, rm, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import Docker from 'dockerode';
import { ModuleConfig } from '../config/config.types';
import { DockerRuntimeProvider } from '../runtime/docker.runtime-provider';
import { isImageAllowed } from '../runtime/admission.util';
import { ShellCommandTimeoutError } from '../runtime/runtime-provider.interface';
import { WorkerConfig, tlsOptions } from './config';
import { WorkerStatus, add, empty, fits, placement } from './placement';
import { collect, receiveWindow, reply, setReceiveWindow } from './wire';
import { Volume, measureBlob, withCaptureFile } from './volume';
import { DirectDownloads, directObject } from './direct-download';
import { RestoreCache } from './restore-cache';
import type { RestoreStartup } from '../runtime/runtime-provider.interface';

const createSchema = z
  .object({
    name: z.string(),
    image: z.string().min(1),
    workdir: z.string(),
    cpus: z.number().int().min(1).max(8),
    memoryMib: z.number().int().min(256).max(8192),
    env: z.record(z.string()),
    diskMib: z.number().int().positive(),
    networkPolicy: z.enum(['allow-all', 'deny-all']).optional(),
    exposedHttpPort: z.number().int().min(1).max(65535).optional(),
    browserEnabled: z.boolean().optional(),
    restore: z.enum(['build', 'lookup']).optional(),
    directObject: directObject.optional(),
    directReservation: z.string().uuid().optional(),
    // A list (including an empty one) marks a cache-only allocation.
    prewarm: z
      .array(z.string().regex(/^[a-f0-9]{64}$/))
      .max(256)
      .optional(),
    cacheKey: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();
type CreateRequest = z.infer<typeof createSchema> & {
  startup?: RestoreStartup;
  rootArchive?: boolean;
};
const log = new Logger('Worker');
const label = 'devic-sandbox.worker';
const quantity = (n: number) => Math.floor(n / 1048576);
class Worker {
  readonly volume: Volume;
  readonly runtime: DockerRuntimeProvider;
  readonly docker: Docker;
  readonly cache?: RestoreCache;
  private readonly downloads?: DirectDownloads;
  private readonly staging = new Map<
    string,
    {
      cfg: CreateRequest;
      base: string;
      container: string;
      detach?: () => void;
    }
  >();
  // Serialize mutations which consume capacity. Heartbeats and file I/O remain concurrent.
  private pending: Promise<void> = Promise.resolve();
  private serialize<T>(task: () => Promise<T>) {
    const queued = this.pending.then(task);
    this.pending = queued.then(
      () => {},
      () => {},
    );
    return queued;
  }
  private retired = false;
  private nextCacheRefresh = 0;
  private lastContact = 0;
  private readonly incarnation = randomUUID();
  constructor(
    readonly config: ModuleConfig,
    readonly c: WorkerConfig,
  ) {
    this.volume = new Volume(c.volume, c.id);
    if (c.directS3 && process.platform === 'linux')
      this.downloads = new DirectDownloads(c.volume, c.directS3);
    // Networking only. The worker never starts an HTTP listener or an ingress proxy.
    this.runtime = new DockerRuntimeProvider({
      ...config,
      ingress: { enabled: true } as ModuleConfig['ingress'],
    });
    this.docker = new Docker({ socketPath: config.runtime.docker!.socketPath });
    if (c.restoreCache)
      this.cache = new RestoreCache(
        this.docker,
        this.runtime,
        this.owner,
        c.restoreCache,
      );
  }
  private get owner() {
    return this.c.id + '.' + this.volume.pin.volume;
  }
  private async inventory(size = false) {
    return this.docker.listContainers({
      all: true,
      size,
      filters: JSON.stringify({ label: [label + '=' + this.owner] }),
    });
  }
  async status(): Promise<WorkerStatus> {
    if (this.cache && Date.now() >= this.nextCacheRefresh) {
      this.nextCacheRefresh = Date.now() + 30000;
      void this.serialize(() => this.cache!.refresh()).catch(() =>
        log.warn('Unable to check local restore images'),
      );
    }
    this.downloads?.prune();
    const used = empty();
    const fs = await statfs(this.c.volume);
    for (const box of await this.inventory()) {
      const l = box.Labels;
      if (['exited', 'dead'].includes(box.State)) continue;
      add(used, {
        slots: 1,
        cpus: Number(l['operator.cpus']),
        memoryMib: Number(l['operator.memory']),
        diskMib: Number(l['operator.disk']),
      });
    }
    return {
      captureVersion: 2,
      ...(this.runtime.captureFilesystem && { filesystemCaptureVersion: 1 }),
      restoreVersion: 1,
      ...(this.downloads && { directS3Version: 1, parallelS3Version: 1 }),
      dockerRuntime: this.config.runtime.docker?.runtime ?? 'sysbox-runc',
      id: this.c.id,
      volume: this.volume.pin.volume,
      platform: process.platform + '/' + process.arch,
      pool: this.c.pool,
      capacity: this.c.capacity,
      used,
      freeDiskMib: Math.max(0, quantity(fs.bavail * fs.bsize - (this.downloads?.reservedBytes ?? 0))),
      draining: this.c.draining || this.retired,
      incarnation: this.incarnation,
      ...(this.cache && {
        cacheKeys: this.cache.keys(),
        cacheSlots: this.c.restoreCache!.maxEntries,
      }),
    };
  }
  private checkName(name: string) {
    const pin = placement(name);
    if (pin.workerId !== this.c.id || pin.volume !== this.volume.pin.volume)
      throw Error('Wrong placement');
  }
  private async inspect(name: string) {
    this.checkName(name);
    const meta = await this.docker
      .getContainer(name)
      .inspect()
      .catch((e) => {
        if (e.statusCode === 404) return null;
        throw e;
      });
    if (
      meta &&
      (meta.Config.Labels[label] !== this.owner || meta.Name !== '/' + name)
    )
      throw Error('Wrong owner');
    return meta;
  }
  private async launch(cfg: CreateRequest, id?: string) {
    const box = await this.runtime.create(
      {
        ...cfg,
        restore: cfg.startup,
        allocation: { owner: this.owner, diskMib: cfg.diskMib },
        ...(id && { baselineImage: cfg.image }),
      },
      id,
    );
    cfg.rootArchive = box.rootArchive;
    return box;
  }

  private async cachedCreate(cfg: CreateRequest, id: string) {
    try {
      await this.launch(cfg, id);
      return true;
    } catch {
      // Never publish a failed restore or route other requests to this image.
      await this.runtime.remove(cfg.name);
      await this.cache?.invalidate(id);
      return false;
    }
  }

  private async prepare(cfg: CreateRequest) {
    if (this.cache && cfg.cacheKey && !cfg.browserEnabled) {
      const key = cfg.cacheKey;
      const base = await this.docker
        .getImage(cfg.image)
        .inspect()
        .catch(() => undefined);
      if (
        base &&
        !Object.keys(base.Config?.Volumes ?? {}).length &&
        !base.Config?.Labels?.['operator.restore.owner']
      ) {
        const ready = await this.cache
          .init()
          .then(() => true)
          .catch(() => false);
        if (ready) {
          const id = await this.cache.lookup(key, base.Id);
          if (id && cfg.prewarm) return 'hit';
          if (id && (await this.cachedCreate(cfg, id))) return 'hit';
          // Only one build per generation. Other cold readers still use the
          // ordinary verified archive without waiting for a slow commit.
          if (cfg.restore !== 'lookup' &&
              ![...this.staging.values()].some((s) => s.cfg.cacheKey === key)) {
            cfg.startup?.onCacheMiss?.();
            const temp = await this.launch({ ...cfg, env: {}, networkPolicy: 'deny-all' });
            cfg.rootArchive = temp.rootArchive;
            const info = await this.inspect(cfg.name);
            if (!info || info.Image !== base.Id)
              throw Error('Base changed while staging');
            this.staging.set(cfg.name, {
              cfg,
              base: base.Id,
              container: info.Id,
            });
            return 'stage';
          }
        }
      }
    }
    if (cfg.prewarm) throw Error('Cannot prewarm this image');
    if (cfg.cacheKey || cfg.directReservation) cfg.startup?.onCacheMiss?.();
    await this.launch(cfg);
    return undefined;
  }

  private async bindDownload(cfg: CreateRequest, stream: ServerHttp2Stream) {
    if (!cfg.directObject) return;
    const container = await this.inspect(cfg.name);
    if (!cfg.restore || !container || !this.downloads || !stream.session)
      throw Error('Direct restore unavailable');
    if (cfg.directReservation) {
      this.downloads.attach(cfg.name, container.Id, stream.session, cfg.directReservation);
      // A failed image commit creates a different container. Its fallback
      // uses a fresh ticket and cannot consume the staged download twice.
      delete cfg.directReservation;
    } else {
      this.downloads.bind(cfg.name, container.Id, stream.session, cfg.directObject);
    }
  }

  private async finish(name: string, stream: ServerHttp2Stream) {
    const pending = this.staging.get(name);
    if (
      !pending ||
      !this.cache ||
      (await this.inspect(name))?.Id !== pending.container
    )
      throw Error('Unknown restore stage');
    const { cfg, base } = pending;
    const start = performance.now();
    const id = await this.cache
      .seal(
        name,
        cfg.cacheKey!,
        base,
        new Set(cfg.prewarm),
        cfg.prewarm ? (task) => this.serialize(task) : undefined,
      )
      .catch(() => {
        log.warn('Worker restore image unavailable');
        return undefined;
      });
    pending.detach?.();
    this.staging.delete(name);
    const commitMs = Math.round(performance.now() - start);
    await this.runtime.remove(name);
    if (
      stream.destroyed ||
      Date.now() - this.lastContact >= 15000 ||
      (await this.inspect(name))
    )
      throw Error('Restore interrupted');
    if (cfg.prewarm) {
      reply(stream, { built: !!id, commitMs, createMs: 0 });
      return;
    }
    const before = performance.now();
    const built = !!id && (await this.cachedCreate(cfg, id));
    if (!built) {
      await this.launch(cfg);
      await this.bindDownload(cfg, stream);
    }
    reply(stream, {
      built,
      commitMs,
      createMs: Math.round(performance.now() - before),
    });
  }

  private async allocate(payload: unknown, stream: ServerHttp2Stream) {
    const cfg: CreateRequest = createSchema.parse(payload);
    if (cfg.restore) {
      cfg.startup = {
        timings: {},
        onCacheMiss: () => {
          if (cfg.directReservation) {
            if (!cfg.directObject || !this.downloads || !stream.session)
              throw Error('Direct restore unavailable');
            this.downloads.reserve(cfg.name, stream.session, cfg.directObject, cfg.directReservation);
          }
          stream.additionalHeaders({ ':status': 103, 'operator-cache': 'miss' });
        },
      };
    }
    this.checkName(cfg.name);
    if (
      !isImageAllowed(
        cfg.image,
        this.config.runtime.docker?.images?.allowlist,
      ) ||
      (cfg.browserEnabled && cfg.image !== this.config.browser?.image)
    )
      throw Error('Image denied');
    if (await this.inspect(cfg.name)) throw Error('Duplicate allocation');
    if (!fits(await this.status(), { ...cfg, slots: 1 })) {
      stream.respond({ ':status': 429 });
      stream.end();
      return;
    }
    if (stream.destroyed) throw Error('Closed');
    try {
      const mode = await this.prepare(cfg);
      if (mode !== 'hit') await this.bindDownload(cfg, stream);
      if (cfg.startup) delete cfg.startup.onCacheMiss;
      if (mode === 'stage' && cfg.prewarm) {
        const session = stream.session;
        const stage = this.staging.get(cfg.name);
        if (!session || !stage) throw Error('Disconnected');
        const cleanup = () =>
          void this.serialize(async () => {
            if (this.staging.get(cfg.name) !== stage) return;
            this.staging.delete(cfg.name);
            if ((await this.inspect(cfg.name))?.Id === stage.container)
              await this.runtime.remove(cfg.name);
          }).catch(() => log.warn('Abandoned restore cleanup pending'));
        session.once('close', cleanup);
        stage.detach = () => session.off('close', cleanup);
      }
      if (stream.destroyed) throw Error('Closed');
      reply(stream, cfg.startup
        ? { mode, timings: cfg.startup.timings, rootArchive: cfg.rootArchive }
        : mode ? { mode } : null);
    } catch (e) {
      this.downloads?.cancel(cfg.name);
      this.staging.get(cfg.name)?.detach?.();
      this.staging.delete(cfg.name);
      await this.runtime.remove(cfg.name);
      throw e;
    }
  }
  async fence() {
    if (Date.now() - this.lastContact < 15000) return;
    for (const box of await this.inventory()) {
      if (Date.now() - this.lastContact < 15000) return;
      if (box.State === 'running')
        await this.docker
          .getContainer(box.Id)
          .pause()
          .catch(() => this.docker.getContainer(box.Id).stop({ t: 1 }));
    }
  }
  async handle(stream: ServerHttp2Stream, h: IncomingHttpHeaders) {
    const op = String(h[':path']).slice(1);
    const meta = h['operator-meta'];
    const args = JSON.parse(
      meta
        ? Buffer.from(String(meta), 'base64url').toString()
        : await collect(stream),
    );
    if (op === 'status') {
      const status = await this.status();
      this.lastContact = Date.now();
      return reply(stream, status);
    }
    if (Date.now() - this.lastContact >= 15000)
      throw Error('Expired worker session');
    if (op === 'retire') {
      // Serialize against create, start and restore. Exited containers may
      // still contain the only recoverable copy of a session.
      return this.serialize(async () => {
        const empty = !this.staging.size && !(await this.inventory()).length;
        if (empty) this.retired = true;
        reply(stream, {
          empty,
          volume: this.volume.pin.volume,
          incarnation: this.incarnation,
        });
      });
    }
    if (op === 'list') {
      return reply(
        stream,
        (await this.inventory(!!args.withSize)).map((b) => ({
          name: b.Labels['devic-sandbox.name'],
          status: b.State,
          createdAtMs: b.Created * 1000,
          sizeRwBytes: (b as Docker.ContainerInfo & { SizeRw?: number }).SizeRw,
        })),
      );
    }
    if (op === 'put') {
      const fs = await statfs(this.c.volume);
      if (args.size > fs.bavail * fs.bsize)
        throw Error('Insufficient volume space');
      await this.volume.put(args, stream);
      return reply(stream);
    }
    if (op === 'fetch') {
      const file = await this.volume.get(args);
      stream.respond({ ':status': 200 });
      await pipeline(file, stream);
      return;
    }
    if (op === 'delete') {
      await rm(this.volume.file(args), { force: true });
      return reply(stream);
    }
    if (op === 'create')
      return this.serialize(async () => {
        if (stream.destroyed || Date.now() - this.lastContact >= 15000)
          throw Error('Request expired');
        return this.allocate(args, stream);
      });
    const name = args.name;
    if (op === 'direct-prefetch') {
      // Deliberately outside the create queue. There need not be a container yet.
      if (!this.downloads) throw Error('Direct restore unavailable');
      const result = await this.downloads.prefetch(args, stream);
      return reply(stream, result);
    }
    if (op === 'finish-restore') {
      // The stage still accounts for its capacity. A cache-only commit never
      // relaunches a sandbox, so only publishing its image needs the queue.
      if (this.staging.get(name)?.cfg.prewarm) return this.finish(name, stream);
      return this.serialize(() => this.finish(name, stream));
    }
    if (op === 'remove') {
      return this.serialize(async () => {
        this.downloads?.cancel(name);
        this.staging.get(name)?.detach?.();
        this.staging.delete(name);
        if (await this.inspect(name)) {
          await this.runtime.remove(name);
          if (await this.inspect(name)) throw Error('Removal pending');
        }
        reply(stream);
      });
    }
    const info = await this.inspect(name);
    if (!info) {
      if (op === 'get') return reply(stream, null);
      throw Error('Unknown sandbox');
    }
    if (info.State.Paused) await this.docker.getContainer(info.Id).unpause();
    const handle = await this.runtime.get(name);
    if (op === 'get') return reply(stream, handle?.status ?? null);
    if (!handle) throw Error('Unavailable');
    if (op === 'start') {
      if (handle.status !== 'running') {
        const l = info.Config.Labels;
        await this.serialize(async () => {
          if (stream.destroyed || Date.now() - this.lastContact >= 15000)
            throw Error('Request expired');
          if (
            !fits(await this.status(), {
              cpus: Number(l['operator.cpus']),
              memoryMib: Number(l['operator.memory']),
              diskMib: Number(l['operator.disk']),
              slots: 1,
            })
          )
            throw Error('Capacity');
          await handle.start();
        });
      }
      return reply(stream);
    }
    if (op === 'address' || op === 'tunnel') {
      const port = Number(info.Config.Labels['operator.port']);
      if (!port || args.port !== port || handle.status !== 'running')
        throw Error('Invalid preview port');
      await this.runtime.attachLocal(name);
      const address = await this.runtime.getAddress(name, port);
      if (!address) throw Error('Not reachable');
      if (op === 'address') return reply(stream, true);
      const socket = connect(address.port, address.host);
      socket.setTimeout(5000, () => socket.destroy());
      stream.once('close', () => socket.destroy());
      socket.on('error', () => stream.destroy());
      await once(socket, 'connect');
      socket.setTimeout(0);
      stream.respond({ ':status': 200 });
      stream.pipe(socket).pipe(stream);
      return;
    }
    if (handle.status !== 'running') throw Error('Not running');
    const box = await handle.connect();
    switch (op) {
      case 'direct-apply': {
        if (!this.downloads) throw Error('Direct restore unavailable');
        this.downloads.apply(args, info.Id, stream, box, async () =>
          Date.now() - this.lastContact < 15000 && (await this.inspect(name))?.Id === info.Id);
        return reply(stream);
      }
      case 'direct-restore': {
        if (!this.downloads) throw Error('Direct restore unavailable');
        const result = await this.downloads.restore(args, info.Id, stream, box, async () =>
          Date.now() - this.lastContact < 15000 && (await this.inspect(name))?.Id === info.Id);
        return reply(stream, result);
      }
      case 'detach':
        await box.detach();
        await this.runtime.detachLocal(name);
        return reply(stream);
      case 'restore-downloads':
        if (!box.restoreDownloads) throw Error('Browser download restore unavailable');
        await box.restoreDownloads(args.names);
        return reply(stream);
      case 'diff':
        return reply(stream, await box.diff());
      case 'exec':
        return reply(stream, await box.exec(args.command));
      case 'shell-stream':
      case 'exec-stream': {
        const run =
          op === 'shell-stream'
            ? await (
                await box.openShell(args.cwd)
              ).runStream(args.command, args.options)
            : await box.execStream(args.command);
        if ('done' in run) run.done.catch(() => {});
        stream.respond({ ':status': 200 });
        try {
          for await (const event of run.events) {
            if (stream.destroyed) break;
            if (
              !stream.write(
                JSON.stringify({
                  type: event.type,
                  data: event.data.toString('base64'),
                }) + '\n',
              )
            )
              await once(stream, 'drain');
          }
          if (!stream.destroyed)
            stream.end(
              JSON.stringify({
                done: 'done' in run ? await run.done : { code: 0, cwd: '' },
              }) + '\n',
            );
        } finally {
          if ('stop' in run) await run.stop();
        }
        return;
      }
      case 'shell': {
        const shell = await box.openShell(args.cwd);
        try {
          return reply(stream, await shell.run(args.command, args.options));
        } catch (e) {
          if (e instanceof ShellCommandTimeoutError)
            return reply(stream, { timedOut: e.timeoutMs });
          throw e;
        }
      }
      case 'browser':
        return reply(stream, await box.browser!(args.request));
      case 'browser-stream': {
        const abort = new AbortController();
        stream.once('close', () => abort.abort());
        const source = await box.browserStream!(args.request, abort.signal);
        stream.respond({ ':status': 200 });
        await pipeline(source, stream);
        return;
      }
      case 'capture-filesystem': {
        if (!this.runtime.captureFilesystem) throw Error('Unsupported filesystem capture');
        const options = captureOptions.parse(args.options);
        const attempt: import('./volume').CaptureAttempt = { id: z.string().uuid().parse(args.saveId) };
        const file = join(tmpdir(), 'operator-export-' + randomUUID());
        return withCaptureFile(file, async (sink, source) => {
          const report = await this.runtime.captureFilesystem!({ container: name }, options, sink, attempt);
          if (!report || !attempt.stored?.size) throw Error('Incomplete filesystem capture');
          const metadata = Buffer.from(JSON.stringify(report));
          stream.respond({
            ':status': 200, 'operator-save-id': attempt.id,
            'operator-report-size': String(metadata.length),
            'operator-capture-size': String(attempt.stored.size),
            'operator-capture-sha256': attempt.stored.sha256,
          });
          stream.write(metadata);
          await pipeline(source(), stream);
        });
      }
      case 'capture': {
        const file = join(tmpdir(), 'operator-capture-' + randomUUID());
        return withCaptureFile(file, async (sink, source) => {
          const meter = measureBlob();
          await box.captureArchive!(args.command, sink, meter.stream);
          const { size, sha256 } = meter.result();
          if (!size) throw Error('Empty capture');
          // Old controllers ignore the additional response headers.
          stream.respond({
            ':status': 200,
            'operator-capture-version': '2',
            'operator-save-id':
              z.string().uuid().optional().parse(args.saveId) ?? randomUUID(),
            'operator-capture-size': String(size),
            'operator-capture-sha256': sha256,
          });
          await pipeline(source(), stream);
        });
      }
      case 'download':
      case 'upload':
      case 'extract': {
        const dir = await mkdtemp(join(tmpdir(), 'operator-'));
        const file = join(dir, 'content');
        try {
          if (op === 'download') {
            await box.copyToHost(args.path, file);
            stream.respond({ ':status': 200 });
            await pipeline(createReadStream(file), stream);
          } else {
            await pipeline(
              stream,
              createWriteStream(file, { flags: 'wx', mode: 0o600 }),
            );
            const start = performance.now();
            if (op === 'extract') await box.extractArchive!(args.command, file);
            else await box.copyFromHost(file, args.path);
            reply(
              stream,
              op === 'extract'
                ? { extractionMs: Math.round(performance.now() - start) }
                : null,
            );
          }
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
        return;
      }
      default:
        throw Error('Unknown operation');
    }
  }
}
export function startWorker(config: ModuleConfig, c: WorkerConfig) {
  const worker = new Worker(config, c),
    options = tlsOptions(c);
  let fencing = false;
  setInterval(async () => {
    if (fencing) return;
    fencing = true;
    try {
      await worker.fence();
    } catch {
      log.error('Could not fence disconnected workloads');
    } finally {
      fencing = false;
    }
  }, 2000);
  function dial() {
    const socket = tlsConnect({
      ...options,
      host: c.host,
      port: c.port,
      servername: c.host,
    });
    socket.setTimeout(18000, () => socket.destroy());
    socket.on('error', () => log.warn('Control connection failed'));
    socket.once('close', () => setTimeout(dial, 1800 + Math.random() * 800));
    socket.once('secureConnect', () => {
      if (socket.alpnProtocol !== 'operator/1') return socket.destroy();
      socket.setTimeout(0);
      const session = performServerHandshake(socket, {
        settings: {
          maxConcurrentStreams: 128,
          initialWindowSize: receiveWindow,
        },
      });
      setReceiveWindow(session);
      session.setTimeout(18000, () => session.destroy());
      session.on('error', () => session.destroy());
      session.on('stream', (stream, headers) => {
        stream.on('error', () => {});
        void worker.handle(stream, headers).catch((err) => {
          log.warn(
            'Worker operation rejected: ' +
              String(headers[':path']) +
              ' ' +
              err.name,
          );
          if (!stream.headersSent && !stream.destroyed) {
            stream.respond({ ':status': 503 });
            stream.end();
          } else stream.destroy();
        });
      });
    });
  }
  if (worker.cache)
    void worker.cache
      .init()
      .catch(() => log.warn('Unable to inventory restore cache'))
      .finally(dial);
  else dial();
}
