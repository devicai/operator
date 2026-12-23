import { constants, type BigIntStats } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { Transform, Writable, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createZstdDecompress } from 'node:zlib';
import { extract } from 'tar-stream';
import { check, MigrationError, type Row } from './catalog';

function identity(s: BigIntStats) {
  return [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs].join('/');
}
export async function identityOf(path: string) {
  const stat = await lstat(path, { bigint: true });
  check(
    stat.isFile() && stat.nlink === 1n,
    'Expected a private regular archive',
  );
  return identity(stat);
}

// A full tar inspection is required for every new archive and codec.
export async function inspectArchive(path: string, doc: Row, copy?: string) {
  return readArchive(path, doc, true, copy);
}

// Only use with an independently verified digest. The caller must compare it
// before trusting a prior tar inspection or uploading a private copy.
export async function hashArchive(path: string, doc: Row, copy?: string) {
  return readArchive(path, doc, false, copy);
}

async function inspectTar(input: Readable, observer: Transform, doc: Row) {
  const tar = extract();
  tar.on('entry', (header, stream, next) => {
    stream.on('error', (err) => tar.destroy(err));
    const unsafe = (name: string) =>
      !name || name.startsWith('/') || name.split('/').includes('..');
    if (
      unsafe(header.name) ||
      (header.type === 'link' && unsafe(header.linkname ?? ''))
    ) {
      stream.destroy(new MigrationError('Unsafe archive path'));
      return;
    }
    stream.once('end', next);
    stream.resume();
  });
  let unpacked = 0;
  let lastNonzero = 0;
  const tail = new Transform({
    transform(chunk: Buffer, _, done) {
      for (let i = chunk.length - 1; i >= 0; i--) {
        if (chunk[i]) {
          lastNonzero = unpacked + i + 1;
          break;
        }
      }
      unpacked += chunk.length;
      done(null, chunk);
    },
  });
  await pipeline(
    input,
    observer,
    doc.compression === 'zstd' ? createZstdDecompress() : createGunzip(),
    tail,
    tar,
  );
  check(
    unpacked % 512 === 0 && unpacked - lastNonzero >= 1024,
    'Incomplete tar trailer',
  );
}

async function readArchive(
  path: string,
  doc: Row,
  validateTar: boolean,
  copy?: string,
) {
  const before = await identityOf(path);
  const input = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await input.stat({ bigint: true });
    check(
      identity(stat) === before && stat.size === BigInt(doc.sizeBytes),
      'Source size or inode changed',
    );
    const sha = createHash('sha256');
    const output = copy ? await open(copy, 'wx', 0o600) : undefined;
    try {
      const observer = new Transform({
        transform(chunk: Buffer, _, done) {
          sha.update(chunk);
          if (!output) return done(null, chunk);
          output.writeFile(chunk).then(() => done(null, chunk), done);
        },
      });
      const stream = input.createReadStream({ autoClose: false });
      if (validateTar) await inspectTar(stream, observer, doc);
      else
        await pipeline(
          stream,
          observer,
          new Writable({
            write(_chunk, _encoding, done) {
              done();
            },
          }),
        );
      if (output) await output.sync();
    } finally {
      await output?.close();
    }
    const sha256 = sha.digest('hex');
    check(
      !doc.archiveSha256 || doc.archiveSha256 === sha256,
      'Local checksum mismatch',
    );
    check(
      before === (await identityOf(path)),
      'Archive changed during validation',
    );
    return { sha256, identity: before };
  } finally {
    await input.close();
  }
}
