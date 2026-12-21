import { z } from 'zod';
import {
  cloudInit,
  LaunchRejected,
  MissingRegion,
  type Machine,
  type WorkerProvider,
} from './provider';
import type { LaunchTarget, OpenStackSettings } from './settings';

const uuid = z.string().uuid();
const server = z.object({
  id: uuid,
  name: z.string(),
  status: z.string(),
  metadata: z.record(z.string(), z.string()),
  // Nova may omit the image on failed builds. Cleanup still uses UUID and tags.
  image: z.unknown().optional(),
});
type Server = z.infer<typeof server>;
const token = z.object({
  expires_at: z.string(),
  project: z.object({ id: z.string() }),
  catalog: z.array(
    z.object({
      type: z.string(),
      endpoints: z.array(
        z.object({
          interface: z.string(),
          region: z.string().optional(),
          url: z.string(),
        }),
      ),
    }),
  ),
});

// Never include provider response bodies, user data or headers in errors.
export class ProviderError extends Error {
  constructor(readonly status: number) {
    super('OpenStack HTTP ' + status);
  }
}

export function identity(env: NodeJS.ProcessEnv, projectId: string) {
  if (
    !!env.OS_APPLICATION_CREDENTIAL_ID !==
    !!env.OS_APPLICATION_CREDENTIAL_SECRET
  )
    throw Error('Incomplete OpenStack application credentials');
  if (env.OS_APPLICATION_CREDENTIAL_ID && env.OS_APPLICATION_CREDENTIAL_SECRET)
    return {
      identity: {
        methods: ['application_credential'],
        application_credential: {
          id: env.OS_APPLICATION_CREDENTIAL_ID,
          secret: env.OS_APPLICATION_CREDENTIAL_SECRET,
        },
      },
    };
  if (!env.OS_USERNAME || !env.OS_PASSWORD)
    throw Error('Missing OpenStack credentials');
  return {
    identity: {
      methods: ['password'],
      password: {
        user: {
          name: env.OS_USERNAME,
          password: env.OS_PASSWORD,
          domain: { name: env.OS_USER_DOMAIN_NAME || 'Default' },
        },
      },
    },
    scope: { project: { id: projectId } },
  };
}

export class Nova implements WorkerProvider {
  readonly kind = 'openstack';
  async preflight(target: LaunchTarget) {
    await this.connect(target.region);
  }

  private session?: {
    endpoints: z.infer<typeof token>['catalog'][number]['endpoints'];
    key: string;
    expires: number;
  };
  constructor(
    private readonly c: Pick<
      OpenStackSettings,
      'authUrl' | 'projectId' | 'deployment' | 'enrollmentUrl'
    >,
    private readonly auth: ReturnType<typeof identity>,
  ) {}

  private async authenticate() {
    if (this.session && this.session.expires > Date.now() + 60000)
      return this.session;
    if (!this.c.authUrl) throw Error('Missing Keystone URL');
    const r = await fetch(this.c.authUrl.replace(/\/$/, '') + '/auth/tokens', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ auth: this.auth }),
    });
    if (!r.ok) throw new ProviderError(r.status);
    const t = token.parse((await r.json()).token);
    const key = r.headers.get('x-subject-token');
    const endpoints = t.catalog
      .filter((s) => s.type === 'compute')
      .flatMap((s) => s.endpoints);
    if (t.project.id !== this.c.projectId || !key)
      throw Error('Unexpected OpenStack project or catalog');
    return (this.session = {
      endpoints,
      key,
      expires: Date.parse(t.expires_at),
    });
  }

  async connect(region: string) {
    const session = await this.authenticate();
    const endpoints = session.endpoints.filter(
      (e) => e.interface === 'public' && e.region === region,
    );
    if (!endpoints.length)
      throw new MissingRegion('Missing regional compute endpoint');
    if (endpoints.length !== 1) throw Error('Ambiguous compute endpoint');
    const u = new URL(endpoints[0].url);
    if (
      u.protocol !== 'https:' ||
      u.username ||
      u.password ||
      u.search ||
      u.hash
    )
      throw Error('Invalid compute endpoint');
    return { url: u.href.replace(/\/$/, ''), key: session.key };
  }

  private async request(
    region: string,
    path: string,
    method = 'GET',
    body?: unknown,
  ) {
    const { url, key } = await this.connect(region);
    const r = await fetch(url + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: { 'X-Auth-Token': key, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 401) this.session = undefined;
    if (
      r.status === 404 &&
      method === 'GET' &&
      /^\/servers\/[0-9a-f-]{36}$/i.test(path)
    )
      return null;
    if (!r.ok) throw new ProviderError(r.status);
    if (method === 'DELETE') return;
    return z
      .object({})
      .passthrough()
      .parse(await r.json());
  }

  private tags(m: Machine) {
    return {
      operator_deployment: this.c.deployment,
      operator_worker: m._id,
      operator_nonce: m.nonce,
    };
  }

  private verify(m: Machine, s: Server) {
    if (
      (m.serverId && s.id !== m.serverId) ||
      s.name !== m._id ||
      Object.entries(this.tags(m)).some(([k, v]) => s.metadata[k] !== v)
    )
      throw Error('OpenStack server ownership mismatch');
    return s;
  }

  async create(m: Machine, secret: string, option: LaunchTarget) {
    if (m.region !== option.region) throw Error('Unexpected launch region');
    if (!('securityGroup' in option)) throw Error('Expected OpenStack target');
    const userData = cloudInit(m._id, secret, this.c.enrollmentUrl);
    try {
      const data = await this.request(option.region, '/servers', 'POST', {
        server: {
          name: m._id,
          imageRef: option.imageId,
          flavorRef: option.flavorId,
          networks: [{ uuid: option.networkId }],
          security_groups: [{ name: option.securityGroup }],
          metadata: this.tags(m),
          user_data: Buffer.from(userData).toString('base64'),
        },
      });
      return z.object({ server: z.object({ id: uuid }) }).parse(data).server.id;
    } catch (e) {
      if (
        e instanceof ProviderError &&
        [400, 401, 403, 404, 409, 413, 422, 429].includes(e.status)
      )
        throw new LaunchRejected(
          e.message,
          [400, 404, 409, 422].includes(e.status),
        );
      throw e;
    }
  }

  // A timed-out POST may have succeeded. Never retry it or adopt by name alone.
  async find(m: Machine) {
    const result = await this.request(
      m.region,
      '/servers/detail?name=' + encodeURIComponent('^' + m._id + '$'),
    );
    const matches = z
      .array(server)
      .parse(result?.servers)
      .filter((s) => s.name === m._id);
    if (matches.length > 1) throw Error('Ambiguous server');
    return matches.length ? this.verify(m, matches[0]) : null;
  }

  async get(m: Machine) {
    const result = await this.request(
      m.region,
      '/servers/' + uuid.parse(m.serverId),
    );
    return result === null
      ? null
      : this.verify(m, server.parse(result?.server));
  }

  async destroy(m: Machine): Promise<'absent' | 'deleting'> {
    if (!(await this.get(m))) return 'absent';
    await this.request(m.region, '/servers/' + m.serverId, 'DELETE');
    return 'deleting';
  }
}
