import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest } from './enrollment';
import { prepare, publishForward, revokeForward, userData } from './bootstrap';
import { openstack } from './settings';

const dir = mkdtempSync(join(tmpdir(), 'worker-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const id = randomUUID(),
  secret = randomBytes(32).toString('hex');
const ca = join(dir, 'ca.pem'),
  issuerKey = join(dir, 'key');
const old = {
  deployment: 'qa',
  authUrl: 'https://test.invalid/v3',
  projectId: 'qa',
  enrollmentUrl: 'https://localhost:19444/api/v1/cluster/openstack/enroll',
  issuerCert: ca,
  issuerKey,
  region: 'local',
  flavorId: 'small',
  imageId: randomUUID(),
  networkId: randomUUID(),
  securityGroup: 'test',
  capacity: { slots: 1, cpus: 1, memoryMib: 512, diskMib: 1024 },
  hourlyEur: 0.1,
  maxHourlyEur: 1,
  maxWorkers: 1,
  maxStartsPerHour: 1,
};
const forward = {
  directory: dir,
  source: '192.0.2.1',
  network: 'public',
  publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI' + 'a'.repeat(43),
};
const bootstrap = {
  controllerCa: ca,
  host: 'localhost',
  forward,
  images: { 'node:24': 'sha256:' + '1'.repeat(64) },
  restoreCache: { maxMib: 1024 },
  directS3: { baseUrl: 'https://s3.invalid/bucket/', maxMib: 32 },
};
const parse = (data: string) =>
  JSON.parse(Buffer.from(data, 'base64').toString().split('\n')[1]);

it('preserves the single ticket bootstrap for existing images', () => {
  const job = parse(userData(openstack.parse(old), 'worker', secret));
  expect(job.write_files).toHaveLength(1);
  expect(job.runcmd).toEqual([
    ['/usr/local/sbin/operator-enroll', '/run/operator-enroll.json'],
  ]);
  expect(job.ssh_authorized_keys).toBeUndefined();
});

it('provisions a restricted key and a public worker profile without controller secrets', () => {
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=test',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-out',
      ca,
      '-keyout',
      issuerKey,
    ],
    { stdio: 'ignore' },
  );
  const settings = openstack.parse({ ...old, bootstrap });
  const job = parse(
    userData(settings, 'worker', secret, prepare(settings.bootstrap!)),
  );
  expect(job.write_files.map((f: { path: string }) => f.path)).toEqual([
    '/run/operator-enroll.json',
    '/etc/operator/ca.pem',
    '/etc/operator/template.json',
    '/etc/operator/forward-proof',
    '/etc/operator/verify-forward',
  ]);
  expect(job.write_files[1].content).toContain('BEGIN CERTIFICATE');
  expect(JSON.stringify(job)).not.toContain('PRIVATE KEY');
  expect(job.ssh_authorized_keys[0]).toContain(
    'restrict,port-forwarding,permitopen=',
  );
  expect(job.ssh_authorized_keys[0]).toContain(
    'command="sudo -n /etc/operator/verify-forward"',
  );
  const template = JSON.parse(job.write_files[2].content);
  expect(template.cluster.directS3.baseUrl).toBe(bootstrap.directS3.baseUrl);
  expect(template.cluster.id).toBeUndefined();
  expect(template.auth).toBeUndefined();
  expect(template.database).toBeUndefined();
  expect(template.snapshots.s3).toBeUndefined();
  expect(job.write_files[3].content).not.toEqual(secret);
  expect(job.runcmd[0]).toContain('SSL_CERT_FILE=/etc/operator/ca.pem');
});
it('rejects unknown fields, credentials and arbitrary SSH options', () => {
  for (const bad of [
    { auth: {} },
    { host: 'example.com' },
    {
      forward: { ...forward, publicKey: forward.publicKey + ' command="bad"' },
    },
    { directS3: { ...bootstrap.directS3, baseUrl: 'https://key@s3.invalid/' } },
    { images: { node: 'latest' } },
  ])
    expect(
      openstack.safeParse({ ...old, bootstrap: { ...bootstrap, ...bad } })
        .success,
    ).toBe(false);
});
it('publishes a private instance-specific grant and revokes it idempotently', async () => {
  const path = join(dir, id + '.json');
  const entry = { version: 4, addr: '8.8.8.8' };
  for (const entries of [
    [],
    [entry, entry],
    [{ ...entry, addr: '127.0.0.1' }],
    [{ ...entry, addr: '169.254.169.254' }],
  ]) {
    await expect(
      publishForward(forward, id, digest(secret), { public: entries }),
    ).rejects.toThrow();
    expect(existsSync(path)).toBe(false);
  }
  await publishForward(forward, id, digest(secret), { public: [entry] });
  expect(statSync(path).mode & 0o777).toBe(0o600);
  const value = JSON.parse(readFileSync(path, 'utf8'));
  expect(value).toEqual({
    id,
    ip: entry.addr,
    proof: digest('operator-forward-v1/' + digest(secret)),
  });
  await revokeForward(forward, id);
  await revokeForward(forward, id);
  expect(existsSync(path)).toBe(false);
});
