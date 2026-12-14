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
        return res.end(objects.get(key));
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
