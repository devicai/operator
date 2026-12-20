import { digest } from './enrollment';
import { identity, Nova } from './nova';
import { cloudScope, type OpenStackSettings } from './settings';

interface Client {
  project: string;
  scope: string;
  nova: Nova;
}

// Each account owns its authentication, token cache and service catalog.
// Only identity fields are read, never a fallback to the default credentials.
export class Clouds {
  private readonly clients = new Map<string, Client>();

  constructor(c: OpenStackSettings, env: NodeJS.ProcessEnv) {
    const accounts = [
      { name: 'default', authUrl: c.authUrl, projectId: c.projectId },
      ...('clouds' in c ? (c.clouds ?? []) : []),
    ];
    for (const account of accounts) {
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
        nova: new Nova(
          { ...c, authUrl: account.authUrl, projectId: account.projectId },
          auth,
        ),
      });
    }
  }

  get(name = 'default') {
    const client = this.clients.get(name);
    if (!client) throw Error('Missing OpenStack cloud for existing worker');
    return client;
  }
}
