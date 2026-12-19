import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../config/config.loader';
import { IngressConfig, ModuleConfig } from '../config/config.types';
import { SandboxRepository } from '../repositories/sandbox.repository';
import {
  LinkMode,
  LINK_MODES,
  checkLinkMode,
  resolveAccess,
} from './access-policy';
import { LinkPolicyService } from './link-policy.service';

const signingSecret = randomBytes(32).toString('hex');
const key = randomBytes(32).toString('hex');
const ingress = { enabled: true, wildcardDomain: 'example.test' };
const auth = { enabled: true, strategy: 'api-key', apiKeys: [{ key }] };

function config(overrides = {}, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'operator-links-'));
  try {
    const file = join(dir, 'config.yml');
    writeFileSync(
      file,
      JSON.stringify({
        ingress: { ...ingress, ...overrides },
        auth,
        ...extra,
      }),
      { mode: 0o600 },
    );
    return loadConfig(file).ingress!;
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

describe('link access', () => {
  it('keeps old configs and documents public until explicitly configured', () => {
    const legacy = config({}, { auth: { enabled: false } });
    expect(legacy.access).toBe('public');
    expect(resolveAccess(legacy)).toBe('public');
    expect(resolveAccess(undefined)).toBe('public');
    expect(() => checkLinkMode(legacy, 'signed')).toThrow(/Configure signed/);
    expect(() => checkLinkMode(legacy, 'public')).not.toThrow();
    expect(() => checkLinkMode(legacy, null as any)).toThrow(/Invalid/);
    expect(resolveAccess(legacy, 'broken' as LinkMode)).toBe('signed');
  });

  it.each(['public', 'signed'] as const)(
    'resolves every override when the default is %s',
    (access) => {
      const cfg = config({ access, signingSecret });
      expect(cfg.tokenTtlSeconds).toBe(300);
      expect(() => checkLinkMode(cfg, 'signed')).not.toThrow();
      for (const snapshot of [...LINK_MODES, undefined]) {
        const parent = snapshot && snapshot !== 'inherit' ? snapshot : access;
        expect(resolveAccess(cfg, snapshot)).toBe(parent);
        expect(resolveAccess(cfg, snapshot, 'inherit')).toBe(parent);
        expect(resolveAccess(cfg, snapshot, 'public')).toBe('public');
        expect(resolveAccess(cfg, snapshot, 'signed')).toBe('signed');
      }
    },
  );

  it('rejects invalid key, TTL, transport and authentication configurations', () => {
    expect(() => config({ access: 'inherit' })).toThrow(/ingress.access/);
    expect(() => config({ access: 'signed' })).toThrow(/HTTPS/);
    for (const overrides of [
      { signingSecret: '' },
      { signingSecret: 'short' },
      { publicScheme: 'http' },
      { tokenTtlSeconds: 0 },
      { tokenTtlSeconds: 3601 },
      { tokenTtlSeconds: 1.5 },
    ]) {
      expect(() => config({ signingSecret, ...overrides })).toThrow(/HTTPS/);
    }
    for (const invalid of [
      { enabled: false },
      { ...auth, strategy: 'none' },
      { ...auth, apiKeys: [] },
      { ...auth, apiKeys: [{ key: signingSecret }] },
      { ...auth, apiKeys: [{ key: 'dev-key-local' }] },
    ]) {
      expect(() => config({ signingSecret }, { auth: invalid })).toThrow(
        /API key/,
      );
    }
    expect(() =>
      config(
        { signingSecret },
        {
          runtime: {
            type: 'docker',
            docker: { allowHostPortPublishing: true },
          },
        },
      ),
    ).toThrow(/port publishing/);
  });

  it('inherits on forks, batches parent lookups and protects orphaned forks', async () => {
    const snapshots = {
      linkSettings: jest.fn(async () => [
        { snapshotId: 'original', ingressAccess: 'signed' },
      ]),
    };
    const cfg: IngressConfig = { ...ingress, signingSecret };
    const service = new LinkPolicyService(
      { ingress: cfg } as ModuleConfig,
      {} as any,
      snapshots as any,
    );
    const results = await service.forSandboxes([
      { sandboxId: 'fresh' },
      { sandboxId: 'fork', metadata: { restoredFrom: 'original' } },
      { sandboxId: 'gone', metadata: { restoredFrom: 'deleted' } },
      {
        sandboxId: 'override',
        snapshotId: 'original',
        ingressAccess: 'public',
      },
    ]);
    expect(results.map((r) => r.effectiveIngressAccess)).toEqual([
      'public',
      'signed',
      'signed',
      'public',
    ]);
    expect(snapshots.linkSettings).toHaveBeenCalledTimes(1);
  });

  it('saves the policy in the atomic hot pool claim', async () => {
    const model = {
      findOneAndUpdate: jest.fn(() => ({ exec: async () => ({}) })),
    };
    const repo = new SandboxRepository(model as any, []);
    await repo.atomicClaimHot('source', {
      ttlSeconds: 60,
      maxTtlSeconds: 600,
      ingressAccess: 'signed',
    });
    expect(model.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ hotReserved: true }),
      {
        $set: expect.objectContaining({
          hotReserved: false,
          ingressAccess: 'signed',
        }),
      },
      expect.objectContaining({ new: true }),
    );
  });
});
