import type { LaunchTarget } from './settings';

export interface Machine {
  _id: string;
  nonce: string;
  serverId?: string;
  region: string;
  target?: LaunchTarget;
}

export type ProviderName = 'openstack' | 'hcloud';

export interface ProviderServer {
  id: string;
  status: string;
  image?: unknown;
}

export interface WorkerProvider {
  readonly kind: ProviderName;
  preflight(target: LaunchTarget): Promise<void>;
  create(m: Machine, secret: string, target: LaunchTarget): Promise<string>;
  find(m: Machine): Promise<ProviderServer | null>;
  get(m: Machine): Promise<ProviderServer | null>;
  destroy(m: Machine): Promise<'absent' | 'deleting'>;
}

// Only explicit rejection permits leaving the "requested" state without
// positively identifying the server. Never include API payloads in the reason.
export class LaunchRejected extends Error {
  constructor(
    message: string,
    readonly allowFallback: boolean,
  ) {
    super(message);
  }
}
export class MissingRegion extends Error {}

export function cloudInit(worker: string, secret: string, url: string) {
  const path = '/run/operator-enroll.json';
  return (
    '#cloud-config\n' +
    JSON.stringify({
      write_files: [
        {
          path,
          permissions: '0600',
          content: JSON.stringify({ worker, secret, url }),
        },
      ],
      runcmd: [['/usr/local/sbin/operator-enroll', path]],
    })
  );
}
