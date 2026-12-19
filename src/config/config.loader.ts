import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import * as yaml from 'js-yaml';
import { ModuleConfig } from './config.types';
import { DEFAULT_IMAGE_ALLOWLIST } from '../runtime/admission.util';

const ENV_VAR_PATTERN = /\$\{([^}:-]+)(?::-(.*?))?\}/g;

function resolveEnvVars(value: string): string {
  return value.replace(ENV_VAR_PATTERN, (_, varName: string, defaultValue?: string) => {
    return process.env[varName] ?? defaultValue ?? '';
  });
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

  resolved.hotPool = {
    enabled: false,
    memoryReservePercent: 0,
    memoryMibPerSandbox: resolved.defaults.defaultMemoryMib,
    cpus: resolved.defaults.defaultCpus,
    minSize: 0,
    reconcileIntervalMs: 15000,
    ...(resolved.hotPool ?? {}),
  };

  if (resolved.ingress?.enabled) {
    if (!resolved.ingress.wildcardDomain) {
      throw new Error(
        'ingress.enabled=true but ingress.wildcardDomain is missing. ' +
          'Set it to the wildcard domain you control (e.g. sandbox.devic.ai).',
      );
    }
    resolved.ingress = {
      publicScheme: 'https',
      proxyPort: 8080,
      proxyHost: '0.0.0.0',
      defaultUpstreamPort: 80,
      upstreamTimeoutMs: 30000,
      registryMaxTtlSeconds: 24 * 60 * 60,
      ...resolved.ingress,
    };
  }

  return resolved;
}

export const CONFIG = Symbol('MODULE_CONFIG');
