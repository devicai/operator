import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { once } from 'node:events';
import { link, open, rm, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { RemoteArtifact } from '../snapshots/remote-snapshots';
import type { Pin } from './placement';

// Use separate descriptors so that completion of the writer cannot close the
// reader. Unlink before writing any payload. A hard exit then frees the disk
// space even when no finally block runs. The caller owns the scratch directory.
export async function withCaptureFile(
  path: string,
  run: (sink: Writable, source: () => Readable) => Promise<void>,
) {
  const sink = createWriteStream(path, { flags: 'wx', mode: 0o600 });
  try {
    await once(sink, 'open');
    const reader = await open(path, 'r');
    try {
      await unlink(path);
      await run(sink, () => reader.createReadStream());
    } finally {
      await reader.close();
    }
  } finally {
    sink.destroy();
  }
}

export async function hashFile(path: string) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const b of createReadStream(path)) {
    hash.update(b);
    size += b.length;
  }
  return { sha256: hash.digest('hex'), size };
}
export type Fingerprint = Pick<RemoteArtifact, 'size' | 'sha256'>;
export interface CaptureAttempt {
  id: string;
  stored?: Fingerprint;
}

// Measure the stream as it is written, independently of the receiving side.
export function measureBlob() {
  const hash = createHash('sha256');
  let size = 0;
  const stream = new Transform({
    transform(chunk, _, next) {
      size += chunk.length;
      hash.update(chunk);
      next(null, chunk);
    },
  });
  return { stream, result: () => ({ size, sha256: hash.digest('hex') }) };
}

export function verifyBlob(meta: Fingerprint) {
  let size = 0;
  const hash = createHash('sha256');
  return new Transform({
    transform(b, _, next) {
      size += b.length;
      if (size > meta.size) return next(Error('Oversized artifact'));
      hash.update(b);
      next(null, b);
    },
    flush(next) {
      next(
        size === meta.size && hash.digest('hex') === meta.sha256
          ? undefined
          : Error('Invalid artifact'),
      );
    },
  });
}
export class Volume {
  readonly pin: Pin;
  constructor(
    readonly root: string,
    id: string,
  ) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const marker = join(root, '.operator-volume');
    if (!existsSync(marker))
      writeFileSync(marker, randomBytes(16).toString('hex'), {
        flag: 'wx',
        mode: 0o600,
      });
    const volume = readFileSync(marker, 'utf8');
    if (!/^[a-f0-9]{32}$/.test(volume)) throw Error('Invalid volume');
    this.pin = { workerId: id, volume };
  }
  file(meta: RemoteArtifact) {
    if (
      meta.pin?.workerId !== this.pin.workerId ||
      meta.pin.volume !== this.pin.volume ||
      !/^[a-f0-9-]{36}$/.test(meta.key) ||
      !Number.isSafeInteger(meta.size) ||
      meta.size <= 0 ||
      !/^[a-f0-9]{64}$/.test(meta.sha256)
    )
      throw Error('Invalid local artifact');
    return join(this.root, meta.key);
  }
  async put(meta: RemoteArtifact, source: Readable) {
    const path = this.file(meta),
      tmp = join(this.root, '.pending-' + randomUUID());
    try {
      await pipeline(
        source,
        verifyBlob(meta),
        createWriteStream(tmp, { flags: 'wx', mode: 0o600 }),
      );
      const handle = await open(tmp, 'r');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      await link(tmp, path);
      const dir = await open(this.root, 'r');
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    } finally {
      await rm(tmp, { force: true });
    }
  }
  async get(meta: RemoteArtifact) {
    const path = this.file(meta);
    if ((await stat(path)).size !== meta.size)
      throw Error('Missing local artifact');
    return createReadStream(path);
  }
}
