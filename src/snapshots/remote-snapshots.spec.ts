import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RemoteSnapshots } from './remote-snapshots';

describe('remote archive lifecycle', () => {
  const dir = mkdtempSync(join(tmpdir(), 'operator-s3-'));
  const input = join(dir, 'input');
  const bytes = randomBytes(13763);
  const objects = new Map<string, Buffer>();
  let reads = 0;
  let heads = 0;
  let currentVersion: string | undefined;
  let storage: RemoteSnapshots;
  const server = createServer(async (req, res) => {
    const key = req.url!.split('?')[0];
    if (!req.headers.authorization?.startsWith('AWS4-HMAC-SHA256'))
      return res.writeHead(403).end();
    switch (req.method) {
      case 'PUT': {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        objects.set(key, Buffer.concat(chunks));
        return res.writeHead(200, { ETag: '"opaque"' }).end();
      }
      case 'GET':
        reads++;
        if (!objects.has(key)) return res.writeHead(404).end();
        if (currentVersion) res.setHeader('x-amz-version-id', currentVersion);
        return res.end(objects.get(key));
      case 'HEAD':
        heads++;
        if (!objects.has(key)) return res.writeHead(404).end();
        if (currentVersion) res.setHeader('x-amz-version-id', currentVersion);
        res.setHeader('Content-Length', objects.get(key)!.length);
        res.setHeader('ETag', '"opaque"');
        return res.end();
      case 'DELETE':
        objects.delete(key);
        return res.writeHead(204).end();
      default:
        return res.writeHead(400).end();
    }
  });
  beforeAll(async () => {
    writeFileSync(input, bytes);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    storage = new RemoteSnapshots(
      {
        enabled: true,
        bucket: 'operator-test',
        prefix: 'data/',
        endpoint: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
        accessKeyId: randomBytes(12).toString('hex'),
        secretAccessKey: randomBytes(32).toString('hex'),
      },
      dir,
    );
  });
  afterAll(() => {
    storage.close();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  it('only reuses the latest verified object version and length, never an ETag or null version', async () => {
    const meta = await storage.upload('stage', input);
    const key = '/operator-test/' + meta.key;
    try {
      currentVersion = 'opaque-generation-A';
      const verified = await storage.verifyAndReadVersion(meta);
      expect(verified).toBe(currentVersion);
      const before = reads;
      const initialHeads = heads;
      for (const id of [undefined, '', 'null', ' NULL ']) {
        expect(await storage.isCurrentVersion(meta, id)).toBe(false);
      }
      expect(heads).toBe(initialHeads);
      expect(await storage.isCurrentVersion(meta, verified)).toBe(true);
      expect(heads).toBe(initialHeads + 1);
      objects.set(key, bytes.subarray(1));
      expect(await storage.isCurrentVersion(meta, verified)).toBe(false);
      objects.set(key, Buffer.alloc(bytes.length));
      currentVersion = 'opaque-generation-B';
      expect(await storage.isCurrentVersion(meta, verified)).toBe(false);
      currentVersion = undefined;
      expect(await storage.isCurrentVersion(meta, verified)).toBe(false);
      expect(reads).toBe(before);
      await expect(storage.verifyAndReadVersion(meta)).rejects.toThrow(
        'checksum',
      );
      objects.delete(key);
      await expect(storage.isCurrentVersion(meta, verified)).rejects.toThrow();
    } finally {
      currentVersion = undefined;
      await storage.delete(meta);
    }
  });
  it('verifies stored bytes independently of a warm lease', async () => {
    const meta = await storage.upload('read-back', input);
    const lease = await storage.acquire(meta);
    try {
      await storage.verify(meta);
      objects.set('/operator-test/' + meta.key, Buffer.alloc(bytes.length));
      await expect(storage.verify(meta)).rejects.toThrow('checksum');
      objects.set('/operator-test/' + meta.key, bytes.subarray(1));
      await expect(storage.verify(meta)).rejects.toThrow('Incomplete');
      expect(storage.inUse(meta.key)).toBe(true);
    } finally {
      await lease.release();
      await storage.delete(meta);
    }
    expect(storage.inUse(meta.key)).toBe(false);
  });

  it('publishes distinct generations and coalesces cold reads until the last release', async () => {
    const previous = await storage.upload('snapshot', input);
    const next = await storage.upload('snapshot', input);
    expect(next.key).toMatch(/^data\/snapshot\//);
    expect(previous.key).not.toEqual(next.key);
    await storage.delete(previous);
    const start = reads;
    const [a, b] = await Promise.all([
      storage.acquire(next),
      storage.acquire(next),
    ]);
    expect(reads - start).toBe(1);
    expect(readFileSync(a.path)).toEqual(bytes);
    await a.release();
    expect(existsSync(b.path)).toBe(true);
    await b.release();
    expect(existsSync(b.path)).toBe(false);
    await storage.delete(next);
    await expect(storage.acquire(next)).rejects.toThrow();
  });
  it.each([0, 1, -1])(
    'rejects altered bytes (size difference %d) and cleans up',
    async (diff) => {
      const obj = await storage.upload('other', input);
      const key = '/operator-test/' + obj.key;
      objects.set(key, Buffer.alloc(bytes.length + diff));
      await expect(storage.acquire(obj)).rejects.toThrow(
        /checksum|expected size|Incomplete/,
      );
      expect(readdirSync(dir)).toEqual(['input']);
      objects.set(key, bytes);
      await (await storage.acquire(obj)).release();
      await storage.delete(obj);
    },
  );
});
