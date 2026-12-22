import {
  ClientHttp2Session,
  ClientHttp2Stream,
  Http2Session,
  IncomingHttpHeaders,
  ServerHttp2Stream,
} from 'node:http2';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ServiceUnavailableException } from '@nestjs/common';

// Size both levels of HTTP/2 flow control. With the default 64 KiB window,
// a snapshot transfer over a WAN stalls every few frames waiting for credit.
// The connection window is shared by all streams on this worker link.
export const receiveWindow = 1024 * 1024;
export function setReceiveWindow(session: Http2Session) {
  const apply = () => {
    if (!session.destroyed && !session.closed)
      session.setLocalWindowSize(receiveWindow);
  };
  if (session.connecting) session.once('connect', apply);
  else apply();
}

export class Unavailable extends ServiceUnavailableException {
  constructor(message = 'Worker unavailable or operation rejected') {
    super(message);
  }
}

export async function collect(input: Readable, max = 16 * 1024 * 1024) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    size += chunk.length;
    if (size > max) throw new Error('RPC size limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}
export function reply(stream: ServerHttp2Stream, value: unknown = null) {
  const b = Buffer.from(JSON.stringify(value));
  if (b.length > 16 * 1024 * 1024) throw Error('Result too large');
  stream.respond({ ':status': 200 });
  stream.end(b);
}

const workerTimeoutMs = 300_000;
const extractionMs = 180_000;
const maxDirectMs = 420_000;

export class Link {
  constructor(readonly session: ClientHttp2Session) {}
  private async send(
    op: string,
    body: unknown,
    source?: Readable,
    duplex = false,
    headers?: (h: IncomingHttpHeaders) => void,
    onCacheMiss?: () => void,
  ) {
    if (this.session.destroyed || this.session.closed) throw new Unavailable();
    const stream = this.session.request(
      {
        ':method': 'POST',
        ':path': '/' + op,
        ...(source || duplex
          ? {
              'operator-meta': Buffer.from(JSON.stringify(body)).toString(
                'base64url',
              ),
            }
          : {}),
      },
      { endStream: false },
    );
    stream.on('error', () => {});
    // A worker can report a confirmed miss before its final create response.
    // Older peers simply omit this informational HTTP/2 header.
    if (onCacheMiss) stream.once('headers', (h) => {
      if (h[':status'] === 103 && h['operator-cache'] === 'miss') onCacheMiss();
    });
    const expire = () => stream.destroy(new Error('Worker timeout'));
    stream.setTimeout(op === 'status' ? 4500 : workerTimeoutMs, expire);
    if (op === 'direct-prefetch' || op === 'direct-restore') {
      // The stream idle timer alone can be reset by traffic. Bound the entire
      // RPC, including its body, even if a peer keeps sending progress.
      const sent = performance.now();
      let deadline = setTimeout(expire, workerTimeoutMs);
      stream.once('close', () => clearTimeout(deadline));
      stream.once('headers', (h) => {
        if (h[':status'] !== 102 || h['operator-restore'] !== 'verified' ||
            stream.destroyed || stream.closed) return;
        const elapsed = performance.now() - sent;
        if (elapsed >= workerTimeoutMs) return expire();
        // Keep the original deadline for fast reads and older workers.
        if (elapsed + extractionMs <= workerTimeoutMs) return;
        const left = Math.min(extractionMs, Math.ceil(maxDirectMs - elapsed));
        clearTimeout(deadline);
        deadline = setTimeout(expire, left);
        stream.setTimeout(left);
      });
    }
    const response = new Promise<ClientHttp2Stream>((resolve, reject) => {
      stream.once('response', (h) => {
        if (h[':status'] !== 200) {
          stream.resume();
          reject(
            new Unavailable(
              h[':status'] === 429 ? 'Worker capacity exhausted' : undefined,
            ),
          );
        } else {
          try {
            headers?.(h);
            resolve(stream);
          } catch (error) {
            stream.destroy();
            reject(error);
          }
        }
      });
      stream.once('error', () => reject(new Unavailable()));
      stream.once('close', () => reject(new Unavailable()));
    });
    if (duplex) return response;
    if (!source) {
      stream.end(JSON.stringify(body));
      return response;
    }
    try {
      return (await Promise.all([response, pipeline(source, stream)]))[0];
    } catch {
      stream.destroy();
      throw new Unavailable();
    }
  }
  async rpc<T>(op: string, args: unknown = {}, onCacheMiss?: () => void): Promise<T> {
    try {
      return JSON.parse(await collect(await this.send(op, args, undefined, false, undefined, onCacheMiss))) as T;
    } catch (e) {
      if (e instanceof Unavailable) throw e;
      throw new Unavailable();
    }
  }
  async upload<T>(op: string, meta: unknown, stream: Readable): Promise<T> {
    const result = await this.send(op, meta, stream);
    return JSON.parse(await collect(result)) as T;
  }
  async download(op: string, meta: unknown, out: Writable) {
    const stream = await this.send(op, meta).catch((e) => {
      out.destroy();
      throw e;
    });
    await pipeline(stream, out);
  }
  async tunnel(args: unknown) {
    return this.send('tunnel', args, undefined, true);
  }
  async receive(
    op: string,
    args: unknown,
    headers?: (h: IncomingHttpHeaders) => void,
  ) {
    return this.send(op, args, undefined, false, headers);
  }
}
