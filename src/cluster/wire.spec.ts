import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { connect, createServer, ServerHttp2Session } from 'node:http2';
import { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { Link, receiveWindow, reply, setReceiveWindow } from './wire';

it('keeps flow control active across multiple windows in both directions', async () => {
  const payload = randomBytes(receiveWindow * 3 + 17);
  const expected = createHash('sha256').update(payload).digest('hex');
  const settings = { initialWindowSize: receiveWindow };
  const server = createServer({ settings });
  let peer: ServerHttp2Session | undefined;
  server.on('session', (session) => {
    peer = session;
    setReceiveWindow(session);
  });
  server.on('stream', (stream, headers) => {
    const hash = createHash('sha256');
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => {
      if (headers[':path'] === '/upload') reply(stream, hash.digest('hex'));
      else stream.end(payload);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const client = connect('http://127.0.0.1:' + port, { settings });
  try {
    setReceiveWindow(client);
    await once(client, 'remoteSettings');
    const link = new Link(client);
    expect(await link.upload('upload', {}, Readable.from([payload]))).toBe(
      expected,
    );
    const sink = createHash('sha256');
    await link.download('download', {}, sink);
    expect(sink.digest('hex')).toBe(expected);
    for (const session of [client, peer!]) {
      expect(session.state.effectiveLocalWindowSize).toBe(receiveWindow);
      expect(session.remoteSettings.initialWindowSize).toBe(receiveWindow);
    }
  } finally {
    client.destroy();
    peer?.destroy();
    server.close();
  }
});

describe('direct restore deadline', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  function pending(op = 'direct-restore') {
    const stream = Object.assign(new Readable({ read() {} }), {
      end: jest.fn(),
      setTimeout: jest.fn(),
    });
    const link = new Link({ request: () => stream } as any);
    const rejected = expect(link.rpc(op)).rejects.toThrow('Worker unavailable');
    const verified = () =>
      stream.emit('headers', { ':status': 102, 'operator-restore': 'verified' });
    return { stream, verified, rejected };
  }

  it.each([
    ['direct-restore', 10, 300],
    ['direct-prefetch', 190, 370],
    ['direct-restore', 260, 420],
  ] as const)('bounds %s verified after %i seconds at %i seconds', async (op, elapsed, deadline) => {
    const { stream, verified, rejected } = pending(op);
    jest.advanceTimersByTime(elapsed * 1000);
    verified();
    jest.advanceTimersByTime(20_000);
    verified();
    jest.advanceTimersByTime((deadline - elapsed - 20) * 1000 - 1);
    expect(stream.destroyed).toBe(false);
    jest.advanceTimersByTime(1);
    expect(stream.destroyed).toBe(true);
    await rejected;
  });

  it.each([undefined, 103])('keeps the original deadline for header %s', async (status) => {
    const { stream, rejected } = pending();
    jest.advanceTimersByTime(190_000);
    if (status) stream.emit('headers', { ':status': status, 'operator-restore': 'verified' });
    jest.advanceTimersByTime(110_000);
    expect(stream.destroyed).toBe(true);
    await rejected;
  });
});
