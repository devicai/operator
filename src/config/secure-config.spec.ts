import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from './config.loader';

const random = () => randomBytes(32).toString('hex');
const ingress = {
  enabled: true,
  wildcardDomain: 'example.test',
  signingSecret: random(),
};
const auth = {
  enabled: true,
  strategy: 'api-key',
  apiKeys: [{ name: 'backend', key: random() }],
};
const dir = mkdtempSync(join(tmpdir(), 'operator-config-'));
const path = join(dir, 'config.yml');
function config(patch: object) {
  writeFileSync(path, JSON.stringify({ auth, ingress, ...patch }));
  return loadConfig(path);
}
afterAll(() => rmSync(dir, { recursive: true, force: true }));
it('preserves the public default with an optional signing key', () => {
  expect(config({}).ingress?.access).toBe('public');
});
it('does not require a cluster, signing key or object store for standalone public links', () => {
  const cfg = config({
    auth: { enabled: false },
    ingress: { enabled: true, wildcardDomain: ingress.wildcardDomain },
  });
  expect(cfg.cluster).toBeUndefined();
  expect(cfg.snapshots?.s3?.enabled).toBeFalsy();
  expect(cfg.ingress?.access).toBe('public');
});
it.each([
  { auth: { enabled: false } },
  { auth: { ...auth, strategy: 'jwt' } },
  { ingress: { ...ingress, signingSecret: '' } },
  { ingress: { ...ingress, tokenTtlSeconds: 0 } },
  { ingress: { ...ingress, publicScheme: 'http' } },
  { traffic: { egress: [] } },
  { traffic: { egres: [] } },
  {
    snapshots: {
      s3: { enabled: true, bucket: 'data' },
      imageCache: { commitLive: true },
    },
  },
  {
    snapshots: {
      s3: {
        enabled: true,
        bucket: 'data',
        endpoint: 'http://storage.example.test',
      },
    },
  },
])('rejects unsafe configuration %#', (patch) => {
  expect(() => config(patch)).toThrow();
});

it('rejects invalid pins and an unusable remote-only policy', () => {
  expect(() => config({ runtime: { type: 'docker', docker: {
    images: { pinnedIds: { 'node:24': 'latest' } },
  } } })).toThrow('pinnedIds');
  expect(() => config({ snapshots: { s3: { enabled: false, requireRemote: true } } }))
    .toThrow('requireRemote');
});
