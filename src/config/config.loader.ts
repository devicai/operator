import { validateCluster } from '../cluster/config';
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import * as yaml from 'js-yaml';
import { validateTraffic } from './traffic';
import { ModuleConfig } from './config.types';
import { DEFAULT_IMAGE_ALLOWLIST } from '../runtime/admission.util';

const ENV_VAR_PATTERN = /\$\{([^}:-]+)(?::-(.*?))?\}/g;

function resolveEnvVars(value: string): string {
  return value.replace(
    ENV_VAR_PATTERN,
    (_, varName: string, defaultValue?: string) => {
      return process.env[varName] ?? defaultValue ?? '';
    },
  );
}

function resolveEnvVarsDeep(obj: unknown): unknown {
  if (typeof obj === 'string') {
    return resolveEnvVars(obj);
  }
  if (Array.isArray(obj)) {
    return obj.map(resolveEnvVarsDeep);
  }
  if (obj !== null && typeof obj === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      result[key] = resolveEnvVarsDeep(value);
    }
    return result;
  }
  return obj;
}

export function loadConfig(configPath?: string): ModuleConfig {
  const path = configPath ?? join(process.cwd(), 'config.yml');

  if (!existsSync(path)) {
    throw new Error(
      `Configuration file not found: ${path}\n` +
        'Copy config.example.yml to config.yml and adjust to your environment.',
    );
  }

  const raw = readFileSync(path, 'utf-8');
  const parsed = yaml.load(raw) as Record<string, unknown>;
  const resolved = resolveEnvVarsDeep(parsed) as ModuleConfig & {
    microsandbox?: ModuleConfig['defaults'];
  };

  // Backwards-compat: the legacy `microsandbox:` block is read as `defaults:`.
  if (!resolved.defaults && resolved.microsandbox) {
    resolved.defaults = resolved.microsandbox;
  }

  resolved.extensions = resolved.extensions ?? { properties: [] };
  resolved.logging = resolved.logging ?? { level: 'info', format: 'json' };
  resolved.auth = resolved.auth ?? { enabled: false, strategy: 'none' };
  if (resolved.auth.enabled && resolved.auth.strategy !== 'api-key') {
    throw new Error('Only API key authentication is supported when auth is enabled');
  }
  resolved.redis = resolved.redis ?? { url: 'redis://localhost:6379' };
  resolved.defaults = resolved.defaults ?? {
    defaultImage: 'node:24',
    defaultCpus: 1,
    defaultMemoryMib: 256,
    defaultTtlSeconds: 1800,
    maxTtlSeconds: 7200,
    ttlCheckIntervalMs: 30000,
    commandTimeoutMs: 300000,
    restCommandTimeoutMs: 110000,
  };
  resolved.runtime = resolved.runtime ?? { type: 'microsandbox' };
  if (resolved.runtime.type === 'docker') {
    resolved.runtime.docker = {
      socketPath: '/var/run/docker.sock',
      runtime: 'sysbox-runc',
      network: 'bridge',
      allowHostPortPublishing: false,
      ...resolved.runtime.docker,
      hardening: {
        sysboxApplicationMode: false,
        dropAllCaps: true,
        noNewPrivileges: true,
        readOnlyRootfs: false,
        seccompProfile: 'default',
        apparmorProfile: 'docker-default',
        runAsUser: '',
        pidsLimit: 512,
        ...resolved.runtime.docker?.hardening,
      },
      images: {
        allowlist: DEFAULT_IMAGE_ALLOWLIST,
        maxSizeBytes: 0,
        ...resolved.runtime.docker?.images,
      },
    };
  }
  resolved.mcp = resolved.mcp ?? { enabled: true };

  resolved.snapshots = {
    defaultScope: 'full',
    compression: 'auto',
    cleanup: 'conservative',
    ...(resolved.snapshots ?? {}),
  };

  const s3 = resolved.snapshots.s3;
  if (s3?.requireRemote !== undefined &&
      (typeof s3.requireRemote !== 'boolean' || (s3.requireRemote && s3.enabled !== true))) {
    throw new Error('snapshots.s3.requireRemote requires enabled S3');
  }
  const pins = resolved.runtime.docker?.images?.pinnedIds;
  if (pins !== undefined && (!pins || typeof pins !== 'object' || Array.isArray(pins) ||
      Object.entries(pins).some(([ref, id]) => !ref.trim() ||
        typeof id !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(id)))) {
    throw new Error('runtime.docker.images.pinnedIds requires full Docker image IDs');
  }
  if (s3?.enabled) {
    if (
      s3.enabled !== true ||
      !s3.bucket?.trim() ||
      Boolean(s3.accessKeyId) !== Boolean(s3.secretAccessKey)
    ) {
      throw new Error(
        'snapshots.s3 requires a bucket and either both credentials or the SDK credential chain',
      );
    }
    if (s3.endpoint) {
      const url = new URL(s3.endpoint);
      const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
      if (
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))
      ) {
        throw new Error(
          'snapshots.s3.endpoint requires HTTPS outside loopback and no embedded credentials',
        );
      }
    }
    if (resolved.snapshots.imageCache?.commitLive) {
      throw new Error(
        'Remote snapshots need a synchronous archive. Disable imageCache.commitLive',
      );
    }
  }

  resolved.hotPool = {
    enabled: false,
    memoryReservePercent: 0,
    memoryMibPerSandbox: resolved.defaults.defaultMemoryMib,
    cpus: resolved.defaults.defaultCpus,
    minSize: 0,
    reconcileIntervalMs: 15000,
    ...(resolved.hotPool ?? {}),
  };

  if (resolved.traffic !== undefined) {
    validateTraffic(resolved.traffic);
    if (
      resolved.traffic.egress !== undefined &&
      (resolved.runtime.type !== 'docker' ||
        !resolved.traffic.firewallImage?.trim() ||
        resolved.runtime.docker?.allowHostPortPublishing)
    ) {
      throw new Error(
        'traffic.egress needs Docker, a local traffic.firewallImage and disabled host port publishing',
      );
    }
  }

  if (resolved.ingress?.enabled) {
    if (!resolved.ingress.wildcardDomain) {
      throw new Error(
        'ingress.enabled=true but ingress.wildcardDomain is missing. ' +
          'Set it to the wildcard domain you control (e.g. sandbox.devic.ai).',
      );
    }
    resolved.ingress = {
      access: 'public',
      tokenTtlSeconds: 300,
      publicScheme: 'https',
      proxyPort: 8080,
      proxyHost: '0.0.0.0',
      defaultUpstreamPort: 80,
      upstreamTimeoutMs: 30000,
      registryMaxTtlSeconds: 24 * 60 * 60,
      ...resolved.ingress,
    };
    const cfg = resolved.ingress;
    if (!['signed', 'public'].includes(cfg.access!))
      throw new Error('Invalid ingress.access');
    if (cfg.access === 'signed' || cfg.signingSecret !== undefined) {
      if (resolved.runtime.docker?.allowHostPortPublishing) {
        throw new Error('Signed ingress requires disabled Docker host port publishing');
      }
      if (
        cfg.publicScheme !== 'https' ||
        typeof cfg.signingSecret !== 'string' ||
        Buffer.byteLength(cfg.signingSecret.trim()) < 32 ||
        !Number.isInteger(cfg.tokenTtlSeconds) ||
        cfg.tokenTtlSeconds! < 1 ||
        cfg.tokenTtlSeconds! > 3600
      ) {
        throw new Error(
          'Signed ingress requires HTTPS, a signing secret of at least 32 bytes and a TTL of 1–3600 seconds',
        );
      }
      const keys = resolved.auth.apiKeys;
      if (
        resolved.auth.enabled !== true ||
        resolved.auth.strategy !== 'api-key' ||
        !keys?.length ||
        keys.some(
          (k) =>
            !k.key?.trim() ||
            k.key === 'dev-key-local' ||
            k.key === cfg.signingSecret,
        )
      ) {
        throw new Error(
          'Signed ingress requires API key authentication with independent, non-default keys',
        );
      }
    }
    if (
      resolved.traffic?.ingress !== undefined &&
      resolved.runtime.docker?.allowHostPortPublishing
    ) {
      throw new Error(
        'Restricted ingress requires disabled host port publishing',
      );
    }
  }

  validateCluster(resolved);
  return resolved;
}

export const CONFIG = Symbol('MODULE_CONFIG');
