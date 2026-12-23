import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Upload } from '@aws-sdk/lib-storage';
import { createHash, randomUUID } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  renameSync,
  statSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { S3Config } from '../config/config.types';

export interface RemoteArtifact {
  pin?: import('../cluster/placement').Pin;
  key: string;
  sha256: string;
  size: number;
}

export interface ArtifactLease {
  path: string;
  release(): Promise<void>;
}

function digestStream(limit: number) {
  const hash = createHash('sha256');
  let size = 0;
  const stream = new Transform({
    transform(chunk, _, callback) {
      size += chunk.length;
      if (size > limit)
        return callback(new Error('Snapshot exceeds expected size'));
      hash.update(chunk);
      callback(null, chunk);
    },
    flush(callback) {
      callback(size === limit ? null : new Error('Incomplete snapshot'));
    },
  });
  return { stream, digest: () => hash.digest('hex') };
}

/** Immutable objects. Publishing the pointer and the archive metadata together
 * in Mongo is the commit. No credentials or presigned URLs go into documents. */
export class RemoteSnapshots {
  private readonly client: S3Client;
  private readonly readers = new Map<
    string,
    { path: Promise<string>; count: number }
  >();

  constructor(
    private readonly config: S3Config,
    private readonly dir: string,
  ) {
    this.client = new S3Client({
      region: config.region ?? 'us-east-1',
      endpoint: config.endpoint || undefined,
      forcePathStyle: config.forcePathStyle ?? true,
      credentials: config.accessKeyId
        ? {
            accessKeyId: config.accessKeyId,
            secretAccessKey: config.secretAccessKey!,
            sessionToken: config.sessionToken || undefined,
          }
        : undefined,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_SUPPORTED',
      maxAttempts: 3,
    });
  }

  close() {
    this.client.destroy();
  }

  keyFor(snapshotId: string) {
    return [
      this.config.prefix?.replace(/\/+$/, ''),
      snapshotId,
      randomUUID(),
    ]
      .filter(Boolean)
      .join('/');
  }

  async upload(snapshotId: string, file: string, key = this.keyFor(snapshotId)): Promise<RemoteArtifact> {
    const size = statSync(file).size;
    if (!size) throw new Error('Cannot upload an empty snapshot');
    const { stream, digest } = digestStream(size);
    const upload = new Upload({
      client: this.client,
      params: {
        Bucket: this.config.bucket,
        Key: key,
        Body: stream,
        ContentLength: size,
      },
      queueSize: 2,
      partSize: Math.max(8 * 1024 ** 2, Math.ceil(size / 10000)),
    });
    try {
      await Promise.all([
        upload.done(),
        pipeline(createReadStream(file), stream),
      ]);
      return { key, sha256: digest(), size };
    } catch (error) {
      stream.destroy();
      await upload.abort().catch(() => undefined);
      throw error;
    }
  }

  // Strict read-after-write verification must bypass warm files and leases.
  async verify(artifact: RemoteArtifact) {
    await this.verifyAndReadVersion(artifact);
  }

  // Only the GET whose bytes passed verification can establish this identity.
  async verifyAndReadVersion(artifact: RemoteArtifact) {
    const response = await this.client.send(new GetObjectCommand({
      Bucket: this.config.bucket, Key: artifact.key,
    }));
    if (!(response.Body instanceof Readable)) throw Error('Missing snapshot body');
    const { stream, digest } = digestStream(artifact.size);
    await pipeline(response.Body, stream, new Writable({
      write(_chunk, _encoding, done) { done(); },
    }));
    if (digest() !== artifact.sha256) throw Error('Stored snapshot checksum mismatch');
    return response.VersionId;
  }

  // Migration receipts apply to the current object, never to an older version
  // that is still readable by ID. ETags and mutable null versions do not count.
  async isCurrentVersion(artifact: RemoteArtifact, versionId?: string) {
    if (typeof versionId !== 'string' || !versionId.trim() ||
        versionId.trim().toLowerCase() === 'null') return false;
    const head = await this.client.send(new HeadObjectCommand({
      Bucket: this.config.bucket,
      Key: artifact.key,
    }));
    return !head.DeleteMarker && head.VersionId === versionId &&
      head.ContentLength === artifact.size;
  }

  private readonly directReaders = new Map<string, number>();

  async withSignedRead<T>(artifact: RemoteArtifact, read: (url: string) => Promise<T>) {
    if (artifact.pin || !this.config.directWorkerDownload)
      throw Error('Direct snapshot download disabled');
    const key = artifact.key;
    this.directReaders.set(key, (this.directReaders.get(key) ?? 0) + 1);
    try {
      const url = await getSignedUrl(this.client, new GetObjectCommand({
        Bucket: this.config.bucket, Key: key,
      }), { expiresIn: 120 });
      if (new URL(url).protocol !== 'https:') throw Error('HTTPS required');
      return await read(url);
    } finally {
      const count = this.directReaders.get(key)! - 1;
      if (count) this.directReaders.set(key, count);
      else this.directReaders.delete(key);
    }
  }

  inUse(key: string) {
    return this.directReaders.has(key) || this.readers.has(key);
  }

  async delete(artifact: RemoteArtifact) {
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.config.bucket,
        Key: artifact.key,
      }),
    );
  }

  /** Reuse the freshly uploaded bytes for the background image build. */
  seed(artifact: RemoteArtifact, file: string): Promise<ArtifactLease> {
    const target = this.temporaryPath();
    renameSync(file, target);
    return this.acquire(artifact, target);
  }

  /** Coalesce concurrent cold reads. Only the last reader drops the file. */
  async acquire(
    artifact: RemoteArtifact,
    seed?: string,
  ): Promise<ArtifactLease> {
    let reader = this.readers.get(artifact.key);
    if (!reader) {
      reader = {
        path: seed ? Promise.resolve(seed) : this.download(artifact),
        count: 0,
      };
      this.readers.set(artifact.key, reader);
    } else if (seed) {
      void rm(seed, { force: true }).catch(() => undefined);
    }
    reader.count++;
    try {
      const path = await reader.path;
      let released = false;
      return {
        path,
        release: async () => {
          if (released) return;
          released = true;
          if (--reader.count === 0) {
            this.readers.delete(artifact.key);
            await rm(path, { force: true });
          }
        },
      };
    } catch (error) {
      if (this.readers.get(artifact.key) === reader)
        this.readers.delete(artifact.key);
      throw error;
    }
  }

  private temporaryPath() {
    return join(this.dir, '.saving-remote-' + randomUUID());
  }

  private async download(artifact: RemoteArtifact) {
    const path = this.temporaryPath();
    const result = await this.client.send(
      new GetObjectCommand({
        Bucket: this.config.bucket,
        Key: artifact.key,
      }),
    );
    if (!(result.Body instanceof Readable))
      throw new Error('Missing snapshot body');
    const { stream, digest } = digestStream(artifact.size);
    try {
      await pipeline(
        result.Body,
        stream,
        createWriteStream(path, { flags: 'wx', mode: 0o600 }),
      );
      if (digest() !== artifact.sha256)
        throw new Error('Snapshot checksum mismatch');
      return path;
    } catch (error) {
      await rm(path, { force: true });
      throw error;
    }
  }
}
