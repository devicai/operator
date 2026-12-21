import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { digest } from './enrollment';
import {
  cloudInit,
  LaunchRejected,
  type Machine,
  type WorkerProvider,
} from './provider';
import { hetznerId, type LaunchTarget } from './settings';

const result = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('created'), id: hetznerId }).strict(),
  z
    .object({
      outcome: z.literal('found'),
      id: hetznerId,
      status: z.enum(['ACTIVE', 'BUILD']),
      imageId: hetznerId.optional(),
    })
    .strict(),
  z.object({ outcome: z.enum(['absent', 'deleting']) }).strict(),
  z
    .object({
      outcome: z.enum(['unavailable', 'rejected']),
      code: z.number().int().min(400).max(499),
    })
    .strict(),
]);
type Operation = 'create' | 'get' | 'find' | 'destroy';

// One invocation per operation. No shell, inherited environment, credentials
// in process arguments, configurable API endpoints or SDK diagnostics in logs.
export class Hetzner implements WorkerProvider {
  readonly kind = 'hcloud';

  constructor(
    private readonly binary: string,
    private readonly token: string,
    private readonly deployment: string,
    private readonly enrollmentUrl: string,
  ) {
    if (!isAbsolute(binary))
      throw Error('Expected absolute OPERATOR_HCLOUD_BIN');
    if (!token || token.trim() !== token)
      throw Error('Missing Hetzner project token');
  }

  private invoke(input?: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const fail = () => reject(Error('Hetzner helper unavailable'));
      const child = execFile(
        this.binary,
        input === undefined ? ['--protocol'] : [],
        {
          env: {},
          timeout: 20000,
          killSignal: 'SIGKILL',
          maxBuffer: 4096,
          encoding: 'utf8',
        },
        (error, stdout) => (error ? fail() : resolve(stdout.trim())),
      );
      child.stdin!.on('error', fail);
      child.stdin!.end(input);
    });
  }

  async preflight(target: LaunchTarget) {
    if (!('firewallId' in target) || (await this.invoke()) !== '1')
      throw Error('Expected a Hetzner target and compatible helper');
  }

  private async request(
    operation: Operation,
    m: Machine,
    option = m.target,
    userData?: string,
  ) {
    if (!option || !('firewallId' in option) || option.region !== m.region)
      throw Error('Missing pinned Hetzner target');
    const byId = operation === 'get' || operation === 'destroy';
    const raw = await this.invoke(
      JSON.stringify({
        operation,
        token: this.token,
        name: m._id,
        nonce: m.nonce,
        deployment: digest(this.deployment).slice(0, 40),
        location: m.region,
        flavor: option.flavorId,
        imageId: option.imageId,
        networkId: option.networkId,
        firewallId: option.firewallId,
        serverId: byId ? hetznerId.parse(m.serverId) : undefined,
        userData,
      }),
    );
    try {
      return result.parse(JSON.parse(raw));
    } catch {
      throw Error('Unconfirmed Hetzner operation');
    }
  }

  async create(m: Machine, secret: string, option: LaunchTarget) {
    const reply = await this.request(
      'create',
      m,
      option,
      cloudInit(m._id, secret, this.enrollmentUrl),
    );
    if (reply.outcome === 'unavailable' || reply.outcome === 'rejected')
      throw new LaunchRejected(
        'Hetzner HTTP ' + reply.code,
        reply.outcome === 'unavailable',
      );
    if (reply.outcome !== 'created') throw Error('Unconfirmed Hetzner launch');
    return reply.id;
  }

  private async lookup(operation: 'get' | 'find', m: Machine) {
    const reply = await this.request(operation, m);
    if (reply.outcome === 'absent') return null;
    if (reply.outcome !== 'found' || (m.serverId && reply.id !== m.serverId))
      throw Error('Unexpected Hetzner identity');
    // ACTIVE requires the helper to verify the pinned image, flavor, location,
    // private network and applied firewall as well as the attempt labels.
    return {
      id: reply.id,
      status: reply.status,
      image: reply.imageId ? { id: reply.imageId } : undefined,
    };
  }

  get(m: Machine) {
    return this.lookup('get', m);
  }
  find(m: Machine) {
    return this.lookup('find', m);
  }
  async destroy(m: Machine) {
    const { outcome } = await this.request('destroy', m);
    if (outcome !== 'absent' && outcome !== 'deleting')
      throw Error('Unconfirmed Hetzner deletion');
    return outcome;
  }
}
