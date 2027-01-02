import { Logger } from '@nestjs/common';
import Docker from 'dockerode';
import { spawn } from 'node:child_process';
import { existsSync, createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip, createZstdCompress } from 'node:zlib';
import { z } from 'zod';
import { CaptureAttempt, measureBlob } from '../cluster/volume';
import {
  captureFilters,
  isSafeDeletePath,
} from '../snapshots/snapshot-fs.util';
import { MANIFEST_PRUNE_PATHS } from './sysbox-diff.util';

const helper = join(__dirname, '../../bin/operator-snapshot');
export const hasFilesystemCapture = existsSync(helper);
export const captureOptions = z
  .object({
    browser: z.literal(true).optional(),
    codec: z.enum(['gzip', 'zstd']),
    cleanup: z.enum(['none', 'conservative', 'aggressive']),
    extra: z.array(z.string().max(4096)).optional(),
  })
  .strict();
export type CaptureOptions = z.infer<typeof captureOptions>;
export const captureReport = z
  .object({
    browser: z.literal(true).optional(),
    downloads: z.array(z.string().regex(/^[\w. -]{1,255}$/).refine(
      name => name !== '.' && name !== '..',
    )).max(1024).optional(),
    changed: z.number().int().nonnegative(),
    excluded: z.number().int().nonnegative(),
    deletes: z.array(z.string().refine(isSafeDeletePath)).max(20000),
  })
  .strict();
export type CaptureReport = z.infer<typeof captureReport>;
export type CaptureSource =
  | { container: string }
  | { snapshotId: string; image: string; base: string; expectedId?: string };
export type FilesystemCapture = (
  src: CaptureSource,
  options: CaptureOptions,
  dest: string,
  attempt?: CaptureAttempt,
) => Promise<CaptureReport | null>;

async function collect(s: Readable, limit: number) {
  const buffers: Buffer[] = [];
  for await (const b of s) {
    limit -= b.length;
    if (limit < 0) throw Error('Snapshot manifest too large');
    buffers.push(b);
  }
  return Buffer.concat(buffers);
}

// Read a stopped container's merged Docker rootfs. The helper only receives
// the export stream, filter configuration and the trusted base manifest.
async function processExport(
  docker: Docker,
  id: string,
  filter: string,
  base?: Buffer,
  out?: Writable,
  options?: CaptureOptions,
  attempt?: CaptureAttempt,
) {
  const box = await docker.createContainer({
    Image: id,
    NetworkDisabled: true,
    Entrypoint: ['/bin/false'],
    Cmd: [],
    Labels: { 'devic-sandbox.baseline': 'true' },
    HostConfig: {
      NetworkMode: 'none',
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
    },
  });
  try {
    const info = await box.inspect();
    if (
      info.State.Status !== 'created' ||
      info.Image !== id ||
      info.Mounts?.length
    )
      throw Error('Unsupported export source');
    const input = (await box.export()) as Readable;
    const proc = spawn(helper, base ? [] : ['index'], {
      stdio: ['pipe', 'pipe', 'ignore', 'pipe', 'pipe'],
      timeout: 900000,
      killSignal: 'SIGKILL',
      env: { OPERATOR_FILTER: filter, GOMEMLIMIT: '256MiB', GOMAXPROCS: '2' },
    });
    const done = new Promise<void>((ok, fail) => {
      proc.once('error', fail);
      proc.once('exit', (code, signal) => {
        if (code === 0) return ok();
        const category = signal ? 'terminated' : 'invalid-or-incomplete';
        const message = `Filesystem export stage=${base ? 'live' : 'base'} category=${category} exit=${code ?? signal}`;
        Logger.error(message, 'DockerCapture');
        fail(Error(message));
      });
    });
    const meter = measureBlob();
    try {
      const [result] = await Promise.all([
        collect(
          base ? (proc.stdio[4] as Readable) : proc.stdout!,
          base ? 4 * 1024 * 1024 : 32 * 1024 * 1024,
        ),
        pipeline(input, proc.stdin!),
        done,
        ...(base && out
          ? [
              pipeline(Readable.from([base]), proc.stdio[3] as Writable),
              pipeline(
                proc.stdout!,
                options?.codec === 'gzip'
                  ? createGzip({ level: 3 })
                  : createZstdCompress(),
                meter.stream,
                out,
              ),
            ]
          : []),
      ]);
      if (base && attempt) attempt.stored = meter.result();
      return result;
    } catch (e) {
      proc.kill('SIGKILL');
      input.destroy();
      throw e;
    }
  } finally {
    await box.remove({ v: true });
  }
}

// Docker commit excludes mounted data. Permit only the private browser
// tmpfs, which Docker may report in HostConfig alone. Both exports also
// prune /run. Never start the temporary image or execute a guest tool.
export function validCaptureIsolation(info: Docker.ContainerInspectInfo, browser: boolean) {
  const identity = info.Config.Labels?.['devic-sandbox.browser'];
  if (!browser) return !identity && !info.Mounts?.length;
  const profile = '/run/devic-browser';
  const tmpfs = info.HostConfig.Tmpfs ?? {};
  return identity === 'isolated-v1' && info.Config.User === '1000:18080' &&
    Object.keys(tmpfs).length === 1 &&
    tmpfs[profile] === 'rw,nosuid,nodev,noexec,size=128m,mode=0700,uid=18081,gid=18080' &&
    info.Mounts.every(m => m.Type === 'tmpfs' && m.Destination === profile);
}

export class DockerCapture {
  private readonly indexes = new Map<string, Buffer>();
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly docker: Docker) {}

  // One export at a time per runtime. A queued capture still commits the live
  // container immediately, preserving the requested point in time.
  private exclusive<T>(job: () => Promise<T>): Promise<T> {
    const work = this.tail.then(job);
    this.tail = work.then(() => undefined, () => undefined);
    return work;
  }

  private filter(options: CaptureOptions): string {
    const filters = captureFilters(options);
    filters.prefixes.push(...MANIFEST_PRUNE_PATHS);
    return JSON.stringify({ ...filters, browser: options.browser });
  }

  private index(id: string, filter: string): Promise<Buffer> {
    return this.exclusive(async () => {
      const key = id + ' ' + filter;
      const cached = this.indexes.get(key);
      if (cached) return cached;
      const manifest = await processExport(this.docker, id, filter);
      this.indexes.set(key, manifest);
      if (this.indexes.size > 4)
        this.indexes.delete(this.indexes.keys().next().value!);
      return manifest;
    });
  }

  async warmBrowser(image: string, options: Pick<CaptureOptions, 'cleanup' | 'extra'>) {
    // Inspect only an existing image. Never pull, start a guest or read a session.
    const base = await this.docker.getImage(image).inspect();
    if (!base.RootFS?.Layers?.length || Object.keys(base.Config.Volumes ?? {}).length)
      throw Error('Unsupported browser base');
    const filter = this.filter(captureOptions.parse({ ...options, browser: true, codec: 'gzip' }));
    await this.index(base.Id, filter);
  }

  async capture(
    source: CaptureSource,
    opt: CaptureOptions,
    dest: string | Writable,
    attempt?: CaptureAttempt,
  ): Promise<CaptureReport> {
    const options = captureOptions.parse(opt);
    const filter = this.filter(options);
    const docker = this.docker;
    let temporary: string | undefined;
    try {
      let baseRef: string, sourceId: string;
      if ('container' in source) {
        const container = docker.getContainer(source.container);
        const info = await container.inspect();
        const labels = info.Config.Labels;
        if (
          labels?.['devic-sandbox.managed'] !== 'true' ||
          labels['devic-sandbox.name'] !== source.container ||
          !validCaptureIsolation(info, options.browser === true)
        )
          throw Error('Unsupported live capture source');
        baseRef = labels['devic-sandbox.diff-baseline'] || info.Image;
        const commit = await docker
          .getContainer(info.Id)
          .commit({ pause: true });
        if (!/^sha256:[0-9a-f]{64}$/.test(commit?.Id))
          throw Error('Missing capture identity');
        sourceId = temporary = commit.Id;
      } else {
        const img = await docker.getImage(source.image).inspect();
        if (
          img.Config.Labels?.['devic-sandbox.snapshot'] !== source.snapshotId ||
          (source.expectedId && source.expectedId !== img.Id)
        )
          throw Error('Stale snapshot source');
        sourceId = img.Id;
        baseRef = source.base;
      }
      const [base, image] = await Promise.all([
        docker.getImage(baseRef).inspect(),
        docker.getImage(sourceId).inspect(),
      ]);
      const layers = base.RootFS?.Layers;
      if (
        !layers?.length ||
        !layers.every((layer, i) => image.RootFS?.Layers?.[i] === layer) ||
        [base, image].some((i) => Object.keys(i.Config.Volumes ?? {}).length)
      )
        throw Error('Unknown base or unsupported volume');
      const manifest = await this.index(base.Id, filter);
      // Await inside the try so the temporary image survives queued work.
      return await this.exclusive(async () => {
        const destStream =
          typeof dest === 'string'
            ? createWriteStream(dest, { flags: 'wx', mode: 0o600 })
            : dest;
        // The stopped export container is prepared before the pipeline is wired.
        destStream.on('error', () => {});
        try {
          const data = await processExport(
            docker,
            sourceId,
            filter,
            manifest,
            destStream,
            options,
            attempt,
          );
          const report = captureReport.parse(JSON.parse(data.toString()));
          if (options.browser && !report.browser) throw Error('Unsupported browser helper');
          return report;
        } finally {
          destStream.destroy();
        }
      });
    } catch (error) {
      if (!options.browser) throw error;
      // Daemon, archive and filesystem messages may contain guest paths.
      const code = (error as NodeJS.ErrnoException)?.code;
      const category = ['EACCES', 'ENOSPC', 'EPIPE', 'ETIMEDOUT'].includes(code ?? '')
        ? code : 'export-failed';
      Logger.error(`Browser capture category=${category}`, 'DockerCapture');
      throw Error(`Browser capture failed (${category})`);
    } finally {
      if (temporary)
        await docker
          .getImage(temporary)
          .remove({ noprune: true })
          .catch(() => undefined);
    }
  }
}
