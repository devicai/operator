import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, mongo } from 'mongoose';
import { createTransport } from 'nodemailer';
import { CONFIG } from '../config/config.loader';
import { ModuleConfig } from '../config/config.types';
import { RUNTIME_PROVIDER } from '../runtime/runtime-provider.interface';
import { ControllerRuntime } from './controller';
import { WorkerEmail } from './email-config';
import { dimensions, Capacity } from './placement';

export interface MailEvent {
  kind: 'started' | 'stopped' | 'capacity';
  at: number;
  due: number;
  attempts: number;
  region?: string;
  detail?: string;
  remaining?: string[];
}
interface Queue {
  _id: string;
  deployment?: string;
  raised?: boolean;
  emailQueue?: MailEvent[];
}

type Sample = { used: Capacity; capacity: Capacity };

export function pressure(
  { used, capacity }: Sample,
  policy: NonNullable<WorkerEmail['capacity']>,
) {
  const values = dimensions.map((key) => (100 * used[key]) / capacity[key]);
  if (values.some((n) => !Number.isFinite(n) || n < 0)) return;
  const peak = Math.max(...values);
  const reset = policy.rearmPercent ?? Math.max(0, policy.thresholdPercent - 5);
  if (peak >= policy.thresholdPercent)
    return {
      raised: true,
      detail: [
        'Threshold ' + policy.thresholdPercent + '%',
        ...dimensions.map(
          (key, i) =>
            key +
            ' ' +
            used[key] +
            '/' +
            capacity[key] +
            ' (' +
            values[i].toFixed(1) +
            '%)',
        ),
      ].join('\n'),
    };
  if (peak <= reset) return { raised: false };
}

export function smtpTransport(c: WorkerEmail, env: NodeJS.ProcessEnv) {
  const { host, port, security, auth } = c.smtp;
  const user = env.OPERATOR_SMTP_USER;
  const pass = env.OPERATOR_SMTP_PASSWORD;
  if (auth && (!user?.trim() || !pass))
    throw Error(
      'Set OPERATOR_SMTP_USER and OPERATOR_SMTP_PASSWORD on the control plane',
    );
  return createTransport({
    host,
    port,
    secure: security === 'tls',
    requireTLS: security === 'starttls',
    tls: { minVersion: 'TLSv1.2', rejectUnauthorized: true },
    ...(auth && { auth: { user: user!, pass: pass! } }),
    connectionTimeout: 5000,
    greetingTimeout: 5000,
    socketTimeout: 10000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
}

@Injectable()
export class WorkerMailer {
  private readonly log = new Logger(WorkerMailer.name);
  private readonly config: WorkerEmail;
  private readonly deployment?: string;
  private readonly smtp: ReturnType<typeof smtpTransport>;
  private readonly capacity: mongo.Collection<Queue>;
  private readonly hosts: mongo.Collection<Queue>;
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly tasks = new Set<Promise<void>>();
  private stopping = false;

  constructor(
    @InjectConnection() connection: Connection,
    @Inject(CONFIG) config: ModuleConfig,
    @Inject(RUNTIME_PROVIDER) private readonly runtime: ControllerRuntime,
  ) {
    const c = config.cluster;
    if (c?.role !== 'control-plane' || !c.email)
      throw Error('Worker mail requires control-plane email settings');
    this.config = c.email;
    this.deployment = c.openstack?.deployment;
    this.smtp = smtpTransport(this.config, process.env);
    this.capacity = connection.db!.collection('operator_worker_capacity', {
      writeConcern: { w: 'majority' },
    });
    this.hosts = connection.db!.collection('operator_openstack_workers', {
      writeConcern: { w: 'majority' },
    });
  }

  private schedule(ms: number, run: () => Promise<void>) {
    let running = false;
    const tick = () => {
      if (running || this.stopping) return;
      running = true;
      const task = run()
        .catch(() => this.log.error('Worker email task failed. Will retry.'))
        .finally(() => {
          running = false;
          this.tasks.delete(task);
        });
      this.tasks.add(task);
    };
    this.timers.push(setInterval(tick, ms));
    tick();
  }

  async onApplicationBootstrap() {
    const policy = this.config.capacity;
    const index = { 'emailQueue.0.due': 1 } as const;
    if (this.deployment) await this.hosts.createIndex(index, { sparse: true });
    if (policy) {
      await this.capacity.createIndex(index, { sparse: true });
      this.schedule(policy.sampleSeconds * 1000, () => this.sample());
    }
    this.schedule(2000, () => this.deliver());
  }

  async onModuleDestroy() {
    this.stopping = true;
    this.timers.forEach(clearInterval);
    await Promise.all(this.tasks);
    this.smtp.close();
  }

  async sample() {
    // One writer owns this database. Never rearm on a missing heartbeat.
    const workers = this.runtime.workers();
    if (!workers.length) return;
    const high = new Set(
      (
        await this.capacity
          .find(
            { _id: { $in: workers.map((w) => w.id) }, raised: true },
            { projection: { _id: 1 } },
          )
          .toArray()
      ).map((row) => row._id),
    );
    for (const w of workers) {
      const reading = pressure(w, this.config.capacity!);
      if (!reading || high.has(w.id) === reading.raised) continue;
      if (!reading.raised) {
        await this.capacity.updateOne(
          { _id: w.id },
          { $set: { raised: false } },
        );
        continue;
      }
      const now = Date.now();
      const event: MailEvent = {
        kind: 'capacity',
        at: now,
        due: now,
        attempts: 0,
        detail: reading.detail,
      };
      await this.capacity.updateOne(
        { _id: w.id },
        {
          $set: { raised: true },
          $push: { emailQueue: { $each: [event], $slice: -32 } },
        },
        { upsert: true },
      );
    }
  }

  async deliver() {
    if (this.deployment)
      await this.flush(this.hosts, { deployment: this.deployment });
    if (this.config.capacity) await this.flush(this.capacity, {});
  }

  private async flush(
    collection: mongo.Collection<Queue>,
    filter: mongo.Filter<Queue>,
  ) {
    const recipientKey = (address: string) =>
      createHash('sha256').update(address).digest('hex');
    const ready = await collection
      .find(
        { ...filter, 'emailQueue.0.due': { $lte: Date.now() } },
        { projection: { _id: 1, deployment: 1, emailQueue: { $slice: 1 } } },
      )
      .sort({ 'emailQueue.0.due': 1 })
      .limit(20)
      .toArray();
    for (const row of ready) {
      if (this.stopping) break;
      const e = row.emailQueue![0];
      const id = {
        _id: row._id,
        'emailQueue.0.at': e.at,
        'emailQueue.0.kind': e.kind,
      };
      const label =
        e.kind === 'capacity' ? 'capacity threshold reached' : e.kind;
      const subject = '[Operator] Worker ' + row._id + ' ' + label;
      let remaining = [...new Set(this.config.to)].filter(
        (address) =>
          !e.remaining || e.remaining.includes(recipientKey(address)),
      );
      if (this.config[e.kind] && remaining.length) {
        try {
          const info = await this.smtp.sendMail({
            from: this.config.from,
            bcc: remaining,
            subject,
            messageId:
              '<operator.' +
              row._id +
              '.' +
              e.kind +
              '.' +
              e.at +
              '@' +
              this.config.from.split('@')[1] +
              '>',
            text: [
              subject,
              new Date(e.at).toISOString(),
              this.deployment,
              e.region,
              e.detail,
            ]
              .filter(Boolean)
              .join('\n'),
          });
          if (info.rejected.length) {
            const accepted = new Set(info.accepted.map(String));
            remaining = remaining.filter((address) => !accepted.has(address));
            if (remaining.length) throw Error('Partial SMTP acceptance');
          }
        } catch {
          this.log.warn('Worker email delivery failed. Retrying with backoff.');
          await collection.updateOne(id, {
            $set: {
              'emailQueue.0.due':
                Date.now() +
                Math.min(900000, 5000 * 2 ** Math.min(e.attempts, 8)),
              'emailQueue.0.attempts': e.attempts + 1,
              'emailQueue.0.remaining': remaining.map(recipientKey),
            },
          });
          continue;
        }
      }
      await collection.updateOne(id, { $pop: { emailQueue: -1 } });
    }
  }
}
