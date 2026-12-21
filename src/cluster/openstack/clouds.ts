import { digest } from './enrollment';
import { Hetzner } from './hetzner';
import type { WorkerProvider } from './provider';
import { identity, Nova } from './nova';
import { cloudScope, type OpenStackSettings } from './settings';

interface Client {
  project: string;
  scope: string;
  provider: WorkerProvider;
}

// Each account owns its authentication, token cache and service catalog.
// Only identity fields are read, never a fallback to the default credentials.
export class Clouds {
  private readonly clients = new Map<string, Client>();

  constructor(c: OpenStackSettings, env: NodeJS.ProcessEnv) {
    const accounts = [
      {
        name: 'default',
        provider: c.provider,
        authUrl: c.authUrl,
        projectId: c.projectId,
      },
      ...('clouds' in c ? (c.clouds ?? []) : []),
    ];
    const hetznerTokens = new Set<string>();
    for (const account of accounts) {
      if (account.provider === 'hcloud') {
        const key =
          account.name === 'default'
            ? 'HCLOUD_TOKEN'
            : 'OPERATOR_HCLOUD_' + account.name.toUpperCase() + '_TOKEN';
        const token = env[key];
        if (!token) throw Error('Missing ' + key);
        if (hetznerTokens.has(token))
          throw Error('Repeated Hetzner project token');
        hetznerTokens.add(token);
        this.clients.set(account.name, {
          project: account.projectId,
          // A different token may silently point to a different project.
          // Never interpret that project's 404 as a successful removal.
          scope: digest(JSON.stringify([cloudScope(account), token])),
          provider: new Hetzner(
            env.OPERATOR_HCLOUD_BIN ?? '/usr/local/bin/operator-hcloud',
            token,
            c.deployment,
            c.enrollmentUrl,
          ),
        });
        continue;
      }
      if (!account.authUrl) throw Error('Missing Keystone URL');
      const prefix =
        account.name === 'default'
          ? 'OS_'
          : 'OPERATOR_OS_' + account.name.toUpperCase() + '_';
      const auth = identity(
        {
          OS_USERNAME: env[prefix + 'USERNAME'],
          OS_PASSWORD: env[prefix + 'PASSWORD'],
          OS_USER_DOMAIN_NAME: env[prefix + 'USER_DOMAIN_NAME'],
          OS_APPLICATION_CREDENTIAL_ID:
            env[prefix + 'APPLICATION_CREDENTIAL_ID'],
          OS_APPLICATION_CREDENTIAL_SECRET:
            env[prefix + 'APPLICATION_CREDENTIAL_SECRET'],
        },
        account.projectId,
      );
      this.clients.set(account.name, {
        project: account.projectId,
        scope: digest(cloudScope(account)),
        provider: new Nova(
          {
            deployment: c.deployment,
            enrollmentUrl: c.enrollmentUrl,
            authUrl: account.authUrl,
            projectId: account.projectId,
          },
          auth,
        ),
      });
    }
  }

  get(name = 'default') {
    const client = this.clients.get(name);
    if (!client) throw Error('Missing cloud for existing worker');
    return client;
  }
}
