import { createInterface } from 'node:readline';
import { createReadStream, createWriteStream } from 'node:fs';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { CaptureAttempt, Fingerprint, measureBlob, verifyBlob } from './volume';
import { Link } from './wire';
import {
  ExecResult,
  ExecStream,
  FsChange,
  RuntimeSandbox,
  ShellCommandTimeoutError,
  ShellRunOptions,
  ShellRunResult,
  ShellSession,
} from '../runtime/runtime-provider.interface';

export class RemoteBox implements RuntimeSandbox {
  constructor(
    private readonly link: Link,
    readonly name: string,
    readonly restoreMode?: 'hit' | 'stage',
    private readonly refresh?: () => Promise<void>,
  ) {}
  rootArchive?: boolean;
  directRestore?: RuntimeSandbox['directRestore'];
  applyDirect?: RuntimeSandbox['applyDirect'];
  extractionMs?: number;
  async finishRestore() {
    const result = await this.link.rpc<{
      built: boolean;
      commitMs: number;
      createMs: number;
    }>('finish-restore', { name: this.name });
    await this.refresh?.();
    return result;
  }
  exec(command: string) {
    return this.link.rpc<ExecResult>('exec', { name: this.name, command });
  }
  async restoreDownloads(names: string[]) {
    await this.link.rpc('restore-downloads', { name: this.name, names });
  }
  diff() {
    return this.link.rpc<FsChange[]>('diff', { name: this.name });
  }
  async detach() {
    await this.link.rpc('detach', { name: this.name });
    await this.refresh?.();
  }
  async readFile(path: string) {
    const source = await this.link.receive('download', {
      name: this.name,
      path,
    });
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const b of source) {
      if ((total += b.length) > 100 * 1024 * 1024)
        throw Error('Use streaming download');
      chunks.push(b);
    }
    return Buffer.concat(chunks);
  }
  async writeFile(path: string, content: Buffer) {
    await this.link.upload(
      'upload',
      { name: this.name, path },
      Readable.from([content]),
    );
  }
  async copyFromHost(src: string, path: string) {
    await this.link.upload(
      'upload',
      { name: this.name, path },
      createReadStream(src),
    );
  }
  async copyToHost(path: string, dest: string) {
    await this.link.download(
      'download',
      { name: this.name, path },
      createWriteStream(dest, { mode: 0o600 }),
    );
  }
  async captureArchive(
    command: string,
    dest: string | Writable,
    transform?: Transform,
    attempt: CaptureAttempt = { id: randomUUID() },
  ) {
    let expected!: Fingerprint;
    try {
      const source = await this.link.receive(
        'capture',
        {
          name: this.name,
          command,
          saveId: attempt.id,
          captureVersion: 2,
        },
        (h) => {
          const size = Number(h['operator-capture-size']);
          const sha256 = h['operator-capture-sha256'];
          if (
            h['operator-capture-version'] !== '2' ||
            h['operator-save-id'] !== attempt.id ||
            !Number.isSafeInteger(size) ||
            size <= 0 ||
            h['operator-capture-size'] !== String(size) ||
            typeof sha256 !== 'string' ||
            !/^[a-f0-9]{64}$/.test(sha256)
          )
            throw Error('Invalid capture manifest');
          expected = { size, sha256 };
        },
      );
      const file =
        typeof dest === 'string'
          ? createWriteStream(dest, { flags: 'wx', mode: 0o600 })
          : dest;
      let opened = false;
      file.once('open', () => {
        opened = true;
      });
      // With zstd the worker sends an uncompressed tar. Verify it first.
      const meter = transform ? measureBlob() : undefined;
      try {
        if (transform && meter)
          await pipeline(
            source,
            verifyBlob(expected),
            transform,
            meter.stream,
            file,
          );
        else await pipeline(source, verifyBlob(expected), file);
        if (source.aborted || source.rstCode !== 0)
          throw Error('Capture interrupted');
        attempt.stored = meter ? meter.result() : expected;
      } catch (err) {
        if (opened && typeof dest === 'string')
          await rm(dest, { force: true }).catch(() => undefined);
        throw err;
      }
    } catch (err) {
      if (typeof dest !== 'string') dest.destroy();
      transform?.destroy();
      throw err;
    }
  }
  async extractArchive(command: string, src: string, transform?: Transform) {
    const file = createReadStream(src);
    const done = transform ? pipeline(file, transform) : Promise.resolve();
    const [, result] = await Promise.all([
      done,
      this.link.upload<{ extractionMs: number } | null>(
        'extract',
        { name: this.name, command },
        transform ?? file,
      ),
    ]);
    this.extractionMs = result?.extractionMs;
  }
  browser(request: Parameters<NonNullable<RuntimeSandbox['browser']>>[0]) {
    return this.link.rpc<Record<string, any>>('browser', {
      name: this.name,
      request,
    });
  }
  async browserStream(
    request: Parameters<NonNullable<RuntimeSandbox['browserStream']>>[0],
    signal: AbortSignal,
  ) {
    const input = await this.link.receive('browser-stream', {
      name: this.name,
      request,
    });
    const close = () => input.destroy();
    if (signal.aborted) close();
    else signal.addEventListener('abort', close, { once: true });
    input.once('close', () => signal.removeEventListener('abort', close));
    return input;
  }
  async openShell(cwd?: string): Promise<ShellSession> {
    const { link, name } = this;
    const run = async (command: string, options?: ShellRunOptions) => {
      const r = await link.rpc<ShellRunResult | { timedOut: number }>('shell', {
        name,
        command,
        options,
        cwd,
      });
      if ('timedOut' in r) throw new ShellCommandTimeoutError(r.timedOut);
      return r;
    };
    return {
      run,
      closed: false,
      close: async () => {},
      runStream: (command, options) =>
        this.stream('shell-stream', command, cwd, options),
    };
  }
  private async stream(
    op: string,
    command: string,
    cwd?: string,
    options?: ShellRunOptions,
  ) {
    const source = await this.link.receive(op, {
      name: this.name,
      command,
      cwd,
      options,
    });
    const lines = createInterface({ input: source });
    let resolve!: (value: { code: number; cwd: string }) => void;
    let reject!: (err: Error) => void;
    const promise = new Promise<{ code: number; cwd: string }>((ok, fail) => {
      resolve = ok;
      reject = fail;
    });
    promise.catch(() => {});
    source.once('error', reject);
    const events = (async function* () {
      try {
        for await (const line of lines) {
          const msg = JSON.parse(line);
          if (msg.done) {
            resolve(msg.done);
            return;
          }
          if (msg.type !== 'stdout' && msg.type !== 'stderr')
            throw Error('Invalid event');
          yield {
            type: msg.type as 'stdout' | 'stderr',
            data: Buffer.from(msg.data, 'base64'),
          };
        }
      } finally {
        source.close();
        reject(Error('Stream interrupted'));
      }
    })();
    return {
      events,
      done: promise,
      stop: async () => {
        source.close();
      },
    };
  }
  async execStream(command: string): Promise<ExecStream> {
    return this.stream('exec-stream', command);
  }
}
