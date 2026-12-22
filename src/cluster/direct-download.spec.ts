import files from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { get } from 'node:https';
import { Readable } from 'node:stream';
import { zstdCompressSync } from 'node:zlib';
import { DirectDownloads, checkSource } from './direct-download';
import { RemoteSnapshots } from '../snapshots/remote-snapshots';

jest.mock('node:https', () => ({
  ...jest.requireActual('node:https'),
  get: jest.fn(),
}));
const baseUrl = 'https://storage.example.test/bucket/archives/';
const url = baseUrl + 'a?X-Amz-Signature=temporary';
const payload = Buffer.from('test body');
const data = (b = payload) => ({
  size: b.length,
  sha256: createHash('sha256').update(b).digest('hex'),
  codec: 'gzip' as const,
});
const body = { name: 'box', url, target: { command: 'tar' } };
const current = async () => true;
const session = {};
function stream() {
  return Object.assign(new EventEmitter(), { session, additionalHeaders: jest.fn() }) as any;
}
function respond(statusCode = 200, bytes = payload, headers = {}) {
  (get as jest.Mock).mockImplementationOnce((_url, _opts, cb) => {
    const res = Object.assign(Readable.from([bytes]), { statusCode, headers });
    cb(res);
    return Object.assign(new EventEmitter(), { setTimeout: jest.fn() });
  });
}
let root: string, manager: DirectDownloads;
const box = { copyFromHost: jest.fn(), extractArchive: jest.fn() } as any;
const run = () => manager.restore(body, 'container', stream(), box, current);
beforeEach(async () => {
  jest.resetAllMocks();
  root = await mkdtemp(join(tmpdir(), 'direct-restore-'));
  manager = new DirectDownloads(root, {
    baseUrl,
    maxMib: 1,
    maxExpandedMib: 1,
  });
  manager.bind('box', 'container', session as any, data());
});
afterEach(async () => {
  expect(manager.reservedBytes).toBe(0);
  expect(await readdir(root)).toEqual([]);
  await rm(root, { recursive: true });
});
it('signs the exact object with a two-minute grant without controller GET', async () => {
  const remote = new RemoteSnapshots(
    {
      enabled: true,
      bucket: 'bucket',
      endpoint: 'https://storage.example.test',
      accessKeyId: 'fixture',
      secretAccessKey: 'fixture',
      directWorkerDownload: true,
    },
    root,
  );
  const object = { ...data(), key: 'archives/a' };
  try {
    await remote.withSignedRead(object, async (grant) => {
      const signed = checkSource(grant, baseUrl);
      expect(signed.pathname).toBe('/bucket/archives/a');
      expect(signed.searchParams.get('X-Amz-Expires')).toBe('120');
      expect(remote.inUse(object.key)).toBe(true);
    });
    expect(remote.inUse(object.key)).toBe(false);
    expect(get).not.toHaveBeenCalled();
  } finally {
    remote.close();
  }
});
it('verifies compressed bytes then decompresses zstd at the worker', async () => {
  const b = zstdCompressSync(payload);
  manager.bind('box', 'container', session as any, {
    ...data(b),
    codec: 'zstd',
  });
  respond(200, b);
  box.extractArchive.mockImplementationOnce(
    async (
      _cmd: string,
      file: string,
      transform: import('node:stream').Transform,
    ) => {
      const chunks = [];
      transform.end(await readFile(file));
      for await (const chunk of transform) chunks.push(chunk);
      expect(Buffer.concat(chunks)).toEqual(payload);
    },
  );
  await expect(run()).resolves.toMatchObject({
    expired: false,
    bytes: b.length,
  });
  expect(box.extractArchive).toHaveBeenCalledTimes(1);
  await expect(run()).rejects.toThrow();
});
it('copies a verified non-root gzip archive without passing the grant to the container', async () => {
  respond();
  box.copyFromHost.mockImplementationOnce(async (file: string) => {
    expect(await readFile(file)).toEqual(payload);
  });
  await manager.restore(
    { ...body, target: { guestPath: '/tmp/data' } },
    'container',
    stream(),
    box,
    current,
  );
  expect(box.copyFromHost).toHaveBeenCalledWith(
    expect.not.stringContaining('temporary'),
    '/tmp/data',
    expect.any(AbortSignal),
  );
});
it.each([
  'http://storage.example.test/bucket/archives/a',
  'https://storage.example.test.evil/bucket/archives/a',
  'https://storage.example.test/bucket/other/a',
  'https://x@storage.example.test/bucket/archives/a',
  'https://storage.example.test:8080/bucket/archives/a',
])('rejects a mismatched origin or prefix %s', (endpoint) => {
  expect(() => checkSource(endpoint + '?X-Amz-Signature=x', baseUrl)).toThrow();
});
it.each([
  [302, payload],
  [200, Buffer.from('short')],
  [200, Buffer.from('oversize!!')],
  [200, Buffer.from('test Body')],
  [500, payload],
] as const)('rejects bad status or bytes (%i)', async (status, b) => {
  respond(status, b);
  await expect(run()).rejects.toThrow('Direct snapshot restore failed');
  expect(box.extractArchive).not.toHaveBeenCalled();
});
it('accepts one renewal and drops a denied allocation', async () => {
  respond(403);
  respond(401);
  await expect(run()).resolves.toEqual({ expired: true });
  await expect(run()).rejects.toThrow();
  await expect(run()).rejects.toThrow();
  expect(get).toHaveBeenCalledTimes(2);
});
it('requires the same session and allocation and checks again before extraction', async () => {
  await expect(
    manager.restore(
      body,
      'container',
      { ...stream(), session: {} },
      box,
      current,
    ),
  ).rejects.toThrow();
  await expect(
    manager.restore(body, 'replacement', stream(), box, current),
  ).rejects.toThrow();
  expect(get).not.toHaveBeenCalled();
  respond();
  await expect(
    manager.restore(body, 'container', stream(), box, async () => false),
  ).rejects.toThrow();
  expect(box.extractArchive).not.toHaveBeenCalled();
});
it('reserves scratch capacity before starting concurrent requests', async () => {
  const large = { ...data(), size: 900000 };
  manager.bind('box', 'container', session as any, large);
  manager.bind('two', 'two', session as any, large);
  respond(500);
  const first = expect(run()).rejects.toThrow();
  await expect(
    manager.restore({ ...body, name: 'two' }, 'two', stream(), box, current),
  ).rejects.toThrow();
  await first;
  expect(get).toHaveBeenCalledTimes(1);
});
it('cleans up a broken stream without returning the URL', async () => {
  (get as jest.Mock).mockImplementationOnce((_url, _opts, cb) => {
    const res = Object.assign(
      new Readable({
        read() {
          this.destroy(Error(url));
        },
      }),
      { statusCode: 200, headers: {} },
    );
    cb(res);
    return Object.assign(new EventEmitter(), { setTimeout: jest.fn() });
  });
  await expect(run()).rejects.toThrow(/^Direct snapshot restore failed$/);
  expect(box.extractArchive).not.toHaveBeenCalled();
});

it('accepts a fresh grant after expiry and consumes it only once', async () => {
  respond(403);
  respond();
  await expect(run()).resolves.toEqual({ expired: true });
  await expect(
    manager.restore(
      { ...body, url: url + '-renewed' },
      'container',
      stream(),
      box,
      current,
    ),
  ).resolves.toMatchObject({ expired: false });
  await expect(run()).rejects.toThrow();
  expect(box.extractArchive).toHaveBeenCalledTimes(1);
});

it('stops a request when its control stream disconnects', async () => {
  const rpc = stream();
  (get as jest.Mock).mockImplementationOnce((_url, { signal }) => {
    const mock = Object.assign(new EventEmitter(), { setTimeout: jest.fn() });
    signal.addEventListener('abort', () =>
      mock.emit('error', Error('cancelled')),
    );
    setImmediate(() => rpc.emit('close'));
    return mock;
  });
  await expect(
    manager.restore(body, 'container', rpc, box, current),
  ).rejects.toThrow('Direct snapshot restore failed');
  expect(box.extractArchive).not.toHaveBeenCalled();
});
it('does not fetch an expired reservation', async () => {
  const spy = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 301000);
  try {
    manager.prune();
    await expect(run()).rejects.toThrow('Invalid restore allocation');
    expect(get).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});
it('refuses staging when the volume has no space', async () => {
  const spy = jest
    .spyOn(files as any, 'statfs')
    .mockResolvedValue({ bavail: 0, bsize: 4096 });
  try {
    await expect(run()).rejects.toThrow('Direct snapshot restore failed');
    expect(get).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});

describe('downloads during container creation', () => {
  const reservation = 'b7cc6296-7b67-437b-afe1-972df7c523a2';
  const fetch = { name: body.name, reservation, url };
  const target = { name: body.name, reservation, target: body.target };
  const attach = () =>
    manager.attach(body.name, 'created', session as any, reservation);
  const apply = () => manager.apply(target, 'created', stream(), box, current);
  beforeEach(() =>
    manager.reserve(body.name, session as any, data(), reservation),
  );

  it('starts the GET before Docker returns, then verifies and applies exactly once', async () => {
    let opened!: () => void;
    const issued = new Promise<void>((resolve) => {
      opened = resolve;
    });
    (get as jest.Mock).mockImplementationOnce((_url, _opts, cb) => {
      opened();
      cb(
        Object.assign(Readable.from([payload]), {
          statusCode: 200,
          headers: {},
        }),
      );
      return Object.assign(new EventEmitter(), { setTimeout: jest.fn() });
    });
    const rpc = stream();
    const inFlight = manager.prefetch(fetch, rpc);
    await issued;
    expect(rpc.additionalHeaders).not.toHaveBeenCalled();
    expect(manager.reservedBytes).toEqual(payload.length);
    expect(box.extractArchive).not.toHaveBeenCalled();
    expect(apply).toThrow();
    await expect(manager.prefetch(fetch, stream())).rejects.toThrow();
    attach();
    expect(attach).toThrow();
    expect(() =>
      manager.apply(target, 'other', stream(), box, current),
    ).toThrow();
    expect(() =>
      manager.apply(
        target,
        'created',
        { ...stream(), session: {} },
        box,
        current,
      ),
    ).toThrow();
    apply();
    expect(apply).toThrow();
    await expect(inFlight).resolves.toMatchObject({
      expired: false,
      bytes: payload.length,
      overlapMs: expect.any(Number),
    });
    expect(box.extractArchive).toHaveBeenCalledTimes(1);
    expect(rpc.additionalHeaders).toHaveBeenCalledTimes(1);
    expect(rpc.additionalHeaders).toHaveBeenCalledWith({
      ':status': 102,
      'operator-restore': 'verified',
    });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('remembers the target when the signature arrives after Docker', async () => {
    attach();
    apply();
    expect(box.extractArchive).not.toHaveBeenCalled();
    respond(403);
    respond();
    await expect(manager.prefetch(fetch, stream())).resolves.toEqual({
      expired: true,
    });
    await expect(manager.prefetch(fetch, stream())).resolves.toMatchObject({
      overlapMs: 0,
      expired: false,
    });
    expect(box.extractArchive).toHaveBeenCalledTimes(1);
  });

  it('does not deliver a corrupt object even with a ready target', async () => {
    attach();
    apply();
    respond(200, Buffer.from('test Body'));
    const rpc = stream();
    await expect(manager.prefetch(fetch, rpc)).rejects.toThrow(
      'Direct snapshot restore failed',
    );
    expect(rpc.additionalHeaders).not.toHaveBeenCalled();
    expect(box.extractArchive).not.toHaveBeenCalled();
  });

  it('releases the reserved bytes if creation is cancelled while waiting for a target', async () => {
    respond();
    const waiting = manager.prefetch(fetch, stream());
    const rejected = expect(waiting).rejects.toThrow(
      'Direct snapshot restore failed',
    );
    // Wait for the worker to finish verifying the archive before cancelling.
    const ticket = (manager as any).tickets.get(body.name);
    for (let i = 0; i < 100 && !ticket.ready.listenerCount('attached'); i++)
      await new Promise((resolve) => setTimeout(resolve, 2));
    expect(ticket.ready.listenerCount('attached')).toBe(1);
    manager.cancel(body.name);
    await rejected;
    expect(box.extractArchive).not.toHaveBeenCalled();
    expect(attach).toThrow();
  });

  it('rejects stale reservation IDs on the same connection', async () => {
    manager.reserve(
      body.name,
      session as any,
      data(),
      '9e4f257c-e521-4a19-8975-a81aa449044d',
    );
    await expect(manager.prefetch(fetch, stream())).rejects.toThrow();
    expect(attach).toThrow();
    expect(get).not.toHaveBeenCalled();
  });
});

it('cancels the extraction on disconnect after successful verification', async () => {
  const rpc = stream();
  respond();
  const cancelled = jest.fn();
  box.extractArchive.mockImplementationOnce(async (_cmd: string, _file: string, _transform: unknown, signal: AbortSignal) => {
    signal.addEventListener('abort', cancelled);
    rpc.emit('close');
    signal.throwIfAborted();
  });
  await expect(manager.restore(body, 'container', rpc, box, current)).rejects.toThrow(
    'Direct snapshot restore failed',
  );
  expect(rpc.additionalHeaders).toHaveBeenCalledTimes(1);
  expect(cancelled).toHaveBeenCalledTimes(1);
});
