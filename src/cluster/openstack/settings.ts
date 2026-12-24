import { transferSettings } from '../transfer-settings';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { forecastPolicy } from './forecast';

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
export type LaunchTarget = z.infer<typeof target>;

// Only explicitly public fields may flow into Nova user data.
const image = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:@/-]{0,255}$/);
const bootstrap = z
  .object({
    controllerCa: z.string().refine(isAbsolute),
    host: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/),
    ...transferSettings,
    restoreCache: transferSettings.restoreCache.unwrap(),
    images: z
      .record(image, z.string().regex(/^sha256:[a-f0-9]{64}$/))
      .refine(
        (pins) =>
          Object.keys(pins).length > 0 && Object.keys(pins).length <= 16,
      ),
    browserImage: image.optional(),
    forward: z
      .object({
        directory: z.string().refine(isAbsolute),
        network: label,
        source: z.string().ip({ version: 'v4' }),
        publicKey: z
          .string()
          .regex(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/),
      })
      .strict()
      .optional(),
  })
  .strict();

const common = z
  .object({
    deployment: label,
    authUrl: https,
    projectId: label,
    enrollmentUrl: https,
    bootstrap: bootstrap.optional(),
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
    forecast: forecastPolicy.optional(),
  })
  .strict();

const pool = z.union([
  common.extend({ priorities: z.array(target).min(1).max(100) }),
  common.extend(target.shape),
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

export const openstack = pool.superRefine((c, ctx) => {
  if (c.bootstrap) {
    const b = c.bootstrap;
    if (b.browserImage && !Object.hasOwn(b.images, b.browserImage))
      ctx.addIssue({ code: 'custom', message: 'Pin the browser image' });
    if (
      b.forward &&
      (b.host !== 'localhost' ||
        c.enrollmentUrl !==
          'https://localhost:19444/api/v1/cluster/openstack/enroll')
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Forwarded workers require loopback enrollment',
      });
  }
  const options = targets(c);
  const seen = new Set<string>();
  for (const [i, option] of options.entries()) {
    const key = option.region + '/' + option.flavorId;
    if (seen.has(key))
      ctx.addIssue({
        code: 'custom',
        path: ['priorities', i, 'flavorId'],
        message: 'Duplicate OpenStack region and flavorId',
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
