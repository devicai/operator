import { dockerStdout } from './docker-stdout';
import type {
  BrowserControlRequest,
  BrowserRequest,
  BrowserStreamRequest,
} from '../sandboxes/browser-request';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import Docker from 'dockerode';
import { pipeline } from 'stream/promises';
import { PassThrough, Readable, Transform, Writable } from 'stream';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  unlinkSync,
} from 'fs';
import { dirname, isAbsolute, resolve } from 'path';
import { DockerCapture, hasFilesystemCapture } from './filesystem-capture';
import { CONFIG } from '../config/config.loader';
import { DockerHardeningConfig, ModuleConfig } from '../config/config.types';
import { createFirewall, removeFirewall, sweepFirewalls } from './docker-firewall';
import { isImageAllowed, sanitizeHostPorts } from './admission.util';
import {
  applicationEnv,
  checkApplicationContainer,
  requireApplicationConfig,
  SysboxProfileError,
} from './sysbox-profile';
import {
  buildManifestFindCommand,
  InvalidManifestError,
  diffManifests,
  parseManifest,
} from './sysbox-diff.util';
import {
  CachedImageInfo,
  CommitImageOptions,
  CommittedImageInfo,
  ExecResult,
  ExecStream,
  ExecStreamEvent,
  FsChange,
  ManagedSandboxInfo,
  RuntimeHandle,
  RuntimeProvider,
  RuntimeSandbox,
  RuntimeSandboxConfig,
  RuntimeStatus,
  SandboxAddress,
  ShellCommandTimeoutError,
  ShellRunOptions,
  ShellRunResult,
  ShellRunStream,
  ShellSession,
  ShellUnavailableError,
} from './runtime-provider.interface';
import {
  buildWrappedCommand,
  MarkerProcessor,
  parseStdoutMeta,
} from './shell-protocol';

/**
 * Bridge network name for a per-sandbox isolated network. Used only when the
 * public ingress feature is enabled, so each sandbox has its own L2 segment
 * and cannot reach `app`, `mongo`, `redis`, the frontend or other sandboxes.
 */
const isolatedNetworkName = (sandboxName: string): string =>
  `devic-${sandboxName}`;

/**
 * Naming convention every sandbox container follows (`sandbox-<sandboxId>`,
 * set by SandboxesService and SnapshotsService).
 */
const SANDBOX_CONTAINER_PREFIX = 'sandbox-';

/**
 * Container label naming the image `diff()` must compare against, when that is
 * not the image the container was created from. See RuntimeSandboxConfig.
 */
const BASELINE_IMAGE_LABEL = 'devic-sandbox.diff-baseline';

/** Marks images produced by the snapshot image cache, so eviction can find them. */
const SNAPSHOT_IMAGE_LABEL = 'devic-sandbox.snapshot';

/**
 * Hard ceiling on layers in a snapshot image.
 *
 * Measured on this stack, not taken from Docker's documented 127: under
 * sysbox-runc a container whose image has 71 layers fails to start with an
 * opaque `OCI runtime create failed` while 70 starts fine, and the same images
 * run happily under runc — sysbox's own overlay for id-shifting eats the
 * budget. The failure is silent (the commit succeeds, only the next start
 * breaks), so a committed image at or above this is rejected rather than
 * published. Snapshot images are rebuilt from the base image on every capture,
 * so in practice depth stays at base+1 and this is a backstop, not a limit
 * anyone should reach.
 */
const MAX_IMAGE_LAYERS = 70;

/**
 * Cheap no-op used to prove a freshly-opened shell can actually run something.
 * `:` is a POSIX builtin: no fork, no PATH lookup, no output.
 */
const SHELL_PROBE_COMMAND = ':';

/**
 * Budget for that proof. Opening a shell is a local round-trip through the
 * Docker socket; a container that needs longer than this to echo back a
 * builtin is not one we should hand to a caller.
 */
const SHELL_OPEN_PROBE_TIMEOUT_MS = 15000;

/** Cap on the diagnostics buffer of unexplained stream bytes. */
const DIAGNOSTIC_OUTPUT_LIMIT = 2048;

/**
 * Split `repo:tag` without tripping over a registry host that carries a port
 * (`registry.example.com:5000/devic-snapshot:abc`) — the tag is what follows
 * the LAST colon, and only when no `/` comes after it.
 */
function splitImageRef(ref: string): { repo: string; tag: string } {
  const colon = ref.lastIndexOf(':');
  if (colon === -1 || ref.indexOf('/', colon) !== -1) {
    return { repo: ref, tag: 'latest' };
  }
  return { repo: ref.slice(0, colon), tag: ref.slice(colon + 1) };
}

@Injectable()
export class DockerRuntimeProvider implements RuntimeProvider {
  private readonly logger = new Logger(DockerRuntimeProvider.name);
  private readonly docker: Docker;
  readonly captureFilesystem?: DockerCapture['capture'];
  private readonly runtime: string;
  private readonly defaultNetwork: string;
  private readonly hardening: Required<DockerHardeningConfig>;
  private readonly imagesPolicy: { allowlist: string[]; maxSizeBytes: number };
  /** Repository holding module-built snapshot images; see ensureImage. */
  private readonly snapshotRepository: string;
  private readonly allowHostPortPublishing: boolean;
  /** Per-command shell timeout (ms) handed to each sandbox's persistent shell. */
  private readonly commandTimeoutMs: number;
  /** Resolved `seccomp=<value>` SecurityOpt, or null to use the daemon default. */
  private readonly seccompOpt: string | null;
  /** Whether the daemon supports AppArmor (lazily probed on first create). */
  private apparmorSupported: boolean | null = null;
  private readonly ingressEnabled: boolean;
  private readonly selfContainerId: string | null;
  /**
   * Container-name -> DockerSandbox instance cache. We reuse the same instance
   * across `connect()` / `start()` calls so the persistent shell session it
   * may hold is not torn down between callers (terminal gateway and the
   * agent-facing exec API share one shell per sandbox).
   */
  private readonly sandboxCache = new Map<string, DockerSandbox>();
  /**
   * Per-image baseline filesystem manifest (path→size), used only under
   * sysbox-runc to diff a sandbox against a fresh container of its base image.
   * Built lazily on first full snapshot of an image and reused thereafter.
   */
  private readonly baseManifestCache = new Map<string, Map<string, number>>();
  private readonly baseManifestInFlight = new Map<
    string,
    Promise<Map<string, number>>
  >();

  constructor(@Inject(CONFIG) private readonly config: ModuleConfig) {
    const docker = config.runtime.docker;
    this.docker = new Docker({
      socketPath: docker?.socketPath ?? '/var/run/docker.sock',
    });
    this.runtime = docker?.runtime ?? 'sysbox-runc';
    this.defaultNetwork = docker?.network ?? 'bridge';
    this.hardening = {
      sysboxApplicationMode: docker?.hardening?.sysboxApplicationMode ?? false,
      dropAllCaps: docker?.hardening?.dropAllCaps ?? true,
      noNewPrivileges: docker?.hardening?.noNewPrivileges ?? true,
      readOnlyRootfs: docker?.hardening?.readOnlyRootfs ?? false,
      seccompProfile: docker?.hardening?.seccompProfile ?? 'default',
      apparmorProfile: docker?.hardening?.apparmorProfile ?? 'docker-default',
      runAsUser: docker?.hardening?.runAsUser ?? '',
      pidsLimit: docker?.hardening?.pidsLimit ?? 512,
    };
    if (this.hardening.sysboxApplicationMode) {
      requireApplicationConfig(this.runtime, this.hardening);
    }
    this.imagesPolicy = {
      allowlist: docker?.images?.allowlist ?? [],
      maxSizeBytes: docker?.images?.maxSizeBytes ?? 0,
    };
    this.snapshotRepository =
      config.snapshots?.imageCache?.repository?.trim() || 'devic-snapshot';
    this.allowHostPortPublishing = docker?.allowHostPortPublishing ?? false;
    this.commandTimeoutMs = config.defaults?.commandTimeoutMs ?? 300000;
    this.seccompOpt = this.resolveSeccompOpt(this.hardening.seccompProfile);
    this.ingressEnabled = Boolean(config.ingress?.enabled);
    this.selfContainerId = detectSelfContainerId(this.logger);
    if (!hasFilesystemCapture) return;
    const capture = new DockerCapture(this.docker);
    this.captureFilesystem = capture.capture.bind(capture);
    const browser = config.browser?.image;
    if (browser && process.env.OPERATOR_BROWSER_PREWARM !== '0') {
      const started = Date.now();
      void capture.warmBrowser(browser, {
        cleanup: config.snapshots?.cleanup ?? 'conservative',
        extra: config.snapshots?.excludePaths,
      }).then(
        () => this.logger.log(`Browser base indexed in ${Date.now() - started}ms`),
        () => this.logger.warn('Browser index unavailable. Capture will retry on demand.'),
      );
    }
  }

  /**
   * Resolve the configured seccomp profile into a SecurityOpt value. The Docker
   * Engine API expects the profile's JSON *content* (not a path) in
   * `seccomp=<...>`, so a path is read and inlined here. Returns null for the
   * daemon default (no SecurityOpt added).
   */
  private resolveSeccompOpt(profile: string): string | null {
    const p = (profile ?? 'default').trim();
    if (!p || p === 'default') return null;
    if (p === 'unconfined') return 'seccomp=unconfined';
    try {
      const abs = isAbsolute(p) ? p : resolve(process.cwd(), p);
      const json = readFileSync(abs, 'utf-8');
      JSON.parse(json); // fail fast on a malformed profile
      return `seccomp=${json}`;
    } catch (err) {
      throw new Error(`Could not load configured seccomp profile '${p}'`, { cause: err });
    }
  }

  /**
   * Probe the daemon once for AppArmor support. Applying an AppArmor profile on
   * a host without AppArmor fails the container create, so we detect support up
   * front and skip the profile (with a warning) where it is unavailable.
   */
  private async ensureDaemonInfo(): Promise<void> {
    if (this.apparmorSupported !== null) return;
    try {
      const info = (await this.docker.info()) as { SecurityOptions?: string[] };
      if (
        this.hardening.sysboxApplicationMode &&
        !info.SecurityOptions?.some((o) => /^name=seccomp(,|$)/.test(o))
      ) {
        throw new SysboxProfileError('Sysbox application mode requires daemon seccomp support');
      }
      this.apparmorSupported = (info.SecurityOptions ?? []).some((o) =>
        o.includes('name=apparmor'),
      );
    } catch (err) {
      if (this.hardening.sysboxApplicationMode) throw err;
      this.logger.warn(
        `Could not query daemon security options: ${(err as Error).message}`,
      );
      this.apparmorSupported = false;
    }
    if (this.hardening.sysboxApplicationMode && !this.apparmorSupported) {
      this.apparmorSupported = null;
      throw new SysboxProfileError('Sysbox application mode requires daemon AppArmor support');
    }
    const aa = this.hardening.apparmorProfile?.trim();
    if (aa && aa !== 'unconfined' && !this.apparmorSupported) {
      this.logger.warn(
        `AppArmor profile '${aa}' requested but the daemon does not support ` +
          'AppArmor; sandboxes will run without an explicit AppArmor profile',
      );
    }
  }

  /**
   * Network the sandbox container will be attached to at create time. With
   * ingress enabled, every allow-all sandbox gets its own bridge network so
   * sandboxes are isolated from each other and from the rest of the stack.
   * Without ingress, behaviour matches the previous default (shared bridge).
   */
  private networkFor(cfg: RuntimeSandboxConfig): string {
    if (cfg.networkPolicy === 'deny-all') return 'none';
    if (this.ingressEnabled || this.config.traffic?.egress) return isolatedNetworkName(cfg.name);
    return this.defaultNetwork;
  }

  async create(cfg: RuntimeSandboxConfig, cachedId?: string): Promise<RuntimeSandbox> {
    const restore = cfg.restore;
    const t0 = performance.now();
    await this.ensureDaemonInfo();
    const requested = Object.entries(cfg.env).map(([k, v]) => `${k}=${v}`);
    const env = this.hardening.sysboxApplicationMode
      ? applicationEnv(requested)
      : requested;
    await this.ensureImage(cfg.image, cfg.baselineImage);
    const admitted = this.pinnedId(cfg.image) ?? cfg.image;
    if (cachedId) {
      // Worker-only path. Never pull a supplied cache reference or take one
      // from the wire. Resolve and launch by immutable local image ID.
      const derived = await this.docker.getImage(cachedId).inspect();
      const base = await this.docker.getImage(admitted).inspect();
      const labels = derived.Config?.Labels;
      if (!cfg.allocation || !labels || derived.Id !== cachedId ||
          labels['operator.restore.owner'] !== cfg.allocation.owner ||
          labels['operator.restore.base'] !== base.Id || cfg.browserEnabled)
        throw Error('Invalid worker restore image');
    }
    if (!cfg.allocation) await this.removeIfExists(cfg.name);

    const exposed: Record<string, Record<string, never>> = {};
    const portBindings: Record<
      string,
      Array<{ HostPort: string; HostIp?: string }>
    > = {};
    const filtered = cfg.networkPolicy !== 'deny-all' && this.config.traffic?.egress !== undefined;
    if (cfg.ports && !filtered && cfg.networkPolicy !== 'deny-all') {
      const { ports } = sanitizeHostPorts(cfg.ports, { allow: this.allowHostPortPublishing });
      for (const [hostPort, guestPort] of Object.entries(ports)) {
        const key = `${guestPort}/tcp`;
        exposed[key] = {};
        // Bind to loopback only: host publishing is an opt-in escape hatch and
        // must never expose a sandbox port on all interfaces.
        portBindings[key] = [{ HostPort: String(hostPort), HostIp: '127.0.0.1' }];
      }
    }

    const networkStart = performance.now();
    if (restore) restore.timings.admissionMs = Math.round(networkStart - t0);
    let networkMode = this.networkFor(cfg);
    if (
      (this.ingressEnabled || filtered) &&
      cfg.networkPolicy !== 'deny-all'
    ) {
      await this.ensureIsolatedNetwork(networkMode);
    }

    const securityOpt: string[] = [];
    if (filtered || this.hardening.noNewPrivileges) {
      securityOpt.push('no-new-privileges:true');
    }
    if (this.seccompOpt) {
      securityOpt.push(this.seccompOpt);
    }
    const apparmor = this.hardening.apparmorProfile?.trim();
    if (apparmor && apparmor !== 'unconfined' && this.apparmorSupported) {
      securityOpt.push(`apparmor=${apparmor}`);
    }

    const isolatedBrowser =
      cfg.browserEnabled === true &&
      !!this.config.browser?.image &&
      cfg.image === this.config.browser.image;
    if (isolatedBrowser && !securityOpt.includes('no-new-privileges:true'))
      securityOpt.push('no-new-privileges:true');
    const runAsUser = isolatedBrowser
      ? '1000:18080'
      : this.hardening.runAsUser?.trim();

    if (filtered) {
      try {
        networkMode = await createFirewall(
          this.docker, cfg.name, networkMode, this.config.traffic!,
          this.ingressEnabled ? (cfg.exposedHttpPort ?? this.config.ingress?.defaultUpstreamPort ?? 80) : 0,
        );
      } catch (err) {
        await this.removeIsolatedNetwork(networkMode);
        throw err;
      }
    }
    const createStart = performance.now();
    if (restore) restore.timings.networkMs = Math.round(createStart - networkStart);
    try {
      const container = await this.docker.createContainer({
        name: cfg.name,
        Image: cachedId ?? admitted,
        Env: env,
        WorkingDir: cfg.workdir,
        User: runAsUser || undefined,
        Cmd: ['/bin/sh', '-c', 'sleep infinity'],
        Tty: false,
        ...(!filtered && { ExposedPorts: exposed }),
        HostConfig: {
          Runtime: this.runtime,
          Memory: cfg.memoryMib * 1024 * 1024,
          NanoCpus: cfg.cpus * 1_000_000_000,
          NetworkMode: networkMode,
          ...(!filtered && { PortBindings: portBindings }),
          CapDrop:
            filtered || isolatedBrowser || this.hardening.dropAllCaps ? ['ALL'] : undefined,
          ...(isolatedBrowser && {
            Tmpfs: {
              '/run/devic-browser':
                'rw,nosuid,nodev,noexec,size=128m,mode=0700,uid=18081,gid=18080',
            },
          }),
          ReadonlyRootfs: this.hardening.readOnlyRootfs,
          SecurityOpt: securityOpt.length ? securityOpt : undefined,
          PidsLimit: this.hardening.pidsLimit,
          AutoRemove: false,
        },
        Labels: {
          ...(isolatedBrowser && { 'devic-sandbox.browser': 'isolated-v1' }),
          'devic-sandbox.managed': 'true',
          'devic-sandbox.name': cfg.name,
          ...(cfg.allocation && {
            'devic-sandbox.worker': cfg.allocation.owner,
            'operator.cpus': String(cfg.cpus),
            'operator.memory': String(cfg.memoryMib),
            'operator.disk': String(cfg.allocation.diskMib),
            'operator.port': String(
              cfg.networkPolicy === 'deny-all' ? 0 : cfg.exposedHttpPort,
            ),
          }),
          ...(cfg.baselineImage ? { [BASELINE_IMAGE_LABEL]: this.pinnedId(cfg.baselineImage) ?? cfg.baselineImage } : {}),
        },
      });

      const start = performance.now();
      if (restore) restore.timings.containerMs = Math.round(start - createStart);
      try {
        if (this.hardening.sysboxApplicationMode) {
          checkApplicationContainer(await container.inspect(), this.hardening);
        }
        // The proxy is already running. Attaching it to this private bridge
        // does not publish an ingress route. Wait for both operations even on
        // failure so a late connect cannot race removal of the network.
        const launch = performance.now();
        const connect = restore?.parallelIngress && !filtered && !cfg.browserEnabled &&
          this.ingressEnabled && this.selfContainerId && cfg.networkPolicy !== 'deny-all';
        const startContainer = async () => {
          await container.start();
          if (restore) restore.timings.startMs = Math.round(performance.now() - launch);
        };
        if (connect && restore) {
          const [running, attached] = await Promise.allSettled([
            startContainer(),
            this.connectProxy(cfg.name).then(ok => {
              restore.timings.attachMs = Math.round(performance.now() - launch);
              return ok;
            }),
          ]);
          if (running.status === 'rejected') throw running.reason;
          // A failed early connection will be retried by ordinary publication.
          restore.ingressAttached = attached.status === 'fulfilled' && attached.value;
        } else {
          await startContainer();
        }
      } catch (err) {
        await container.remove({ force: true, v: true }).catch(() => undefined);
        if (!filtered && this.ingressEnabled && cfg.networkPolicy !== 'deny-all') {
          await this.removeIsolatedNetwork(networkMode);
        }
        throw err;
      }

      const sandbox = this.cacheSandbox(cfg.name, container);
      const setupStart = performance.now();
      if (restore && !cachedId && !cfg.browserEnabled && !this.hardening.readOnlyRootfs &&
          isAbsolute(cfg.workdir)) {
        // Docker creates WorkingDir. Only elide the extra exec when Docker
        // confirms the effective user, workdir, and a live, unmounted rootfs.
        const info = await container.inspect();
        if (!info.State.Running) throw new Error('Restore container exited during startup');
        const user = info.Config?.User;
        if ((user === '' || user === '0' || user === '0:0') &&
            info.Config.WorkingDir === cfg.workdir && info.Mounts?.length === 0) {
          sandbox.rootArchive = true;
          restore.timings.setupMs = Math.round(performance.now() - setupStart);
          return sandbox;
        }
      }
      const setup = await sandbox.exec(`mkdir -p ${shellEscape(cfg.workdir)}`);
      if (restore) restore.timings.setupMs = Math.round(performance.now() - setupStart);
      if (cachedId && (setup.code !== 0 || !(await container.inspect()).State.Running)) {
        throw new Error('Cached restore image failed its startup check');
      }
      return sandbox;
    } catch (err) {
      if (filtered) await this.remove(cfg.name);
      throw err;
    }
  }

  /**
   * Return the cached DockerSandbox for `name`, creating one if absent. The
   * cache is keyed on the container name, so reattaching to an existing
   * sandbox after a process restart will produce a fresh instance with no
   * pre-existing shell — that is fine and intended.
   */
  private cacheSandbox(name: string, container: Docker.Container): DockerSandbox {
    const cached = this.sandboxCache.get(name);
    if (cached) return cached;
    const fresh = new DockerSandbox(name, container, {
      runtime: this.runtime,
      commandTimeoutMs: this.commandTimeoutMs,
      sysboxApplicationMode: this.hardening.sysboxApplicationMode,
      getBaseManifest: (image) => this.getBaseManifest(image),
    });
    this.sandboxCache.set(name, fresh);
    return fresh;
  }

  /**
   * Baseline (path→size) manifest of a fresh sysbox container of `image`,
   * cached per image. Used to cancel sysbox's deterministic file injection so a
   * sandbox's diff is exactly the user's changes. Concurrent callers coalesce.
   */
  private async getBaseManifest(image: string): Promise<Map<string, number>> {
    const cached = this.baseManifestCache.get(image);
    if (cached) return cached;
    const inFlight = this.baseManifestInFlight.get(image);
    if (inFlight) return inFlight;
    const build = this.buildBaseManifest(image)
      .then((m) => {
        this.baseManifestCache.set(image, m);
        return m;
      })
      .finally(() => this.baseManifestInFlight.delete(image));
    this.baseManifestInFlight.set(image, build);
    return build;
  }

  /**
   * Run a throwaway sysbox container of `image` and capture its filesystem
   * manifest. Must use the SAME runtime as the sandboxes (so the injected files
   * match) and the SAME find command. A short settle delay lets sysbox finish
   * its internal setup before the walk.
   */
  private async buildBaseManifest(image: string): Promise<Map<string, number>> {
    // GNU find replaces non-ASCII bytes with '?' when stdout is a terminal.
    // The live manifest uses a pipe. Give find the same output mode here,
    // before Docker's TTY collects the log, to preserve identical path bytes.
    const strict = this.hardening.sysboxApplicationMode;
    if (strict) await this.ensureDaemonInfo();
    const cmd = `sleep 8; ${buildManifestFindCommand()} > /tmp/.devic-runtime-manifest && cat /tmp/.devic-runtime-manifest`;
    const container = await this.docker.createContainer({
      Image: this.pinnedId(image) ?? image,
      Entrypoint: ['sh', '-c'],
      Cmd: [cmd],
      Tty: true, // raw stdout, no stream demuxing needed
      ...(strict && { Env: applicationEnv([]) }),
      HostConfig: {
        Runtime: this.runtime,
        AutoRemove: false,
        NetworkMode: 'none',
        CapDrop: ['ALL'],
        SecurityOpt: [
          'no-new-privileges:true',
          ...(strict ? ['apparmor=' + this.hardening.apparmorProfile.trim()] : []),
        ],
        PidsLimit: this.hardening.pidsLimit,
      },
      Labels: {
        'devic-sandbox.managed': 'true',
        'devic-sandbox.baseline': 'true',
      },
    });
    try {
      if (strict) checkApplicationContainer(await container.inspect(), this.hardening);
      await container.start();
      const exit = await container.wait();
      if (exit.StatusCode !== 0) throw new InvalidManifestError('Incomplete base manifest');
      const buf = (await container.logs({
        stdout: true,
        stderr: false,
      })) as unknown as Buffer;
      return parseManifest(buf);
    } finally {
      await container.remove({ force: true }).catch(() => undefined);
    }
  }

  /**
   * Drop the cached sandbox (and any open shell session it owns) for `name`.
   * Idempotent. Called whenever the container is removed or known to be gone.
   */
  private async evictSandbox(name: string): Promise<void> {
    const cached = this.sandboxCache.get(name);
    if (!cached) return;
    this.sandboxCache.delete(name);
    try {
      await cached.disposeShell();
    } catch (err) {
      this.logger.debug(
        `evictSandbox(${name}) shell dispose ignored: ${(err as Error).message}`,
      );
    }
  }

  async get(name: string): Promise<RuntimeHandle | null> {
    const container = this.docker.getContainer(name);
    let info: Docker.ContainerInspectInfo;
    try {
      info = await container.inspect();
    } catch (err: any) {
      if (err.statusCode === 404) return null;
      this.logger.error(`docker inspect ${name} failed: ${err.message}`);
      throw err;
    }

    const checkProfile = async () => {
      if (this.hardening.sysboxApplicationMode) {
        await this.ensureDaemonInfo();
        checkApplicationContainer(info, this.hardening);
      }
    };
    const status = mapStatus(info.State.Status);
    return {
      status,
      connect: async () => {
        await checkProfile();
        return this.cacheSandbox(name, container);
      },
      start: async () => {
        await checkProfile();
        if (info.State.Status !== 'running') {
          await container.start().catch((err: any) => {
            // Already started is fine.
            if (err.statusCode !== 304) throw err;
          });
        }
        return this.cacheSandbox(name, container);
      },
    };
  }

  async remove(name: string): Promise<void> {
    await this.evictSandbox(name);
    try {
      const container = this.docker.getContainer(name);
      await container.remove({ force: true, v: true });
    } catch (err: any) {
      if (err.statusCode !== 404) {
        this.logger.warn(`docker remove ${name} failed: ${err.message}`);
      }
    }
    if (this.config.traffic?.egress) await removeFirewall(this.docker, name);
    if (this.ingressEnabled || this.config.traffic?.egress) {
      await this.removeIsolatedNetwork(isolatedNetworkName(name));
    }
  }

  async attachLocal(name: string): Promise<void> {
    await this.connectProxy(name);
  }

  private async connectProxy(name: string): Promise<boolean> {
    if (!this.ingressEnabled || !this.selfContainerId) return false;
    const networkName = isolatedNetworkName(name);
    try {
      const network = this.docker.getNetwork(networkName);
      await network.connect({ Container: this.selfContainerId });
      this.logger.debug(
        `Connected self container ${this.selfContainerId} to ${networkName}`,
      );
      return true;
    } catch (err: any) {
      if (err.statusCode === 403) return false;
      if (err.statusCode === 404) {
        this.logger.warn(
          `Cannot attach to ${networkName}: network does not exist`,
        );
        return false;
      }
      this.logger.warn(
        `attachLocal(${name}) failed: ${(err as Error).message}`,
      );
      return false;
    }
  }

  async detachLocal(name: string): Promise<void> {
    if (!this.ingressEnabled || !this.selfContainerId) return;
    const networkName = isolatedNetworkName(name);
    try {
      const network = this.docker.getNetwork(networkName);
      await network.disconnect({
        Container: this.selfContainerId,
        Force: true,
      });
    } catch (err: any) {
      if (err.statusCode === 404) return;
      // 403 = not connected; 500 with "is not connected" body — both benign.
      if (err.statusCode === 403) return;
      this.logger.debug(
        `detachLocal(${name}) ignored: ${(err as Error).message}`,
      );
    }
  }

  private async ensureIsolatedNetwork(networkName: string): Promise<void> {
    try {
      await this.docker.getNetwork(networkName).inspect();
      return;
    } catch (err: any) {
      if (err.statusCode !== 404) throw err;
    }
    try {
      await this.docker.createNetwork({
        Name: networkName,
        Driver: 'bridge',
        CheckDuplicate: true,
        Internal: false,
        Labels: {
          'devic-sandbox.managed': 'true',
        },
      });
    } catch (err: any) {
      // Race: another concurrent create() raced us. Tolerate.
      if (err.statusCode === 409) return;
      throw err;
    }
  }

  private async removeIsolatedNetwork(networkName: string): Promise<void> {
    try {
      const network = this.docker.getNetwork(networkName);
      // Make sure no peers (e.g. self container) are still attached, otherwise
      // the network will refuse to be removed.
      if (this.selfContainerId) {
        try {
          await network.disconnect({
            Container: this.selfContainerId,
            Force: true,
          });
        } catch {
          // Either already disconnected (403) or network gone (404). Ignored.
        }
      }
      await network.remove();
    } catch (err: any) {
      if (err.statusCode === 404) return;
      this.logger.debug(
        `removeIsolatedNetwork(${networkName}) ignored: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Grace window shielding a just-created network from the sweeper. `create()`
   * makes the isolated network before it creates and starts the container, so
   * there is a brief moment where the network exists with no sandbox container
   * attached. Without this guard a concurrent stop/expiration sweep could
   * reclaim that network mid-creation.
   */
  private static readonly DEFAULT_NETWORK_SWEEP_GRACE_MS = 60_000;

  /** Overridable from `maintenance.networkSweepGraceMs`. */
  private get networkSweepGraceMs(): number {
    return (
      this.config.maintenance?.networkSweepGraceMs ??
      DockerRuntimeProvider.DEFAULT_NETWORK_SWEEP_GRACE_MS
    );
  }

  async listManaged(options?: {
    withSize?: boolean;
  }): Promise<ManagedSandboxInfo[]> {
    let containers: Docker.ContainerInfo[];
    try {
      containers = await this.docker.listContainers({
        all: true,
        size: options?.withSize ?? false,
        filters: JSON.stringify({ label: ['devic-sandbox.managed=true'] }),
      });
    } catch (err) {
      this.logger.warn(`listManaged failed: ${(err as Error).message}`);
      return [];
    }

    return containers
      .filter((c) => !c.Labels?.['devic-sandbox.baseline'])
      .map((c) => ({
        // Prefer the label: it is what `create` was given, whereas Names
        // carries a leading slash and can hold aliases.
        name:
          c.Labels?.['devic-sandbox.name'] ??
          (c.Names?.[0] ?? '').replace(/^\//, ''),
        createdAtMs: c.Created ? c.Created * 1000 : 0,
        status: c.State ?? 'unknown',
        // SizeRw is the writable layer alone — what the sandbox actually
        // wrote. SizeRootFs would fold in the shared image and read as if
        // every sandbox owned another 1.1 GB of node:24.
        ...(options?.withSize
          ? { sizeRwBytes: (c as any).SizeRw ?? 0 }
          : {}),
      }))
      // Only real sandboxes. The managed label is also worn by short-lived
      // helpers that go through create() under their own name (snapshot
      // sources, integration-test fixtures); those have no sandbox document
      // by design, so a caller reconciling against the database would read
      // them as orphans and destroy work in progress.
      .filter((c) => c.name.startsWith(SANDBOX_CONTAINER_PREFIX));
  }

  // ---------------------------------------------------------------------------
  // Snapshot image cache
  // ---------------------------------------------------------------------------

  async commitImage(
    containerName: string,
    ref: string,
    options?: CommitImageOptions,
  ): Promise<CommittedImageInfo> {
    const { repo, tag } = splitImageRef(ref);
    const container = this.docker.getContainer(containerName);

    await container.commit({
      repo,
      tag,
      // Only sent when the caller opts out: the daemon pauses by default, and
      // spelling that out would flip older daemons that read `pause` as a
      // string rather than leave their default alone.
      ...(options?.pause === false ? { pause: false } : {}),
      // Carry the label set through to the image so eviction can enumerate
      // snapshot images without consulting the database.
      changes: Object.entries(options?.labels ?? {})
        .map(([k, v]) => `LABEL ${k}=${v}`)
        .join('\n') || undefined,
    } as any);

    const info = await this.docker.getImage(ref).inspect();
    const layers = info.RootFS?.Layers?.length ?? 0;

    if (layers >= MAX_IMAGE_LAYERS) {
      // Publishing this would hand out an image that commits fine and then
      // refuses to start. Drop it and let the caller fall back to the tarball.
      await this.docker
        .getImage(ref)
        .remove({ force: true })
        .catch(() => undefined);
      throw new Error(
        `Committed image ${ref} has ${layers} layers, at or over the ${MAX_IMAGE_LAYERS} ` +
          'this runtime can start; discarded',
      );
    }

    return {
      ref,
      id: info.Id,
      uniqueSizeBytes: await this.uniqueImageSize(ref),
      layers,
    };
  }

  /** True for a reference in the repository this module commits snapshots to. */
  private isSnapshotImage(ref: string): boolean {
    return splitImageRef(ref).repo === this.snapshotRepository;
  }

  async imageExists(ref: string, expectedId?: string): Promise<boolean> {
    try {
      const current = await this.docker.getImage(ref).inspect();
      return !expectedId || current.Id === expectedId;
    } catch {
      return false;
    }
  }

  async removeImage(ref: string): Promise<boolean> {
    try {
      await this.docker.getImage(ref).remove({});
      return true;
    } catch (err: any) {
      if (err?.statusCode === 404) return true;
      // 409: a container still references it. Expected while a sandbox
      // restored from this image is alive — the caller retries later.
      this.logger.debug(
        `removeImage ${ref} skipped: ${(err as Error).message}`,
      );
      return false;
    }
  }

  async listSnapshotImages(repository: string): Promise<CachedImageInfo[]> {
    let images: Docker.ImageInfo[];
    try {
      images = await this.docker.listImages({
        // `all` is what surfaces the untagged ones. Committing over an existing
        // tag moves it to the new image and leaves the previous one untagged —
        // still on disk, still labelled, and invisible to a default listing.
        // Those are the bulk of what this cache leaks, so they must be listed.
        all: true,
        filters: JSON.stringify({ label: [`${SNAPSHOT_IMAGE_LABEL}`] }),
      });
    } catch (err) {
      this.logger.warn(`listSnapshotImages failed: ${(err as Error).message}`);
      return [];
    }

    // A container holding an image blocks its removal, so eviction needs to
    // know up front rather than discovering it through a failed delete.
    const inUse = new Set<string>();
    try {
      const containers = await this.docker.listContainers({ all: true });
      for (const c of containers) if (c.ImageID) inUse.add(c.ImageID);
    } catch {
      // Unknown: treat everything as free and let removeImage decide.
    }

    const out: CachedImageInfo[] = [];
    for (const img of images) {
      const tags = (img.RepoTags ?? []).filter((r) => r && r !== '<none>:<none>');

      // No tag left: a newer commit for the same snapshot took it over. The
      // label still says which snapshot it belonged to, and the id is the only
      // way left to address it.
      if (!tags.length) {
        const snapshotId = img.Labels?.[SNAPSHOT_IMAGE_LABEL];
        if (!snapshotId) continue;
        out.push({
          ref: img.Id,
          tag: snapshotId,
          uniqueSizeBytes: await this.uniqueImageSize(img.Id),
          createdAtMs: img.Created ? img.Created * 1000 : 0,
          inUse: inUse.has(img.Id),
          superseded: true,
        });
        continue;
      }

      for (const ref of tags) {
        const { repo, tag } = splitImageRef(ref);
        if (repo !== repository) continue;
        out.push({
          ref,
          id: img.Id,
          tag: img.Labels?.[SNAPSHOT_IMAGE_LABEL] || tag,
          uniqueSizeBytes: await this.uniqueImageSize(ref),
          createdAtMs: img.Created ? img.Created * 1000 : 0,
          inUse: inUse.has(img.Id),
          superseded: false,
        });
      }
    }
    return out;
  }

  /**
   * Bytes this image adds on top of the image it was committed from.
   *
   * Charging the full rootfs would be wrong by an order of magnitude — a
   * snapshot of node:24 inspects as 425 MB here, of which 399 MB is the base
   * every sandbox on the host already pays for regardless of this cache.
   *
   * Computed from the parent chain rather than the daemon's own shared/unique
   * split, because that split cannot be trusted across daemons: for an image
   * whose real delta over its base was 26.2 MB (verified against the tarball
   * that produced it), `/system/df` reported Size 1666101620 and SharedSize
   * 1214038016 — a "unique" 452 MB, seventeen times the truth, and larger than
   * the whole image inspects as. Subtracting the parent's size gave exactly
   * 26217518. A commit always has a parent, so this is the accurate path for
   * every image this cache creates.
   */
  private async uniqueImageSize(ref: string): Promise<number> {
    try {
      const info = (await this.docker.getImage(ref).inspect()) as {
        Size?: number;
        Parent?: string;
      };
      const total = info.Size ?? 0;
      if (!info.Parent) return total;
      const parent = (await this.docker.getImage(info.Parent).inspect()) as {
        Size?: number;
      };
      return Math.max(0, total - (parent.Size ?? 0));
    } catch (err) {
      this.logger.debug(
        `could not size image ${ref}: ${(err as Error).message}`,
      );
      return 0;
    }
  }

  async sweepOrphanedNetworks(): Promise<number> {
    if (this.config.traffic?.egress) await sweepFirewalls(this.docker, this.networkSweepGraceMs);
    if (!this.ingressEnabled && !this.config.traffic?.egress) return 0;

    let summaries: Docker.NetworkInspectInfo[];
    try {
      summaries = await this.docker.listNetworks({
        filters: JSON.stringify({ label: ['devic-sandbox.managed=true'] }),
      });
    } catch (err) {
      this.logger.warn(
        `sweepOrphanedNetworks: list failed: ${(err as Error).message}`,
      );
      return 0;
    }

    let removed = 0;
    for (const summary of summaries) {
      try {
        const network = this.docker.getNetwork(summary.Id);
        const info = await network.inspect();

        // Protect in-flight create(): a network younger than the grace window
        // may still be waiting for its container to be attached.
        const createdMs = info.Created
          ? new Date(info.Created).getTime()
          : 0;
        if (createdMs && Date.now() - createdMs < this.networkSweepGraceMs) {
          continue;
        }

        // Orphaned == no sandbox container attached. The ingress self-container
        // may still be connected from a prior attachLocal(); it does not count
        // as a live tenant, so disconnect it and reclaim the network.
        const attached = Object.keys(info.Containers ?? {});
        const nonSelf = attached.filter((id) => id !== this.selfContainerId);
        if (nonSelf.length > 0) continue;

        if (this.selfContainerId && attached.includes(this.selfContainerId)) {
          await network
            .disconnect({ Container: this.selfContainerId, Force: true })
            .catch(() => undefined);
        }
        await network.remove();
        removed++;
      } catch (err: any) {
        // 404: raced with another remover. 403/409: a container attached
        // between inspect and remove — leave it for the next sweep.
        if (err.statusCode === 404) continue;
        this.logger.debug(
          `sweepOrphanedNetworks: skip ${summary.Name}: ${(err as Error).message}`,
        );
      }
    }

    if (removed > 0) {
      this.logger.log(`Reclaimed ${removed} orphaned managed network(s)`);
    }
    return removed;
  }

  async getAddress(
    name: string,
    internalPort: number,
  ): Promise<SandboxAddress | null> {
    const container = this.docker.getContainer(name);
    let info: Docker.ContainerInspectInfo;
    try {
      info = await container.inspect();
    } catch (err: any) {
      if (err.statusCode === 404) return null;
      throw err;
    }
    if (info.State.Status !== 'running') return null;

    const mode = info.HostConfig?.NetworkMode;
    if (mode?.startsWith('container:')) {
      info = await this.docker.getContainer(mode.slice('container:'.length)).inspect();
      if (info.State.Status !== 'running') return null;
    }
    // Prefer the IP on the configured network, fall back to the first attached
    // network. The proxy reaches the container directly on its bridge IP, so
    // no host port-publishing is required for the ingress feature to work.
    const networks = info.NetworkSettings?.Networks ?? {};
    const preferredName = this.ingressEnabled
      ? isolatedNetworkName(name)
      : this.defaultNetwork;
    const preferred = networks[preferredName];
    const ip =
      preferred?.IPAddress ||
      Object.values(networks)
        .map((n) => n?.IPAddress)
        .find(Boolean);
    if (!ip) return null;
    return { host: ip, port: internalPort };
  }

  private async removeIfExists(name: string): Promise<void> {
    await this.evictSandbox(name);
    try {
      const c = this.docker.getContainer(name);
      await c.inspect();
      await c.remove({ force: true, v: true });
    } catch (err: any) {
      if (err.statusCode === 404) return;
      this.logger.warn(
        `failed to clean up pre-existing container ${name}: ${err.message}`,
      );
    }
  }

  private pinnedId(image: string): string | undefined {
    const pins = this.config.runtime.docker?.images?.pinnedIds;
    return pins && Object.hasOwn(pins, image) ? pins[image] : undefined;
  }

  private async ensureImage(image: string, baseline?: string): Promise<void> {
    // Snapshot images are built by this module, never named by a caller: the
    // repository is fixed in config and only commitImage() writes to it. Their
    // BASE image already passed this check when the snapshot was created, so
    // re-checking would only ask the allowlist about a name it cannot know —
    // rejecting every restore from the image cache. They are also local by
    // construction, so the pull below must not be attempted either.
    //
    // The size cap is skipped for the same reason: it exists to stop a tenant
    // pulling an enormous image from a registry, whereas a snapshot image is
    // just its base plus content that tenant already wrote — content the
    // per-sandbox disk cap governs. Enforcing it here would only make restores
    // from the cache fail while the identical tarball restore succeeded.
    if (this.isSnapshotImage(image)) {
      if (!baseline || !isImageAllowed(baseline, this.imagesPolicy.allowlist)) {
        throw new Error('Snapshot images require an admitted baseline');
      }
      return;
    }

    // Admission backstop: every create/restore/hot-pool path funnels through
    // here, so an unlisted image is rejected before it is ever pulled or run.
    if (!isImageAllowed(image, this.imagesPolicy.allowlist)) {
      throw new Error(
        `Image '${image}' is not permitted by runtime.docker.images.allowlist`,
      );
    }
    // A pin is a pre-provisioning contract. Never pull a moving tag if the
    // worker lacks the reviewed image. Launch by immutable ID after admission.
    const expected = this.pinnedId(image);
    try {
      const local = await this.docker.getImage(image).inspect();
      if (expected && local.Id !== expected)
        throw new Error('Docker base image does not match its pin');
      if (local?.Config?.Labels?.['operator.restore.owner'])
        throw new Error('Worker restore images are private');
      await this.assertImageSize(expected ?? image);
      return;
    } catch (err: any) {
      if (expected || err.statusCode !== 404) throw err;
    }
    this.logger.log(`Pulling image ${image}...`);
    const stream = (await this.docker.pull(image)) as NodeJS.ReadableStream;
    await new Promise<void>((resolve, reject) => {
      this.docker.modem.followProgress(stream, (err) =>
        err ? reject(err) : resolve(),
      );
    });
    await this.assertImageSize(image);
  }

  /**
   * Reject images larger than the configured cap. Non-destructive: the pulled
   * image is left in place (it may be shared by other sandboxes) and only the
   * create is refused. Disabled when maxSizeBytes is 0.
   */
  private async assertImageSize(image: string): Promise<void> {
    const cap = this.imagesPolicy.maxSizeBytes;
    if (!cap || cap <= 0) return;
    let size = 0;
    try {
      const info = await this.docker.getImage(image).inspect();
      size = info.Size ?? 0;
    } catch {
      return; // size unknown — don't block on an inspect hiccup
    }
    if (size > cap) {
      throw new Error(
        `Image '${image}' (${size} bytes) exceeds ` +
          `runtime.docker.images.maxSizeBytes (${cap})`,
      );
    }
  }
}

function mapStatus(s: string): RuntimeStatus {
  if (s === 'running') return 'running';
  if (s === 'created' || s === 'exited' || s === 'paused' || s === 'dead') {
    return 'stopped';
  }
  return 'unknown';
}

function shellEscape(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Best-effort detection of the container the Operator process itself is
 * running in. Used to attach `app` to a sandbox's isolated bridge so the
 * embedded ingress proxy can route to it.
 *
 * Resolution order:
 *   1. `DEVIC_SANDBOX_SELF_CONTAINER` env var (operator override).
 *   2. `/etc/hostname` when its first 12 chars match a Docker short ID.
 *
 * Returns null when neither is available — the proxy then falls back to
 * relying on host-routable bridge IPs (works on bare-metal dev setups).
 */
function detectSelfContainerId(logger: Logger): string | null {
  const envId = process.env.DEVIC_SANDBOX_SELF_CONTAINER;
  if (envId && envId.trim()) return envId.trim();
  try {
    const hostname = readFileSync('/etc/hostname', 'utf-8').trim();
    if (/^[0-9a-f]{12,64}$/i.test(hostname)) return hostname;
  } catch {
    // /etc/hostname unreadable (unusual but harmless on dev hosts).
  }
  logger.debug(
    'Could not detect self container ID; per-sandbox network attach will be skipped',
  );
  return null;
}

/**
 * Provider-supplied context a DockerSandbox needs beyond its own container:
 * the active OCI runtime (so diff() can adapt) and a way to obtain the cached
 * base-image manifest for the sysbox diff path.
 */
interface DockerSandboxContext {
  sysboxApplicationMode: boolean;
  runtime: string;
  /** Default per-command time budget (ms) for this sandbox's persistent shell. */
  commandTimeoutMs: number;
  getBaseManifest(image: string): Promise<Map<string, number>>;
}

class DockerSandbox implements RuntimeSandbox {
  rootArchive?: boolean;
  /**
   * Lazily-opened persistent shell session. Created by openShell() on first
   * call and reused for subsequent ones. Cleared automatically when the shell
   * process exits.
   */
  private shell: DockerShellSession | null = null;
  private shellOpening: Promise<DockerShellSession> | null = null;

  constructor(
    readonly name: string,
    private readonly container: Docker.Container,
    private readonly ctx: DockerSandboxContext,
  ) {}

  async openShell(initialCwd?: string): Promise<ShellSession> {
    if (this.shell && !this.shell.closed) return this.shell;
    // Coalesce concurrent openers.
    if (this.shellOpening) return this.shellOpening;
    this.shellOpening = (async () => {
      const session = await DockerShellSession.open(
        this.container,
        initialCwd,
        this.ctx.commandTimeoutMs,
      );
      session.onClose(() => {
        if (this.shell === session) this.shell = null;
      });
      this.shell = session;
      return session;
    })();
    try {
      return await this.shellOpening;
    } finally {
      this.shellOpening = null;
    }
  }

  /**
   * Tear down the open shell session, if any. Called by the runtime provider
   * when the sandbox is being evicted from cache or removed.
   */
  async disposeShell(): Promise<void> {
    const s = this.shell;
    this.shell = null;
    if (s) await s.close();
  }

  private async browserExecOptions(stream = false) {
    const details = await this.container.inspect();
    if (
      details.Config.Labels?.['devic-sandbox.browser'] !== 'isolated-v1' ||
      details.Config.User !== '1000:18080' ||
      !details.HostConfig.Tmpfs?.['/run/devic-browser']
    )
      throw new Error('ISOLATED_BROWSER_IMAGE_REQUIRED');
    // No executable, environment, filesystem path or UID comes from the caller.
    // Sysbox validates its own settings on exec, before env -i clears the
    // environment for the browser. Only preserve the fixed profile entries.
    const settings = this.ctx.sysboxApplicationMode ? applicationEnv([]) : [];
    const cleanEnv = (details.Config.Env || []).map((pair) =>
      settings.includes(pair) ? pair : pair.split('=', 1)[0] + '=',
    );
    return {
      Env: cleanEnv,
      User: '18081:18080',
      WorkingDir: '/opt/devic-browser',
      Cmd: [
        '/usr/bin/env',
        '-i',
        'PATH=/usr/local/bin:/usr/bin:/bin',
        'HOME=/run/devic-browser',
        '/usr/local/bin/node',
        stream ? '/opt/devic-browser/stream-client.cjs' : '/opt/devic-browser/client.cjs',
      ],
    };
  }

  // Non-root tar extraction creates downloads as the terminal user. Recreate
  // only direct, regular shared files under the isolated browser identity.
  // Never run tar, a shell, or guest-supplied code as that identity.
  async restoreDownloads(names: string[]) {
    if (!Array.isArray(names) || names.length > 1024 || names.some(name =>
      typeof name !== 'string' || !/^[\w. -]{1,255}$/.test(name) || name === '.' || name === '..'))
      throw Error('Invalid browser download list');
    const options = await this.browserExecOptions();
    const input = Buffer.from(JSON.stringify(names.map(name => [
      '/workspace/' + name, '/workspace/.devic-runtime-' + randomUUID(),
    ])));
    const run = async (browser: boolean, body: string) => {
      const code = `
        const fs = require('node:fs'), c = fs.constants;
        for (const [file, tmp] of JSON.parse(fs.readFileSync(0))) {
          ${body}
        }
      `;
      const result = await this.execRaw('', { input, browserOptions: {
        ...options, User: browser ? '18081:18080' : '1000:18080',
        Cmd: ['/usr/bin/env', '-i', '/usr/local/bin/node', '-e', code],
      } });
      if (result.code !== 0) throw Error('Browser download restore failed');
    };
    await run(false, `
      const s = fs.lstatSync(file);
      if (!s.isFile() || s.uid !== 1000 || s.gid !== 18080 ||
          s.nlink !== 1 || (s.mode & 0o7777) !== 0o660) process.exit(1);
      fs.renameSync(file, tmp);
    `);
    await run(true, `
      const src = fs.openSync(tmp, c.O_RDONLY | c.O_NOFOLLOW | c.O_NONBLOCK);
      const s = fs.fstatSync(src);
      if (!s.isFile() || s.uid !== 1000 || s.nlink !== 1) process.exit(1);
      const dst = fs.openSync(file, 'wx', 0o600);
      const buf = Buffer.alloc(65536);
      let n;
      while ((n = fs.readSync(src, buf)) > 0) {
        if (fs.writeSync(dst, buf, 0, n) !== n) process.exit(1);
      }
      fs.fchmodSync(dst, 0o660);
      fs.closeSync(dst);
      fs.closeSync(src);
    `);
    await run(false, 'fs.unlinkSync(tmp);');
  }

  async browserStream(request: BrowserStreamRequest, signal: AbortSignal) {
    const options = await this.browserExecOptions(true);
    const exec = await this.container.exec({
      ...options,
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
    });
    const raw = await exec.start({ hijack: true, stdin: true });
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    stderr.resume();
    const close = () => stdout.destroy();
    raw.once('error', close);
    raw.once('end', () => stdout.end());
    raw.once('close', () => stdout.end());
    stdout.once('close', () => {
      signal.removeEventListener('abort', close);
      // Flush EOF to the helper even if the HTTP consumer paused mid-frame.
      raw.resume();
      raw.end(() => raw.destroy());
    });
    // Docker's demultiplexer does not propagate backpressure on its own.
    stdout.on('pause', () => raw.pause());
    stdout.on('resume', () => raw.resume());
    this.container.modem.demuxStream(raw, stdout, stderr);
    raw.write(JSON.stringify(request) + '\n');
    if (signal.aborted) close();
    else signal.addEventListener('abort', close, { once: true });
    return stdout;
  }

  async browser(request: BrowserRequest | BrowserControlRequest) {
    const result = await this.execRaw('', {
      browserOptions: await this.browserExecOptions(),
      input: Buffer.from(JSON.stringify(request)),
    });
    if (result.code !== 0) throw new Error('BROWSER_NOT_AVAILABLE');
    return JSON.parse(result.stdout.toString('utf8'));
  }

  async exec(command: string): Promise<ExecResult> {
    const { code, stdout, stderr } = await this.execRaw(command);
    return {
      code,
      stdout: stdout.toString('utf-8'),
      stderr: stderr.toString('utf-8'),
    };
  }

  /**
   * One-shot `docker exec` returning RAW stdout/stderr buffers (so binary file
   * reads survive) and, optionally, feeding a buffer to the command's stdin.
   *
   * This is the shared primitive behind exec(), readFile() and writeFile(): by
   * running INSIDE the container's mount namespace it stays coherent with the
   * interactive shell's view of the filesystem — unlike getArchive/putArchive,
   * which write the rootfs from the host and, under sysbox-runc (userns + id
   * shifting), leave the overlay's dentry cache stale (`Stale file handle`
   * ESTALE on later mv/rm) and files owned by `nobody:nogroup`.
   */
  private async execRaw(
    command: string,
    opts: {
      input?: Buffer;
      inputFile?: string;
      transform?: Transform;
      signal?: AbortSignal;
      browserOptions?: Docker.ExecCreateOptions;
    } = {},
  ): Promise<{ code: number; stdout: Buffer; stderr: Buffer }> {
    opts.signal?.throwIfAborted();
    const withStdin = opts.input !== undefined || opts.inputFile !== undefined;
    const exec = await this.container.exec({
      ...(opts.browserOptions || { Cmd: ['/bin/sh', '-c', command] }),
      AttachStdin: withStdin,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
    });

    const stream = await exec.start({ hijack: true, stdin: withStdin });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    const stdoutStream = new PassThrough();
    const stderrStream = new PassThrough();
    stdoutStream.on('data', (c: Buffer) => stdoutChunks.push(c));
    stderrStream.on('data', (c: Buffer) => stderrChunks.push(c));

    const completed = new Promise<void>((resolve, reject) => {
      stream.once('end', resolve);
      stream.once('close', resolve);
      stream.once('error', reject);
    });
    this.container.modem.demuxStream(stream, stdoutStream, stderrStream);
    if (opts.inputFile !== undefined) {
      // Feed the hijacked socket with backpressure, then half-close stdin.
      // Its readable half stays open until the command reports its result.
      // A pipeline may already have half-closed stdin while tar is still
      // running. Keep cancellation attached until Docker closes stdout too.
      const abort = () => stream.destroy(new Error('Restore cancelled'));
      opts.signal?.addEventListener('abort', abort, { once: true });
      try {
        if (opts.signal?.aborted) abort();
        await Promise.all([
          completed,
          opts.transform
            ? pipeline(createReadStream(opts.inputFile), opts.transform, stream)
            : pipeline(createReadStream(opts.inputFile), stream),
        ]);
        opts.signal?.throwIfAborted();
      } finally {
        opts.signal?.removeEventListener('abort', abort);
      }
    } else {
      if (opts.input !== undefined) {
        stream.write(opts.input);
        stream.end();
      }
      await completed;
    }

    const inspect = await exec.inspect();
    const stdout = Buffer.concat(stdoutChunks);
    const stderr = Buffer.concat(stderrChunks);

    // A process the runtime refused to start finishes with no exit code at
    // all: Docker still answers 200, writes the reason into the stream and
    // leaves `ExitCode` null. Reading that as 0 would be worse than a crash —
    // readFile() would hand back the runtime's error text AS THE FILE, and a
    // snapshot would happily store it. Fail loudly instead.
    if (inspect.ExitCode === null) {
      const reason =
        [stderr.toString('utf-8'), stdout.toString('utf-8')]
          .map((s) => s.trim())
          .find(Boolean) ?? 'the runtime did not report an exit code';
      throw new ShellUnavailableError(reason.slice(0, DIAGNOSTIC_OUTPUT_LIMIT));
    }

    return {
      code: inspect.ExitCode ?? 0,
      stdout,
      stderr,
    };
  }

  async diff(): Promise<FsChange[]> {
    // A sandbox restored from a snapshot's derived image was created from
    // `devic-snapshot:<id>`, but its tarball must remain a diff against the
    // ORIGINAL base image. `docker diff` can only compare against the image the
    // container was created from, so whenever a baseline is declared we must go
    // through the manifest walk — under every runtime, not just sysbox.
    // Skipping this would produce a tarball holding only the changes made since
    // the restore; replaying it onto the base image would silently drop
    // everything the snapshot already contained.
    const baseline = await this.declaredBaselineImage();
    // Refusing a helper under the application profile must abort the save.
    if (baseline || this.ctx.sysboxApplicationMode) {
      return this.diffViaBaseManifest(baseline ?? undefined);
    }

    // Under sysbox-runc, `docker diff` is blind to changes in sysbox's
    // internally-mounted system dirs (/usr, /etc, /lib, /var) — it would report
    // only /root, /home and the workdir, silently dropping installed packages
    // and configs. Verified A/B on one daemon: runc reports every change,
    // sysbox reports ~2 of 9. So under sysbox we compute the diff from inside
    // the container (where the fs is fully merged) against a baseline of a fresh
    // sysbox container of the same image. See sysbox-diff.util for the details.
    if (this.ctx.runtime === 'sysbox-runc') {
      try {
        return await this.diffViaBaseManifest();
      } catch (err) {
        // An unavailable manifest walk can use the existing fallback. A
        // corrupt record must never turn into a silently incomplete archive.
        if (err instanceof InvalidManifestError) throw err;
        new Logger(DockerSandbox.name).warn(
          `sysbox manifest diff failed for ${this.name}, falling back to ` +
            `docker diff: ${(err as Error).message}`,
        );
      }
    }

    // Docker returns the changed paths of the container's writable layer
    // relative to its base image. The body is `null` (not `[]`) when nothing
    // changed, so guard for it. Kind: 0=modified, 1=added, 2=deleted.
    const changes = (await this.container.changes()) as
      | Array<{ Path: string; Kind: number }>
      | null;
    if (!changes) return [];
    // Docker's JSON API replaces invalid UTF-8 before we see it. Resolve
    // ambiguous paths from the filesystem, including literal U+FFFD names.
    if (changes.some((c) => c.Path.includes('\uFFFD'))) {
      return this.diffViaBaseManifest();
    }
    return changes.map((c) => ({
      path: c.Path,
      kind: c.Kind === 2 ? 'D' : c.Kind === 1 ? 'A' : 'C',
    }));
  }

  /**
   * sysbox-runc diff: walk the live container's filesystem from inside (exec
   * sees the merged view) and compare against the cached baseline manifest of a
   * fresh container of the same base image. The difference is exactly the user's
   * changes — sysbox's deterministic file injection cancels out.
   */
  /**
   * Image this container's diffs must be computed against, when it differs
   * from the image it was created from. Read from the label written at create
   * time so it survives a process restart — the capture that needs it can
   * happen days after the create that set it.
   */
  private async declaredBaselineImage(): Promise<string | null> {
    try {
      const info = await this.container.inspect();
      return info.Config?.Labels?.[BASELINE_IMAGE_LABEL] || null;
    } catch {
      return null;
    }
  }

  private async diffViaBaseManifest(baselineImage?: string): Promise<FsChange[]> {
    let image = baselineImage;
    if (!image) {
      const info = await this.container.inspect();
      image = info.Config?.Image || info.Image;
    }
    if (!image) throw new Error('could not resolve base image for diff');
    const base = await this.ctx.getBaseManifest(image);
    const out = await this.execRaw(buildManifestFindCommand());
    if (out.code !== 0) throw new InvalidManifestError('Incomplete live manifest');
    const current = parseManifest(out.stdout);
    if (current.size === 0) {
      throw new Error('live manifest walk returned no entries');
    }
    return diffManifests(base, current);
  }

  async execStream(command: string): Promise<ExecStream> {
    const exec = await this.container.exec({
      Cmd: ['/bin/sh', '-c', command],
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
    });
    const raw = await exec.start({ hijack: true, stdin: false });

    const stdoutStream = new PassThrough();
    const stderrStream = new PassThrough();
    this.container.modem.demuxStream(raw, stdoutStream, stderrStream);

    let stopped = false;
    const queue: ExecStreamEvent[] = [];
    let resolveNext: ((v: IteratorResult<ExecStreamEvent>) => void) | null = null;
    let ended = false;

    const push = (evt: ExecStreamEvent) => {
      if (resolveNext) {
        const r = resolveNext;
        resolveNext = null;
        r({ value: evt, done: false });
      } else {
        queue.push(evt);
      }
    };

    const finish = () => {
      ended = true;
      if (resolveNext) {
        const r = resolveNext;
        resolveNext = null;
        r({ value: undefined as any, done: true });
      }
    };

    stdoutStream.on('data', (c: Buffer) =>
      push({ type: 'stdout', data: Buffer.from(c) }),
    );
    stderrStream.on('data', (c: Buffer) =>
      push({ type: 'stderr', data: Buffer.from(c) }),
    );
    raw.on('end', finish);
    raw.on('close', finish);
    raw.on('error', finish);

    const events: AsyncIterable<ExecStreamEvent> = {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<ExecStreamEvent>> {
            if (stopped) return Promise.resolve({ value: undefined as any, done: true });
            if (queue.length > 0) {
              return Promise.resolve({ value: queue.shift()!, done: false });
            }
            if (ended) return Promise.resolve({ value: undefined as any, done: true });
            return new Promise((resolve) => {
              resolveNext = resolve;
            });
          },
        };
      },
    };

    return {
      events,
      stop: async () => {
        stopped = true;
        finish();
        try {
          (raw as any).destroy?.();
        } catch {}
      },
    };
  }

  async readFile(path: string): Promise<Buffer> {
    // Read from INSIDE the container (via exec/`cat`) rather than getArchive so
    // we observe the same filesystem view as the interactive shell — see the
    // note on execRaw for why the host-side archive path is unsafe under sysbox.
    const { code, stdout, stderr } = await this.execRaw(
      `cat -- ${shellEscape(path)}`,
    );
    if (code !== 0) {
      throw new Error(
        `readFile ${path} failed (exit ${code}): ${stderr.toString('utf-8').trim()}`,
      );
    }
    return stdout;
  }

  async writeFile(filePath: string, content: Buffer): Promise<void> {
    // Write from INSIDE the container (via exec, streaming the bytes over the
    // command's stdin into `cat >`) rather than putArchive. `cat > file`
    // truncates/creates the file through the container's own VFS, so the shell
    // sees it immediately, ownership is correct, and there is no out-of-band
    // rootfs mutation to leave the overlay's dentry cache stale (the root cause
    // of `Stale file handle` / phantom files under sysbox-runc).
    const dir = dirname(filePath) || '/';
    const { code, stderr } = await this.execRaw(
      `mkdir -p ${shellEscape(dir)} && cat > ${shellEscape(filePath)}`,
      { input: content },
    );
    if (code !== 0) {
      throw new Error(
        `writeFile ${filePath} failed (exit ${code}): ${stderr.toString('utf-8').trim()}`,
      );
    }
  }

  async captureArchive(command: string, dest: string | Writable, transform?: Transform) {
    const exec = await this.container.exec({
      Cmd: ['/bin/sh', '-c', command], AttachStdout: true, AttachStderr: true, Tty: false,
    });
    const output = await exec.start({ hijack: true, stdin: false });
    const errors: Buffer[] = [];
    const source = dockerStdout(output as Readable, errors);
    const file = typeof dest === 'string'
      ? createWriteStream(dest, { mode: 0o600 }) : dest;
    try {
      if (transform) await pipeline(source, transform, file);
      else await pipeline(source, file);
      const result = await exec.inspect();
      if (result.ExitCode !== 0) throw new Error('Archive capture failed: ' + Buffer.concat(errors).toString());
    } finally {
      (output as Readable).destroy();
    }
  }

  async extractArchive(command: string, src: string, transform?: Transform, signal?: AbortSignal) {
    const { code, stderr } = await this.execRaw(command, { inputFile: src, transform, signal });
    if (code !== 0) throw new Error('Archive extraction failed: ' + stderr.toString().slice(0, 4096));
  }

  async copyToHost(guestPath: string, hostPath: string): Promise<void> {
    // Read from INSIDE the container (exec + `cat`) rather than getArchive, for
    // the same reason readFile/writeFile do — but this path failed in a louder
    // way, so it is worth spelling out.
    //
    // getArchive serves the file from the host's own overlay mount of the
    // container rootfs. Under sysbox-runc the container has its OWN overlay
    // mount over the same upperdir (userns + id-shifted), and the two views
    // diverge: whatever the container writes lands in the upperdir with a
    // shifted uid, while the host's mount keeps serving the lower layer and
    // never looks at the upper for that directory's children.
    //
    // It bites exactly one case, and bites it every time: a sandbox restored
    // from a snapshot's cached image, whose workdir comes from a layer created
    // by `docker commit`. There, `docker exec ls /workspace` lists the file the
    // capture just wrote while `docker cp <c>:/workspace` returns an EMPTY
    // directory — so every save of an image-restored snapshot died with
    // `404 ... Could not find the file /workspace/.devic-runtime-snapshot-*`
    // even though the tarball was sitting right there, intact.
    //
    // `cat` runs in the container's mount namespace, so it sees the same
    // filesystem the shell does, under every runtime. Streamed to disk rather
    // than buffered: these are snapshot tarballs, hundreds of MB.
    const dir = dirname(hostPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    await this.execToFile(`cat -- ${shellEscape(guestPath)}`, hostPath, {
      label: `copyToHost ${guestPath}`,
    });
  }

  /**
   * Run a command in the container and stream its stdout straight into
   * `hostPath`. Companion to execRaw for payloads too big to hold in memory:
   * stderr is still buffered (it is small and only used for the error message),
   * but stdout never materializes as a Buffer.
   *
   * On a non-zero exit the partial file is removed, so a failure can never be
   * mistaken for a short-but-valid artifact by the caller.
   */
  private async execToFile(
    command: string,
    hostPath: string,
    opts: { label: string },
  ): Promise<void> {
    const exec = await this.container.exec({
      Cmd: ['/bin/sh', '-c', command],
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
    });
    const stream = await exec.start({ hijack: true, stdin: false });

    const stdoutStream = new PassThrough();
    const stderrStream = new PassThrough();
    const stderrChunks: Buffer[] = [];
    stderrStream.on('data', (c: Buffer) => stderrChunks.push(c));

    const out = createWriteStream(hostPath);
    const written = new Promise<void>((res, rej) => {
      out.on('finish', () => res());
      out.on('error', rej);
    });
    stdoutStream.on('error', (err) => out.destroy(err as Error));
    try {
      // Observe the destination immediately, while Docker is still streaming.
      // Waiting for the source first leaves EACCES/ENOSPC rejections unhandled
      // and can terminate Operator instead of reporting a failed snapshot save.
      await Promise.all([
        written,
        new Promise<void>((resolve, reject) => {
          const done = () => {
            // Docker demux writes to its sinks but never ends them.
            stdoutStream.end();
            stderrStream.end();
            resolve();
          };
          stream.once('end', done);
          stream.once('close', done);
          stream.once('error', reject);
          stdoutStream.pipe(out);
          this.container.modem.demuxStream(stream, stdoutStream, stderrStream);
        }),
      ]);

      const inspect = await exec.inspect();
      const code = inspect.ExitCode ?? 0;
      if (code !== 0) {
        throw new Error(
          `${opts.label} failed (exit ${code}): ` +
            Buffer.concat(stderrChunks).toString('utf-8').trim(),
        );
      }
    } catch (err) {
      (stream as Readable).destroy?.();
      stdoutStream.destroy();
      stderrStream.destroy();
      out.destroy();
      try {
        unlinkSync(hostPath);
      } catch {}
      throw err;
    }
  }

  async copyFromHost(hostPath: string, guestPath: string, signal?: AbortSignal): Promise<void> {
    // Sysbox exposes a different mount namespace to Docker's archive API.
    // Stage and rename as the terminal user, publishing only a complete file.
    const { mode, size } = statSync(hostPath);
    const dir = shellEscape(dirname(guestPath));
    const dest = shellEscape(guestPath);
    const command = [
      'set -e',
      `mkdir -p ${dir}`,
      `tmp=$(mktemp ${dir}/.devic-runtime-upload-XXXXXX)`,
      `trap 'rm -f "$tmp"' EXIT`,
      'cat > "$tmp"',
      `[ "$(wc -c < "$tmp")" -eq ${size} ]`,
      `chmod ${(mode & 0o777).toString(8)} "$tmp"`,
      `[ ! -d ${dest} ] && mv -f "$tmp" ${dest}`,
    ].join('\n');
    const { code, stderr } = await this.execRaw(command, { inputFile: hostPath, signal });
    if (code !== 0) {
      throw new Error(
        `copyFromHost ${guestPath} failed (exit ${code}): ${stderr.toString('utf8').trim()}`,
      );
    }
  }

  async detach(): Promise<void> {
    // Best-effort: tear the shell session down before stopping the container
    // so we surface a clean close error rather than a half-broken stream.
    await this.disposeShell().catch(() => undefined);
    try {
      await this.container.stop({ t: 10 });
    } catch (err: any) {
      if (err.statusCode === 304 || err.statusCode === 404) return;
      throw err;
    }
  }
}

/**
 * Persistent shell session backed by a long-lived `docker exec /bin/sh` with
 * stdin/stdout/stderr attached (Tty=false). Each `run()` writes a wrapped
 * command into the same shell, so `export`, `cd`, shell functions, etc.
 * persist across calls — agents observe a stable environment between tool
 * invocations and human operators in the terminal see the same.
 *
 * End-of-command detection uses per-call UUID markers emitted on both stdout
 * (with `:CODE:CWD\n` metadata) and stderr (bare `\n`). Output bytes prior to
 * each marker are forwarded to the caller verbatim; the marker line itself is
 * stripped. We base64-encode the user command to feed it into the shell so
 * arbitrary content (quotes, newlines, the marker string, $-substitutions)
 * cannot break the wrapper.
 */
class DockerShellSession implements ShellSession {
  private readonly stdoutSink = new PassThrough();
  private readonly stderrSink = new PassThrough();
  private queue: Promise<unknown> = Promise.resolve();
  private _closed = false;
  private readonly closeListeners: Array<() => void> = [];
  /** Currently-active per-command processors (null when idle between calls). */
  private currentStdout: MarkerProcessor | null = null;
  private currentStderr: MarkerProcessor | null = null;
  /**
   * What the stream said before the session was declared usable, plus anything
   * that arrives later while no command owns the processors. Normally empty:
   * the shell only speaks when spoken to. It is NOT empty when the runtime
   * refuses the exec — Docker answers 200 and writes the failure into the
   * hijacked stream itself — so this is the only place that text exists, and
   * it can arrive before or after we write the probe. Kept small; it is
   * diagnostics, not output.
   */
  private diagnosticOutput = '';
  /** Set once the session has proved it can run a command. */
  private opened = false;
  /** Why the session ended, when we know. Feeds ShellUnavailableError. */
  private closeReason: string | null = null;

  private constructor(
    private readonly exec: Docker.Exec,
    private readonly stream: NodeJS.ReadWriteStream,
    container: Docker.Container,
    /** Default per-command time budget (ms); 0 disables. */
    private readonly defaultTimeoutMs: number = 0,
  ) {
    container.modem.demuxStream(stream, this.stdoutSink, this.stderrSink);

    this.stdoutSink.on('data', (c: Buffer) => {
      this.recordDiagnostic(c, this.currentStdout !== null);
      this.currentStdout?.feed(c);
    });
    this.stderrSink.on('data', (c: Buffer) => {
      this.recordDiagnostic(c, this.currentStderr !== null);
      this.currentStderr?.feed(c);
    });

    const onEnd = (err?: Error) => this.markClosed(err);
    stream.once('end', () => onEnd());
    stream.once('close', () => onEnd());
    stream.once('error', (err: Error) => onEnd(err));
  }

  /**
   * Spawn a `/bin/sh` inside the container with stdin attached. The shell
   * stays running until `close()` is called or the user runs `exit`.
   */
  static async open(
    container: Docker.Container,
    initialCwd?: string,
    defaultTimeoutMs = 0,
  ): Promise<DockerShellSession> {
    const exec = await container.exec({
      Cmd: ['/bin/sh'],
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
    });
    const stream = (await exec.start({
      hijack: true,
      stdin: true,
    })) as unknown as NodeJS.ReadWriteStream;
    const session = new DockerShellSession(
      exec,
      stream,
      container,
      defaultTimeoutMs,
    );

    // Probe the session before handing it out. Docker's exec API answers 200
    // even when the OCI runtime refuses to start the process — the failure
    // arrives as bytes on the hijacked stream, which then closes. Without this
    // round-trip the caller gets a session that is already dead and reads as
    // "the shell was reset mid-command", hiding the real cause (and inviting a
    // retry loop against a container that will never run anything again).
    //
    // `cd` doubles as the probe when a cwd was requested: a missing directory
    // is a non-zero exit, not a failure to open, and stays as best-effort.
    const probe = initialCwd?.trim()
      ? `cd ${shellEscape(initialCwd)}`
      : SHELL_PROBE_COMMAND;
    try {
      await session.run(probe, { timeoutMs: SHELL_OPEN_PROBE_TIMEOUT_MS });
    } catch (err) {
      if (session.closed) {
        throw new ShellUnavailableError(
          session.failureReason ?? (err as Error).message,
        );
      }
      // Session is alive; the probe itself failed (e.g. `cd` into a path the
      // caller made up). Same best-effort semantics as before.
    }
    session.markOpened();
    return session;
  }

  get closed(): boolean {
    return this._closed;
  }

  onClose(listener: () => void): void {
    if (this._closed) {
      queueMicrotask(listener);
      return;
    }
    this.closeListeners.push(listener);
  }

  /**
   * Keep at most `DIAGNOSTIC_OUTPUT_LIMIT` chars of what the stream says while
   * the session is still unproven, and of any off-command chatter afterwards.
   */
  private recordDiagnostic(chunk: Buffer, claimedByCommand: boolean): void {
    // Once the session is proven, a running command's own output is output,
    // not diagnostics.
    if (this.opened && claimedByCommand) return;
    if (this.diagnosticOutput.length >= DIAGNOSTIC_OUTPUT_LIMIT) return;
    this.diagnosticOutput = (
      this.diagnosticOutput + chunk.toString('utf-8')
    ).slice(0, DIAGNOSTIC_OUTPUT_LIMIT);
  }

  /**
   * Declare the session usable and forget the probe's own traffic, so a later
   * failure is not explained with a stale end-of-command marker.
   */
  private markOpened(): void {
    this.opened = true;
    this.diagnosticOutput = '';
  }

  /**
   * Best explanation available for why this session is unusable: what the
   * runtime wrote into the stream, or the stream's own error.
   */
  get failureReason(): string | null {
    const noise = this.diagnosticOutput.trim();
    if (noise) return noise;
    return this.closeReason;
  }

  private markClosed(err?: Error): void {
    if (this._closed) return;
    this._closed = true;
    if (err && !this.closeReason) this.closeReason = err.message;
    // Abort any in-flight processors.
    this.currentStdout?.abort(err);
    this.currentStderr?.abort(err);
    this.currentStdout = null;
    this.currentStderr = null;
    for (const l of this.closeListeners.splice(0)) {
      try {
        l();
      } catch {
        // Listener errors must not poison the close path.
      }
    }
  }

  async run(command: string, opts?: ShellRunOptions): Promise<ShellRunResult> {
    const s = await this.runStream(command, opts);
    // `events` and `done` settle from the same source; if the iterator rejects
    // (e.g. a timeout) the for-await below throws before we await `done`, so
    // observe `done` up front to avoid an unhandled rejection.
    s.done.catch(() => undefined);
    let stdout = '';
    let stderr = '';
    for await (const evt of s.events) {
      if (evt.type === 'stdout') stdout += evt.data.toString('utf-8');
      else stderr += evt.data.toString('utf-8');
    }
    const { code, cwd } = await s.done;
    return { code, cwd, stdout, stderr };
  }

  async runStream(
    command: string,
    opts?: ShellRunOptions,
  ): Promise<ShellRunStream> {
    if (this._closed) {
      throw new Error('Shell session is closed');
    }

    // Serialize: each command waits for the previous one to fully complete.
    const previous = this.queue;
    let releaseLock!: () => void;
    const lock = new Promise<void>((res) => {
      releaseLock = res;
    });
    this.queue = lock;

    // Event plumbing + completion are wired up BEFORE we wait for our turn so
    // the per-command timeout can bound the queue wait, not just execution. A
    // command stuck behind a wedged one must be able to time out on its own
    // budget instead of waiting out the wedged command's full budget.
    const queue: ExecStreamEvent[] = [];
    let pendingResolve:
      | ((v: IteratorResult<ExecStreamEvent>) => void)
      | null = null;
    let streamDone = false;
    let streamError: Error | null = null;

    const pushEvent = (evt: ExecStreamEvent) => {
      if (pendingResolve) {
        const r = pendingResolve;
        pendingResolve = null;
        r({ value: evt, done: false });
      } else {
        queue.push(evt);
      }
    };

    const finishIterable = () => {
      if (streamDone) return;
      streamDone = true;
      if (pendingResolve) {
        const r = pendingResolve;
        pendingResolve = null;
        r({ value: undefined as any, done: true });
      }
    };

    let stdoutMeta: string | null = null;
    let stderrMeta: string | null = null;
    let resolveDone!: (v: { code: number; cwd: string }) => void;
    let rejectDone!: (err: Error) => void;
    const donePromise = new Promise<{ code: number; cwd: string }>(
      (res, rej) => {
        resolveDone = res;
        rejectDone = rej;
      },
    );

    // `settled` makes completion/failure idempotent — the timeout, a stream
    // close, and the end markers all race to finish the command exactly once.
    // `sent` tracks whether this command reached the head of the queue and owns
    // the shared `currentStdout/currentStderr` processors: a command still
    // queued behind a wedged one must not null out the head command's
    // processors when it times out (that would stop close() from aborting it).
    let settled = false;
    let sent = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    const clearTimer = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
    };

    const tryComplete = () => {
      if (settled) return;
      if (stdoutMeta === null || stderrMeta === null) return;
      settled = true;
      // stdoutMeta has the form ":CODE:CWD"; stderrMeta is the bare line (empty).
      const parsed = parseStdoutMeta(stdoutMeta);
      clearTimer();
      finishIterable();
      if (sent) {
        this.currentStdout = null;
        this.currentStderr = null;
      }
      releaseLock();
      if (!parsed) {
        rejectDone(
          new Error(`shell: malformed end-of-command marker: ${stdoutMeta}`),
        );
        return;
      }
      resolveDone(parsed);
    };

    const failWith = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimer();
      streamError = err;
      finishIterable();
      if (sent) {
        this.currentStdout = null;
        this.currentStderr = null;
      }
      releaseLock();
      rejectDone(err);
    };

    // Arm the per-command timeout up front so it bounds queue wait + execution.
    // A command that never emits its end marker (an interactive prompt waiting
    // on stdin, a foreground server, a hung build) would otherwise wedge this
    // shared, serialized shell forever — making every later command (over REST
    // or the WebSocket terminal) hang too. A per-call override of 0 disables it
    // even when a session default is set.
    const timeoutMs = opts?.timeoutMs ?? this.defaultTimeoutMs;
    if (timeoutMs && timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        // Abort this command and tear down the (possibly wedged) shell so
        // neither this caller nor anything queued behind it waits longer.
        // markClosed() fires onClose, which clears the provider's cached
        // session so the next openShell() spins up a clean one. A stuck
        // foreground process is left orphaned inside the resource-capped,
        // TTL-bounded container.
        failWith(new ShellCommandTimeoutError(timeoutMs));
        void this.close();
      }, timeoutMs);
    }

    const events: AsyncIterable<ExecStreamEvent> = {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<ExecStreamEvent>> {
            if (queue.length > 0) {
              return Promise.resolve({ value: queue.shift()!, done: false });
            }
            if (streamError) return Promise.reject(streamError);
            if (streamDone) {
              return Promise.resolve({ value: undefined as any, done: true });
            }
            return new Promise((resolve) => {
              pendingResolve = resolve;
            });
          },
        };
      },
    };

    // Wait for our turn. If we timed out (or the session died) while queued,
    // the command is never sent — surface the already-settled done/events.
    await previous.catch(() => undefined);
    if (settled) {
      return { events, done: donePromise };
    }
    if (this._closed) {
      failWith(new Error('Shell session is closed'));
      return { events, done: donePromise };
    }

    const uuid = randomUUID().replace(/-/g, '');
    const marker = `__DEVIC_END_${uuid}__`;
    const wrapped = buildWrappedCommand(command, marker, opts);

    this.currentStdout = new MarkerProcessor(
      marker,
      (chunk) =>
        pushEvent({ type: 'stdout', data: Buffer.from(chunk) }),
      (meta) => {
        stdoutMeta = meta;
        tryComplete();
      },
      failWith,
    );
    this.currentStderr = new MarkerProcessor(
      marker,
      (chunk) =>
        pushEvent({ type: 'stderr', data: Buffer.from(chunk) }),
      (meta) => {
        stderrMeta = meta;
        tryComplete();
      },
      failWith,
    );
    // From here on this command owns the shared processors.
    sent = true;

    // Send the wrapped command into the shell. We append a newline so the
    // shell parses the last statement.
    try {
      const ok = (this.stream as any).write(wrapped + '\n');
      if (ok === false) {
        await new Promise<void>((res) =>
          (this.stream as any).once('drain', res),
        );
      }
    } catch (err) {
      failWith(err as Error);
    }

    return { events, done: donePromise };
  }

  async close(): Promise<void> {
    if (this._closed) return;
    try {
      (this.stream as any).end?.();
    } catch {
      // ignored — markClosed runs from the stream's `end` / `close` event.
    }
    try {
      (this.stream as any).destroy?.();
    } catch {
      // ignored
    }
    this.markClosed();
  }
}
