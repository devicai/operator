import { randomBytes } from 'node:crypto';
import { createServer, get, IncomingHttpHeaders } from 'node:http';
import { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { ModuleConfig } from '../../src/config/config.types';
import { IngressProxyServer } from '../../src/ingress/ingress-proxy.server';
import { signedUrl } from '../../src/ingress/signed-access';
import { STATUS_PATH } from '../../src/ingress/wakeup-page';

describe('signed ingress over loopback HTTP and WebSocket', () => {
  const config = {
    ingress: {
      enabled: true,
      proxyHost: '127.0.0.1',
      proxyPort: 0,
      access: 'signed',
      wildcardDomain: 'example.test',
      signingSecret: randomBytes(32).toString('hex'),
    },
    traffic: { ingress: ['127.0.0.1'] },
  } as ModuleConfig;
  const host = 'editor.example.test';
  const received = jest.fn();
  const backend = createServer((req, res) => {
    received(req.url, req.headers);
    res.writeHead(200, { 'cache-control': 'public' }).end('ok');
  });
  const ws = new WebSocketServer({ server: backend });
  ws.on('connection', (sock, req) =>
    sock.send(JSON.stringify([req.url, req.headers.cookie])),
  );
  const route = {
    sandboxId: 'running',
    snapshotId: 'state',
    upstreamHost: '127.0.0.1',
    upstreamPort: 0,
  };
  const registry = { lookup: jest.fn(async () => route) };
  const wakeup = { wake: jest.fn(), status: jest.fn() };
  const proxy = new IngressProxyServer(config, registry as any, wakeup as any);
  let port: number;
  beforeAll(async () => {
    await new Promise<void>((resolve) =>
      backend.listen(0, '127.0.0.1', resolve),
    );
    route.upstreamPort = (backend.address() as AddressInfo).port;
    await proxy.onModuleInit();
    port = (proxy as any).server.address().port;
  });
  afterAll(async () => {
    ws.close();
    backend.close();
    await proxy.onModuleDestroy();
  });
  beforeEach(() => jest.clearAllMocks());

  const request = (path: string, headers = {}) =>
    new Promise<{
      status: number;
      headers: IncomingHttpHeaders;
    }>((resolve, reject) => {
      get(
        { host: '127.0.0.1', port, path, headers: { host, ...headers } },
        (res) => {
          res.resume();
          resolve({ status: res.statusCode!, headers: res.headers });
        },
      ).on('error', reject);
    });
  function query(subject = 'snap-state') {
    return new URL(signedUrl(config.ingress, 'editor', subject).url).search;
  }

  it('refuses missing, invalid, duplicated, expired and cross-host grants before lookup or wake-up', async () => {
    const valid = query();
    jest.spyOn(Date, 'now').mockReturnValueOnce(Date.now() - 301000);
    const expired = query();
    jest.restoreAllMocks();
    for (const path of [
      '/',
      STATUS_PATH,
      '/' + valid + 'x',
      '/' + valid + '&' + valid.slice(1),
      '/' + expired,
    ]) {
      expect((await request(path)).status).toBe(403);
    }
    expect(
      (await request('/' + valid, { host: 'other.example.test' })).status,
    ).toBe(403);
    expect(registry.lookup).not.toHaveBeenCalled();
    expect(wakeup.status).not.toHaveBeenCalled();
    expect(wakeup.wake).not.toHaveBeenCalled();
  });

  it('exchanges the link for a constrained cookie and forwards only application data', async () => {
    const first = await request('/app' + query() + '&v=123%2F4');
    expect(first.status).toBe(303);
    expect(first.headers.location).toBe('/app?v=123%2F4');
    const token = first.headers['set-cookie']![0];
    expect(token).toContain('Path=/; HttpOnly; Secure; SameSite=Lax');
    expect(token).not.toContain('Domain=');
    const cookie = token.split(';')[0] + '; theme=dark';
    const result = await request(first.headers.location!, {
      cookie,
      referer: 'https://' + host + '/' + query(),
    });
    expect(result.status).toBe(200);
    expect(result.headers['cache-control']).toContain('no-store');
    expect(received).toHaveBeenCalledWith(
      '/app?v=123%2F4',
      expect.objectContaining({ cookie: 'theme=dark' }),
    );
    expect(received.mock.calls[0][1].referer).toBeUndefined();
    expect(
      (await request('/', { cookie, origin: 'https://other.example.test' }))
        .status,
    ).toBe(403);
  });

  it.each(['box-another', 'snap-previous'])(
    'does not follow a reassigned slug (%s)',
    async (subject) => {
      const first = await request('/' + query(subject));
      const cookie = first.headers['set-cookie']![0].split(';')[0];
      expect((await request('/', { cookie })).status).toBe(403);
      expect(received).not.toHaveBeenCalled();
    },
  );

  it('authorizes upgrades and strips the URL credential before the handshake', async () => {
    const connect = (path: string) =>
      new Promise<string | number>((resolve, reject) => {
        const sock = new WebSocket(`ws://127.0.0.1:${port}${path}`, {
          headers: { Host: host },
        });
        sock.on('unexpected-response', (_, res) => {
          res.resume();
          resolve(res.statusCode!);
        });
        sock.on('message', (data) => {
          sock.close();
          resolve(data.toString());
        });
        sock.on('error', reject);
      });
    expect(await connect('/socket')).toBe(403);
    expect(await connect('/socket' + query('box-running') + '&mode=b')).toBe(
      '["/socket?mode=b",null]',
    );
  });
});
