import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpException,
  Inject,
  NotFoundException,
  Param,
  Post,
  ServiceUnavailableException,
  SetMetadata,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { ApiExcludeController } from '@nestjs/swagger';
import {
  createPrivateKey,
  timingSafeEqual,
  X509Certificate,
} from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Connection } from 'mongoose';
import { z } from 'zod';
import { CONFIG } from '../../config/config.loader';
import { ModuleConfig } from '../../config/config.types';
import { INFRASTRUCTURE_ROUTE } from '../../interceptors/extension-scope.interceptor';
import { Public } from '../../guards/api-key.guard';
import { RUNTIME_PROVIDER } from '../../runtime/runtime-provider.interface';
import { ControllerRuntime } from '../controller';
import { digest } from './enrollment';
import { hetznerId } from './settings';
import { Clouds } from './clouds';
import { OpenStackPool } from './pool';

const id = z.string().regex(/^os-[a-f0-9]{24}$/);
const enrollment = z
  .object({
    worker: id,
    serverId: z.union([z.string().uuid(), hetznerId]),
    publicKey: z.string().min(1).max(512).optional(),
    profile: z.unknown().optional(),
  })
  .strict();

@ApiExcludeController()
@SetMetadata(INFRASTRUCTURE_ROUTE, true)
@Controller('cluster/openstack')
export class OpenStackController {
  private pool?: OpenStackPool;
  private admin?: Buffer;

  constructor(
    @InjectConnection() private readonly connection: Connection,
    @Inject(CONFIG) private readonly config: ModuleConfig,
    @Inject(RUNTIME_PROVIDER) private readonly runtime: ControllerRuntime,
  ) {}

  async onModuleInit() {
    const cluster = this.config.cluster;
    if (cluster?.role !== 'control-plane' || !cluster.openstack) return;
    const c = cluster.openstack;
    const admin = process.env.OPERATOR_OPENSTACK_ADMIN_KEY;
    if (
      !admin ||
      admin.trim().length < 32 ||
      this.config.auth.apiKeys?.some((k) => k.key === admin) ||
      admin === this.config.ingress?.signingSecret
    )
      throw Error('OpenStack requires an independent administrator key');
    this.admin = Buffer.from(digest(admin), 'hex');
    const issuer = new X509Certificate(readFileSync(c.issuerCert));
    if (
      !issuer.ca ||
      !issuer.checkPrivateKey(createPrivateKey(readFileSync(c.issuerKey))) ||
      Date.parse(issuer.validTo) <= Date.now() ||
      Date.parse(issuer.validFrom) > Date.now() ||
      !readFileSync(cluster.ca, 'utf8')
        .replaceAll('\r', '')
        .includes(issuer.toString().trim())
    )
      throw Error('Include the worker issuer in the controller CA bundle');
    const clouds = new Clouds(c, process.env);
    this.pool = new OpenStackPool(c, this.connection.db!, this.runtime, clouds);
    await this.pool.start();
  }

  async onModuleDestroy() {
    await this.pool?.stop();
  }

  private protect(key?: string) {
    if (!this.pool || !this.admin) throw new NotFoundException();
    if (!key || !timingSafeEqual(this.admin, Buffer.from(digest(key), 'hex')))
      throw new ForbiddenException();
    return this.pool;
  }

  private async safe<T>(work: Promise<T>) {
    try {
      return await work;
    } catch (e) {
      if (e instanceof HttpException) throw e;
      throw new ServiceUnavailableException('OpenStack operation unavailable');
    }
  }

  @Get()
  status(@Headers('x-operator-admin') key?: string) {
    return this.safe(this.protect(key).status());
  }

  @Post('workers')
  @HttpCode(202)
  create(
    @Headers('x-operator-admin') key: string,
    @Headers('idempotency-key') request: string,
  ) {
    const pool = this.protect(key);
    if (!request || !/^[a-zA-Z0-9_-]{12,128}$/.test(request))
      throw new BadRequestException(
        'Supply a unique Idempotency-Key (12 to 128 characters)',
      );
    return this.safe(pool.create(request));
  }

  @Post('workers/:id/drain')
  @HttpCode(202)
  drain(@Headers('x-operator-admin') key: string, @Param('id') worker: string) {
    const pool = this.protect(key);
    if (!id.safeParse(worker).success) throw new NotFoundException();
    return this.safe(pool.drain(worker));
  }

  // This is the only route using a one-time bootstrap credential instead
  // of the normal API key. Keep it on the private network.
  @Public()
  @Post('enroll')
  @HttpCode(200)
  enroll(
    @Headers('x-operator-bootstrap') ticket: string,
    @Body() body: unknown,
  ) {
    if (!this.pool) throw new NotFoundException();
    const data = enrollment.safeParse(body);
    if (!ticket || !/^[a-f0-9]{64}$/.test(ticket) || !data.success)
      throw new ForbiddenException();
    const { worker, serverId, publicKey, profile } = data.data;
    return this.safe(
      this.pool.enroll(worker, serverId, ticket, publicKey, profile),
    );
  }
}
