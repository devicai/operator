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
export const openstack = z
  .object({
    deployment: label,
    authUrl: https,
    projectId: label,
    region: label,
    flavorId: label,
    imageId: z.string().uuid(),
    networkId: z.string().uuid(),
    securityGroup: label,
    enrollmentUrl: https,
    issuerCert: z.string().refine(isAbsolute),
    issuerKey: z.string().refine(isAbsolute),
    capacity,
    hourlyEur: z.number().finite().positive(),
    maxHourlyEur: z.number().finite().positive(),
    maxWorkers: positive.max(100),
    maxStartsPerHour: positive.max(100),
    bootSeconds: positive.min(60).max(1800).default(600),
    auto: z.boolean().default(false),
    minWorkers: z.number().int().min(0).max(100).default(0),
    minimumLifetimeSeconds: positive.default(3600),
    cooldownSeconds: positive.min(30).default(300),
  })
  .strict()
  .refine(
    (c) =>
      c.capacity.memoryMib >= 256 &&
      c.minWorkers <= c.maxWorkers &&
      (c.auto || c.minWorkers === 0) &&
      Math.max(1, c.minWorkers) * c.hourlyEur <= c.maxHourlyEur + 1e-10,
    'Check automatic pool minimum, maximum and hourly budget',
  );
export type OpenStackSettings = z.infer<typeof openstack>;
