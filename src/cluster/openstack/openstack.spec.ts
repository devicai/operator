import { randomBytes, randomUUID } from 'node:crypto';
import timers from 'node:timers/promises';
import type { Request } from 'express';
import { ControllerRuntime } from '../controller';
import { validateCluster } from '../config';
import type { ModuleConfig } from '../../config/config.types';
import { openstack } from './settings';
import { identity, Nova } from './nova';
import { CapacityPending, withCapacityWait } from './demand';

const settings = openstack.parse({
  deployment: 'qa',
  authUrl: 'https://identity.invalid/v3',
  projectId: 'test',
  region: 'local',
  flavorId: 'flavor',
  imageId: randomUUID(),
  networkId: randomUUID(),
  securityGroup: 'qa',
  enrollmentUrl: 'https://controller.invalid/enroll',
  issuerCert: '/ca',
  issuerKey: '/issuer',
  capacity: { slots: 5, cpus: 5, memoryMib: 4096, diskMib: 16384 },
  hourlyEur: 0.1,
  maxHourlyEur: 0.2,
  maxWorkers: 2,
  maxStartsPerHour: 3,
});
const machine = {
  _id: 'os-' + randomBytes(12).toString('hex'),
  region: 'local',
  nonce: randomUUID(),
  serverId: randomUUID(),
};
const cp = {
  ca: '/ca',
  cert: '/cert',
  key: '/key',
  role: 'control-plane' as const,
  workers: [],
  pool: 'default',
  port: 9443,
  listen: 'localhost',
  platform: 'linux/x64' as const,
  diskMibPerSandbox: 512,
  openstack: settings,
};

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('requires explicit limits, HTTPS, S3 and a control plane for managed workers', () => {
  const base = {
    cluster: cp,
    runtime: { type: 'docker' },
    auth: { enabled: true, apiKeys: [{ key: randomUUID() }] },
    database: { uri: 'mongodb://localhost/test' },
    redis: { url: 'redis://localhost' },
  };
  expect(() => validateCluster(base as unknown as ModuleConfig)).toThrow(
    /require S3/,
  );
  const c = { ...base, snapshots: { s3: { enabled: true } } };
  expect(() => validateCluster(c as unknown as ModuleConfig)).not.toThrow();
  for (const bad of [
    { authUrl: 'http://example.test' },
    { enrollmentUrl: 'invalid' },
    { maxStartsPerHour: 0 },
    { maxHourlyEur: 0.01 },
    { auto: true, minWorkers: 3 },
    { minWorkers: 1 },
    { auto: 'true' },
    { maxWorkers: 0 },
    { issuerKey: 'relative' },
  ])
    expect(openstack.safeParse({ ...settings, ...bad }).success).toBe(false);
  expect(settings.auto).toBe(false);
});

it('defaults to 15 minutes with a five-minute idle cooldown', () => {
  expect(settings.minimumLifetimeSeconds).toBe(900);
  expect(settings.cooldownSeconds).toBe(300);
});

it.each([3600, 7200])(
  'preserves a configured lifetime of %i seconds',
  (seconds) => {
    const configured = openstack.parse({
      ...settings,
      minimumLifetimeSeconds: seconds,
    });
    expect(configured.minimumLifetimeSeconds).toBe(seconds);
  },
);

it('only signals eligible unpinned capacity misses, never a local snapshot operation', async () => {
  const runtime = new ControllerRuntime(cp, 80);
  runtime.requestCapacity = jest.fn(() => true);
  expect(() =>
    runtime.plan('abcdefghijkl', 1, 256, {
      workerId: 'pinned',
      volume: 'a'.repeat(32),
    }),
  ).toThrow(/Pinned/);
  await expect(runtime.storePinned('/unused')).rejects.toThrow(/static/);
  await expect(
    runtime.storePinned('/unused', undefined, {
      workerId: machine._id,
      volume: 'a'.repeat(32),
    }),
  ).rejects.toThrow(/static/);
  expect(runtime.requestCapacity).not.toHaveBeenCalled();
  expect(() => runtime.plan('abcdefghijkl', 1, 256)).toThrow(CapacityPending);
  expect(runtime.requestCapacity).toHaveBeenCalledTimes(1);
});

it('honours opt-in waits and stops admission on HTTP disconnect', async () => {
  jest.useFakeTimers();
  // Node's promise timers can bypass the Jest clock. Exercise both admission
  // waits on the same virtual clock, including the disconnect between retries.
  const pause = jest
    .spyOn(timers, 'setTimeout')
    .mockImplementation(
      (delay, value) =>
        new Promise((resolve) => setTimeout(() => resolve(value), delay)),
    );
  const req = {
    headers: { prefer: 'wait=30' },
    res: { destroyed: false, setHeader: jest.fn() },
  } as unknown as Request;
  const work = jest
    .fn()
    .mockRejectedValueOnce(new CapacityPending())
    .mockResolvedValue('sandbox');
  const result = withCapacityWait(req, work);
  await jest.advanceTimersByTimeAsync(2000);
  expect(await result).toBe('sandbox');
  const closed = jest.fn().mockRejectedValue(new CapacityPending());
  const rejected = expect(withCapacityWait(req, closed)).rejects.toThrow(
    CapacityPending,
  );
  Object.assign(req.res!, { destroyed: true });
  await jest.advanceTimersByTimeAsync(5000);
  await rejected;
  expect(closed).toHaveBeenCalledTimes(1);
  expect(pause.mock.calls.map(([ms]) => ms)).toEqual([2000, 2000]);
  const failed = jest.fn().mockRejectedValue(Error('different failure'));
  await expect(withCapacityWait(req, failed)).rejects.toThrow(
    /different failure/,
  );
  expect(failed).toHaveBeenCalledTimes(1);
});

function provider() {
  const auth = identity(
    { OS_USERNAME: 'user', OS_PASSWORD: randomUUID() },
    settings.projectId,
  );
  const nova = new Nova(settings, auth);
  const reply = (project = 'test', url = 'https://compute.invalid/v2') =>
    Response.json(
      {
        token: {
          expires_at: new Date(Date.now() + 3600000).toISOString(),
          project: { id: project },
          catalog: [
            {
              type: 'compute',
              endpoints: [{ interface: 'public', region: 'local', url }],
            },
          ],
        },
      },
      { headers: { 'x-subject-token': randomUUID() } },
    );
  const http = jest
    .spyOn(global, 'fetch')
    .mockRejectedValue(Error('Unexpected request'));
  return { nova, http, reply };
}

it('does not send credentials to an unexpected catalog or wrong project', async () => {
  const { nova, http, reply } = provider();
  http
    .mockResolvedValueOnce(reply('foreign'))
    .mockResolvedValueOnce(reply('test', 'http://invalid'));
  await expect(nova.connect(machine.region)).rejects.toThrow(/project/);
  await expect(nova.connect(machine.region)).rejects.toThrow(/endpoint/);
  expect(http).toHaveBeenCalledTimes(2);
  expect(
    http.mock.calls.every(
      ([url, opts]) =>
        url === 'https://identity.invalid/v3/auth/tokens' &&
        opts?.redirect === 'error',
    ),
  ).toBe(true);
});

it('never deletes foreign or malformed servers and distinguishes absence from failure', async () => {
  const { nova, http, reply } = provider();
  http.mockResolvedValueOnce(reply());
  const server = {
    id: machine.serverId,
    name: machine._id,
    status: 'ACTIVE',
    metadata: {
      operator_deployment: 'qa',
      operator_worker: machine._id,
      operator_nonce: machine.nonce,
    },
  };
  for (const s of [
    { ...server, name: 'foreign' },
    { ...server, id: randomUUID() },
    { ...server, metadata: {} },
    null,
  ]) {
    http.mockResolvedValueOnce(Response.json({ server: s }));
    await expect(nova.destroy(machine)).rejects.toThrow();
  }
  http.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(nova.destroy(machine)).rejects.toThrow(/503/);
  http.mockResolvedValueOnce(new Response(null, { status: 404 }));
  expect(await nova.destroy(machine)).toBe('absent');
  expect(
    http.mock.calls.filter(([, opts]) => opts?.method === 'DELETE'),
  ).toHaveLength(0);
  http
    .mockResolvedValueOnce(Response.json({ server }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  expect(await nova.destroy(machine)).toBe('deleting');
  expect(http.mock.calls.at(-1)?.[0]).toBe(
    'https://compute.invalid/v2/servers/' + machine.serverId,
  );
});
