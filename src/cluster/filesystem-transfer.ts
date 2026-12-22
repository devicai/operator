import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import { rm } from 'node:fs/promises';
import { CaptureOptions, captureReport } from '../runtime/filesystem-capture';
import { Link } from './wire';
import { CaptureAttempt, verifyBlob } from './volume';

// Deletion lists can exceed HTTP/2's header limit. Frame a bounded JSON
// report before the compressed body on the same authenticated stream.
export async function receiveFilesystem(
  link: Link,
  name: string,
  options: CaptureOptions,
  dest: string,
  attempt: CaptureAttempt = { id: randomUUID() },
) {
  let bytes = 0;
  let fingerprint!: { size: number; sha256: string };
  const input = await link.receive(
    'capture-filesystem',
    { name, options, saveId: attempt.id },
    (h) => {
      const size = Number(h['operator-capture-size']),
        sha256 = h['operator-capture-sha256'];
      bytes = Number(h['operator-report-size']);
      if (
        h['operator-save-id'] !== attempt.id ||
        !Number.isSafeInteger(size) ||
        size <= 0 ||
        typeof sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(sha256) ||
        !Number.isSafeInteger(bytes) ||
        bytes <= 0 ||
        bytes > 4 * 1024 * 1024
      )
        throw Error('Invalid filesystem capture header');
      fingerprint = { size, sha256 };
    },
  );
  const report = Buffer.alloc(bytes);
  let offset = 0;
  const split = new Transform({
    transform(chunk: Buffer, _, next) {
      const copied = chunk.copy(report, offset);
      offset += copied;
      next(null, chunk.subarray(copied));
    },
  });
  let opened = false;
  const out = createWriteStream(dest, { flags: 'wx', mode: 0o600 });
  out.once('open', () => {
    opened = true;
  });
  try {
    await pipeline(input, split, verifyBlob(fingerprint), out);
    if (offset !== bytes || input.aborted || input.rstCode !== 0)
      throw Error('Interrupted filesystem capture');
    const result = captureReport.parse(JSON.parse(report.toString()));
    attempt.stored = fingerprint;
    return result;
  } catch (e) {
    if (opened) await rm(dest, { force: true });
    throw e;
  }
}
