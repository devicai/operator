import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { capacity, openstack, targets } from './openstack/settings';
import type { ModuleConfig } from '../config/config.types';

const file = z.string().refine(isAbsolute);
const id = z.string().regex(/^[a-z][a-z0-9-]{0,30}$/);
const positive = z.number().int().positive().max(2147483647);
const port = positive.max(65535).default(9443);
const common = {
  ca: file,
  cert: file,
  key: file,
  port,
  pool: id.default('default'),
};
const cluster = z.discriminatedUnion('role', [
  z.object({ role: z.literal('standalone') }).strict(),
  z
    .object({
      ...common,
      role: z.literal('control-plane'),
      listen: z.string().min(1).default('127.0.0.1'),
      workers: z.array(id),
      preferredWorkers: z.array(id).min(1).optional(),
      restorePolicy: z.enum(['always', 'adaptive', 'direct']).optional(),
      preferLowLatency: z.boolean().optional(),
      openstack: openstack.optional(),
      platform: z.enum(['linux/x64', 'linux/arm64']).default('linux/x64'),
      diskMibPerSandbox: positive.default(512),
    })
    .strict(),
  z
    .object({
      ...common,
      role: z.literal('worker'),
      id,
      host: z.string().min(1),
      volume: file,
      draining: z.boolean().default(false),
      directS3: z.object({
        // Exact bucket URL, optionally narrowed to an object prefix.
        baseUrl: z.string().url().refine((value) => {
          const u = new URL(value);
          return u.protocol === 'https:' && !u.username && !u.password &&
            !u.search && !u.hash && u.pathname.endsWith('/');
        }),
        maxMib: positive.max(1048576),
        maxExpandedMib: positive.max(1048576).default(16384),
      }).strict().optional(),
      restoreCache: z
        .object({
          maxMib: positive,
          maxEntries: positive.max(256).default(16),
        })
        .strict()
        .optional(),
      capacity,
    })
    .strict(),
]);
export type ClusterConfig = z.infer<typeof cluster>;
export type WorkerConfig = Extract<ClusterConfig, { role: 'worker' }>;
export type ControllerConfig = Extract<
  ClusterConfig,
  { role: 'control-plane' }
>;

export function validateCluster(config: ModuleConfig) {
  const s = config.snapshots;
  if (s?.s3?.directWorkerDownload !== undefined) {
    if (z.boolean().parse(s.s3.directWorkerDownload) &&
        (config.cluster?.role !== 'control-plane' || s.s3.enabled !== true ||
          (s.s3.endpoint && new URL(s.s3.endpoint).protocol !== 'https:')))
      throw Error('Direct downloads require a control plane with HTTPS S3');
  }
  if (s?.parallelIngress !== undefined) z.boolean().parse(s.parallelIngress);
  if (
    s &&
    (s.prewarm !== undefined ||
      s.minReplicas !== undefined ||
      s.placement !== undefined)
  ) {
    const policy = z
      .object({
        prewarm: z.boolean().default(false),
        minReplicas: z.number().int().min(0).max(256).default(1),
        placement: z.literal('balanced').default('balanced'),
      })
      .parse(s);
    if (policy.prewarm) {
      if (config.cluster?.role !== 'control-plane' || !s.s3?.enabled)
        throw Error('Snapshot prewarming requires a control plane and S3');
      if (policy.minReplicas > config.cluster.workers.length)
        throw Error('More snapshot replicas than registered workers');
      Object.assign(s, policy);
    } else if (s.minReplicas !== undefined || s.placement !== undefined)
      throw Error('Enable snapshots.prewarm to configure replication');
  }
  if (config.cluster === undefined) return;
  const c = (config.cluster = cluster.parse(config.cluster));
  if (c.role === 'standalone') return;
  if (
    config.runtime.type !== 'docker' ||
    config.runtime.docker?.allowHostPortPublishing ||
    config.snapshots?.imageCache?.enabled ||
    config.snapshots?.imageCache?.commitLive ||
    config.hotPool?.enabled
  )
    throw Error(
      'Cluster roles require Docker without published ports, image cache, commitLive or hot pool',
    );
  if (c.role === 'worker') {
    if (
      config.database?.uri ||
      config.snapshots?.s3?.enabled ||
      config.ingress?.enabled ||
      config.auth?.apiKeys?.length ||
      config.ingress?.signingSecret
    )
      throw Error(
        'A worker must not be configured with database, S3, ingress or API credentials',
      );
  } else {
    if (
      !config.auth?.enabled ||
      !config.auth.apiKeys?.length ||
      config.auth.apiKeys.some(
        (k) => !k.key?.trim() || k.key === 'dev-key-local',
      ) ||
      !config.database?.uri ||
      !config.redis?.url
    )
      throw Error(
        'A control plane requires API authentication and dedicated MongoDB and Redis',
      );
    if (config.traffic?.egress)
      throw Error('Configure traffic.egress on every worker');
    if (!c.workers.length && !c.openstack)
      throw Error('A static cluster needs at least one worker');
    if (c.preferredWorkers && (new Set(c.preferredWorkers).size !== c.preferredWorkers.length ||
        c.preferredWorkers.some(id => !c.workers.includes(id))))
      throw Error('Preferred workers must be distinct static workers');
    if (c.openstack?.forecast && (!c.openstack.auto || !c.workers.length))
      throw Error('Forecast requires automatic scaling with static workers');
    if (c.openstack) {
      if (
        !s?.s3?.enabled ||
        targets(c.openstack).some(
          (t) => c.diskMibPerSandbox > t.capacity.diskMib,
        )
      )
        throw Error(
          'OpenStack workers require S3 and sufficient disk capacity',
        );
      if (c.workers.some((id) => /^os-[a-f0-9]{24}$/.test(id)))
        throw Error('Reserved OpenStack worker identity');
    }
    if (new Set(c.workers).size !== c.workers.length)
      throw Error('Duplicate worker identity');
  }
}
export function tlsOptions(c: WorkerConfig | ControllerConfig) {
  return {
    ca: readFileSync(c.ca),
    cert: readFileSync(c.cert),
    key: readFileSync(c.key),
    minVersion: 'TLSv1.3' as const,
    rejectUnauthorized: true,
    ALPNProtocols: ['operator/1'],
  };
}
