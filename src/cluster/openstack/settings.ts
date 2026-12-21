import { isAbsolute } from 'node:path';
import { z } from 'zod';

const positive = z.number().int().positive().max(2147483647);
export const capacity = z
  .object({
    cpus: positive,
    memoryMib: positive,
    diskMib: positive,
    slots: positive,
  })
  .strict();

const https = z
  .string()
  .url()
  .refine((value) => {
    if (!URL.canParse(value)) return false;
    const u = new URL(value);
    return (
      u.protocol === 'https:' &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash
    );
  });
const label = z.string().regex(/^[A-Za-z0-9._-]{1,80}$/);
const rate = z.number().finite().positive();

// Resource IDs and prices are local to the specified region. Never inherit
// an image or network implicitly from a different catalog endpoint.
const target = z
  .object({
    region: label,
    flavorId: label,
    flavorName: label.optional(),
    imageId: z.string().uuid(),
    networkId: z.string().uuid(),
    securityGroup: label,
    capacity: capacity.refine(
      (c) => c.memoryMib >= 256,
      'Minimum memory is 256 MiB',
    ),
    hourlyEur: rate,
  })
  .strict();
const cloudName = z.string().regex(/^[a-z][a-z0-9_]{0,30}$/);
// Keep native IDs as decimal strings through YAML, RPC, storage and status.
export const hetznerId = z
  .string()
  .regex(/^[1-9][0-9]{0,18}$/)
  .refine(
    (value) =>
      value.length < 19 ||
      (value.length === 19 && value <= '9223372036854775807'),
  );
const account = z
  .object({
    name: cloudName,
    provider: z.literal('openstack').optional(),
    authUrl: https,
    projectId: label,
  })
  .strict();

const cloud = z.union([
  account,
  z
    .object({
      name: cloudName,
      provider: z.literal('hcloud'),
      projectId: label,
    })
    .strict(),
]);
const novaPriority = target.extend({
  cloud: cloudName.optional(),
  billing: z
    .object({
      bootSeconds: z.number().int().min(0).max(2147483647),
      minimumSeconds: z.number().int().min(0).max(2147483647),
      incrementSeconds: positive,
      fixedEur: z.number().finite().nonnegative().default(0),
    })
    .strict()
    .optional(),
});
const priority = z.union([
  novaPriority,
  novaPriority.omit({ securityGroup: true }).extend({
    imageId: hetznerId,
    networkId: hetznerId,
    firewallId: hetznerId,
    region: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
    flavorId: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
  }),
]);
export type LaunchTarget = z.infer<typeof priority>;

export function targetProvider(option: LaunchTarget) {
  return 'firewallId' in option ? 'hcloud' : 'openstack';
}

const common = z
  .object({
    deployment: label,
    provider: z.enum(['openstack', 'hcloud']).optional(),
    authUrl: https.optional(),
    projectId: label,
    enrollmentUrl: https,
    issuerCert: z.string().refine(isAbsolute),
    issuerKey: z.string().refine(isAbsolute),
    maxHourlyEur: rate,
    maxWorkers: positive.max(100),
    maxStartsPerHour: positive.max(100),
    bootSeconds: positive.min(60).max(1800).default(600),
    auto: z.boolean().default(false),
    minWorkers: z.number().int().min(0).max(100).default(0),
    minimumLifetimeSeconds: positive.default(900),
    cooldownSeconds: positive.min(30).default(300),
  })
  .strict();

const pool = z.union([
  common.extend({
    priorities: z.array(priority).min(1).max(100),
    clouds: z.array(cloud).max(32).optional(),
    rankByCost: z.object({ workSeconds: positive }).strict().optional(),
  }),
  common.extend({
    ...target.shape,
    provider: z.literal('openstack').optional(),
    authUrl: https,
  }),
]);
export type OpenStackSettings = z.infer<typeof pool>;

export function targets(c: OpenStackSettings): LaunchTarget[] {
  if ('priorities' in c) return c.priorities;
  const {
    region,
    flavorId,
    flavorName,
    imageId,
    networkId,
    securityGroup,
    capacity,
    hourlyEur,
  } = c;
  return [
    {
      region,
      flavorId,
      flavorName,
      imageId,
      networkId,
      securityGroup,
      capacity,
      hourlyEur,
    },
  ];
}

export function cloudScope(c: {
  provider?: string;
  authUrl?: string;
  projectId: string;
}) {
  if (c.provider === 'hcloud') return JSON.stringify(['hcloud', c.projectId]);
  if (!c.authUrl) return '';
  return JSON.stringify([
    URL.canParse(c.authUrl)
      ? new URL(c.authUrl).href.replace(/\/$/, '')
      : c.authUrl,
    c.projectId,
  ]);
}

// The lifetime floor starts at join. Idle cooldown can overlap that floor.
export function projectedCost(c: OpenStackSettings, option: LaunchTarget) {
  if (!('rankByCost' in c) || !c.rankByCost || !option.billing)
    return undefined;
  const { bootSeconds, minimumSeconds, incrementSeconds, fixedEur } =
    option.billing;
  const lifetime =
    bootSeconds +
    Math.max(
      c.minimumLifetimeSeconds,
      c.rankByCost.workSeconds + c.cooldownSeconds,
    );
  const seconds =
    Math.ceil(Math.max(minimumSeconds, lifetime) / incrementSeconds) *
    incrementSeconds;
  return (seconds / 3600) * option.hourlyEur + fixedEur;
}

// Keep validation paths and the caller's YAML in declaration order. Sort a copy
// once so a retry can resume at the next effective priority after a restart.
export function launchOrder(c: OpenStackSettings) {
  const list = targets(c);
  if (!('rankByCost' in c) || !c.rankByCost) return list;
  return [...list].sort((a, b) => projectedCost(c, a)! - projectedCost(c, b)!);
}

export const openstack = pool.superRefine((c, ctx) => {
  const options = targets(c);
  if (c.provider === 'hcloud' ? c.authUrl !== undefined : !c.authUrl)
    ctx.addIssue({
      code: 'custom',
      path: ['authUrl'],
      message: 'Only OpenStack requires a Keystone URL',
    });
  const names = new Map([['default', c.provider ?? 'openstack']]);
  const identities = new Set([cloudScope(c)]);
  for (const [i, item] of ('clouds' in c ? (c.clouds ?? []) : []).entries()) {
    if (names.has(item.name) || identities.has(cloudScope(item))) {
      ctx.addIssue({
        code: 'custom',
        path: ['clouds', i],
        message: 'Duplicate cloud name or provider project',
      });
    }
    names.set(item.name, item.provider ?? 'openstack');
    identities.add(cloudScope(item));
  }
  const seen = new Set<string>();
  for (const [i, option] of options.entries()) {
    const name = option.cloud ?? 'default';
    if (!names.has(name))
      ctx.addIssue({
        code: 'custom',
        path: ['priorities', i, 'cloud'],
        message: 'Unknown cloud',
      });
    else if (names.get(name) !== targetProvider(option))
      ctx.addIssue({
        code: 'custom',
        path: ['priorities', i],
        message: 'Priority IDs must match the cloud provider',
      });
    if (
      'rankByCost' in c &&
      c.rankByCost &&
      (!option.billing || !Number.isFinite(projectedCost(c, option)))
    )
      ctx.addIssue({
        code: 'custom',
        path: ['priorities', i, 'billing'],
        message:
          'Cost ranking requires a finite estimate and billing inputs for every priority',
      });
    const key = [name, option.region, option.flavorId].join('/');
    if (seen.has(key))
      ctx.addIssue({
        code: 'custom',
        path: ['priorities', i, 'flavorId'],
        message: 'Duplicate region and flavorId on the same cloud',
      });
    seen.add(key);
  }
  const cheapest = Math.min(...options.map((o) => o.hourlyEur));
  if (
    c.minWorkers > c.maxWorkers ||
    (!c.auto && c.minWorkers > 0) ||
    Math.max(1, c.minWorkers) * cheapest > c.maxHourlyEur + 1e-10
  )
    ctx.addIssue({
      code: 'custom',
      message: 'Check automatic pool minimum, maximum and hourly budget',
    });
});
