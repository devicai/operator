import { EventEmitter, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { open, statfs, unlink, rm } from 'node:fs/promises';
import { get } from 'node:https';
import type { IncomingMessage } from 'node:http';
import type { ServerHttp2Stream } from 'node:http2';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createZstdDecompress } from 'node:zlib';
import { z } from 'zod';
import type {
  DirectObject,
  DirectResult,
  DirectTarget,
  RuntimeSandbox,
} from '../runtime/runtime-provider.interface';
import type { WorkerConfig } from './config';
import { verifyBlob } from './volume';

const mib = 1024 ** 2;
export const directObject = z
  .object({
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    size: z.number().int().safe().positive(),
    codec: z.enum(['gzip', 'zstd']),
  })
  .strict();
const request = z
  .object({
    name: z.string(),
    url: z.string().max(16384),
    target: z.union([
      z.object({ command: z.string().min(1) }).strict(),
      z.object({ guestPath: z.string().min(1) }).strict(),
    ]),
  })
  .strict();

const prefetchRequest = request
  .omit({ target: true })
  .extend({ reservation: z.string().uuid() });
const applyRequest = request
  .omit({ url: true })
  .extend({ reservation: z.string().uuid() });
type Destination = {
  box: RuntimeSandbox;
  target: DirectTarget;
  current: () => Promise<boolean>;
};
type Session = NonNullable<ServerHttp2Stream['session']>;
type Limits = NonNullable<WorkerConfig['directS3']>;

export function checkSource(raw: string, base: string) {
  const url = new URL(raw);
  const allow = new URL(base);
  if (
    url.protocol !== 'https:' ||
    url.origin !== allow.origin ||
    url.username ||
    url.password ||
    url.hash ||
    !url.pathname.startsWith(allow.pathname) ||
    url.pathname === allow.pathname ||
    !url.searchParams.has('X-Amz-Signature')
  )
    throw Error('Invalid snapshot origin');
  return url;
}

// Native HTTPS returns the original bytes and never follows a redirect.
function readObject(url: URL, signal: AbortSignal) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = get(url, { agent: false, signal }, resolve);
    req.setTimeout(30000, () => req.destroy());
    req.on('error', reject);
  });
}

type Ticket = {
  container?: string;
  reservation?: string;
  attachedAt?: number;
  destination?: Destination;
  ready: EventEmitter;
  session: Session;
  object: DirectObject;
  stop: AbortController;
  expires: number;
  active: boolean;
  renewed: boolean;
};

export class DirectDownloads {
  private reserved = 0;
  private tickets = new Map<string, Ticket>();
  constructor(
    private readonly root: string,
    private readonly limits: Limits,
  ) {}
  get reservedBytes() {
    return this.reserved;
  }

  reserve(
    name: string,
    session: Session,
    object: DirectObject,
    reservation?: string,
  ) {
    this.cancel(name);
    this.tickets.set(name, {
      reservation,
      session,
      object,
      ready: new EventEmitter(),
      stop: new AbortController(),
      expires: Date.now() + 300000,
      active: false,
      renewed: false,
    });
  }

  bind(
    name: string,
    container: string,
    session: Session,
    object: DirectObject,
  ) {
    this.reserve(name, session, object);
    this.tickets.get(name)!.container = container;
  }

  private match(
    name: string,
    session: Session | undefined,
    reservation: string,
  ) {
    const t = this.tickets.get(name);
    if (
      !t ||
      t.reservation !== reservation ||
      t.session !== session ||
      t.expires < Date.now() ||
      t.session.closed ||
      t.session.destroyed ||
      t.stop.signal.aborted
    )
      throw Error('Invalid restore allocation');
    return t;
  }

  attach(
    name: string,
    container: string,
    session: Session,
    reservation: string,
  ) {
    const t = this.match(name, session, reservation);
    if (t.container) throw Error('Duplicate restore attachment');
    t.container = container;
    t.attachedAt = performance.now();
  }

  async prefetch(body: unknown, stream: ServerHttp2Stream) {
    const parsed = prefetchRequest.safeParse(body);
    if (!parsed.success || stream.destroyed) throw Error('Invalid prefetch');
    const { name, reservation, url } = parsed.data;
    const t = this.match(name, stream.session, reservation);
    return this.run(name, t, url, stream);
  }

  apply(
    body: unknown,
    container: string,
    stream: ServerHttp2Stream,
    box: RuntimeSandbox,
    current: () => Promise<boolean>,
  ) {
    const parsed = applyRequest.safeParse(body);
    if (!parsed.success || stream.destroyed)
      throw Error('Invalid apply request');
    const { name, reservation, target } = parsed.data;
    const t = this.match(name, stream.session, reservation);
    if (!t.container || t.container !== container || t.destination)
      throw Error('Invalid restore target');
    // The target may arrive first, for example when signing is slow.
    t.destination = { target, box, current };
    t.ready.emit('attached');
  }

  cancel(name: string) {
    this.tickets.get(name)?.stop.abort();
    this.tickets.delete(name);
  }
  prune() {
    for (const [name, t] of this.tickets)
      if (
        t.session.closed ||
        t.session.destroyed ||
        (!t.active && t.expires < Date.now())
      )
        this.cancel(name);
  }

  async restore(
    body: unknown,
    container: string,
    stream: ServerHttp2Stream,
    box: RuntimeSandbox,
    current: () => Promise<boolean>,
  ): Promise<DirectResult> {
    const parsed = request.safeParse(body);
    if (!parsed.success) throw Error('Invalid direct restore');
    const { name, url, target } = parsed.data;
    const t = this.tickets.get(name);
    if (
      !t ||
      t.reservation ||
      t.container !== container ||
      t.session !== stream.session ||
      t.expires < Date.now() ||
      stream.destroyed
    )
      throw Error('Invalid restore allocation');
    return this.run(name, t, url, stream, { target, box, current });
  }

  private async run(
    name: string,
    t: Ticket,
    url: string,
    stream: ServerHttp2Stream,
    immediate?: Destination,
  ): Promise<DirectResult> {
    if (t.active) throw Error('Invalid restore allocation');
    t.active = true;
    const abort = () => t.stop.abort();
    stream.once('close', abort);
    try {
      const result = await this.download(t, url, immediate, () => {
        if (!stream.destroyed && !stream.closed && !stream.headersSent)
          stream.additionalHeaders({ ':status': 102, 'operator-restore': 'verified' });
      });
      if (result.expired && !t.renewed && !t.stop.signal.aborted) {
        t.renewed = true;
        t.active = false;
        return result;
      }
      if (result.expired) throw Error('Snapshot grant refused');
      return result;
    } catch {
      // HTTPS errors may include the URL. Do not propagate error text or cause.
      throw Error('Direct snapshot restore failed');
    } finally {
      stream.off('close', abort);
      if (t.active && this.tickets.get(name) === t) this.cancel(name);
    }
  }

  private async download(
    t: Ticket,
    raw: string,
    immediate: Destination | undefined,
    verified: () => void,
  ): Promise<DirectResult> {
    const url = checkSource(raw, this.limits.baseUrl);
    const { object } = t;
    if (object.size + this.reserved > this.limits.maxMib * mib)
      throw Error('Snapshot staging budget exceeded');
    this.reserved += object.size;
    const signal = AbortSignal.any([
      t.stop.signal,
      AbortSignal.timeout(240000),
    ]);
    const started = performance.now();
    try {
      const fs = await statfs(this.root);
      if (fs.bavail * fs.bsize < this.reserved + 64 * mib)
        throw Error('Insufficient volume space');
      const path = join(this.root, '.download-' + randomUUID());
      const file = await open(path, 'wx+', 0o600);
      try {
        // Linux worker only. Even a crash leaves no partial archive behind.
        const linux = process.platform === 'linux';
        if (linux) await unlink(path);
        const src = linux ? '/proc/self/fd/' + file.fd : path;
        const response = await readObject(url, signal);
        if (response.statusCode === 401 || response.statusCode === 403) {
          response.destroy();
          return { expired: true };
        }
        if (
          response.statusCode !== 200 ||
          (response.headers['content-length'] !== undefined &&
            Number(response.headers['content-length']) !== object.size)
        ) {
          response.destroy();
          throw Error('Unexpected snapshot response');
        }
        await pipeline(response, verifyBlob(object), createWriteStream(src), {
          signal,
        });
        const verifiedAt = performance.now();
        const downloadMs = Math.round(verifiedAt - started);
        // Keep the unlinked file and its disk reservation inside this try/finally.
        // On failed create, disconnect or timeout, abort the wait and close it.
        if (!immediate && !t.destination)
          await once(t.ready, 'attached', { signal });
        signal.throwIfAborted();
        const { target, box, current } = immediate ?? t.destination!;
        const waitForTargetMs = Math.round(performance.now() - verifiedAt);
        if (!(await current())) throw Error('Restore allocation changed');
        signal.throwIfAborted();
        // The 240 s signal covers staging. A disconnected controller must
        // still stop feeding Docker after the staging deadline has elapsed.
        const applySignal = t.stop.signal;
        verified();
        const apply = performance.now();
        if ('guestPath' in target) {
          if (object.codec !== 'gzip') throw Error('Expected gzip file');
          await box.copyFromHost(src, target.guestPath, applySignal);
        } else {
          const transform =
            object.codec === 'zstd' ? createZstdDecompress() : undefined;
          let expanded = 0;
          transform?.on('data', (b: Buffer) => {
            expanded += b.length;
            if (expanded > this.limits.maxExpandedMib * mib)
              transform.destroy(Error('Expansion limit'));
          });
          await box.extractArchive!(target.command, src, transform, applySignal);
        }
        applySignal.throwIfAborted();
        return {
          expired: false,
          bytes: object.size,
          downloadMs,
          ...(t.attachedAt !== undefined && {
            overlapMs: Math.max(
              0,
              Math.round(Math.min(t.attachedAt, verifiedAt) - started),
            ),
            waitForTargetMs,
          }),
          extractionMs: Math.round(performance.now() - apply),
        };
      } finally {
        await file.close();
        if (process.platform !== 'linux') await rm(path, { force: true });
      }
    } finally {
      this.reserved -= object.size;
    }
  }
}
