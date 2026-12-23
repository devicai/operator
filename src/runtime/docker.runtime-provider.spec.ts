import { Duplex, PassThrough } from 'stream';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Test, TestingModule } from '@nestjs/testing';
import { CONFIG } from '../config/config.loader';
import { ModuleConfig } from '../config/config.types';
import { DockerRuntimeProvider } from './docker.runtime-provider';
import { InvalidManifestError } from './sysbox-diff.util';

const createContainer = jest.fn();
const getContainer = jest.fn();
const getImage = jest.fn();
const pull = jest.fn();
const followProgress = jest.fn();
const info = jest.fn();
const getNetwork = jest.fn();
const listNetworks = jest.fn();
const listContainers = jest.fn();

jest.mock('dockerode', () => {
  return jest.fn().mockImplementation(() => ({
    createContainer,
    getContainer,
    getImage,
    pull,
    info,
    getNetwork,
    listNetworks,
    listContainers,
    modem: { followProgress },
  }));
});

function buildConfig(overrides?: Partial<ModuleConfig['runtime']>): ModuleConfig {
  return {
    server: { port: 3200, basePath: '/api/v1' },
    database: { provider: 'mongodb', uri: 'mongodb://localhost/test' },
    redis: { url: 'redis://localhost' },
    defaults: {
      defaultImage: 'node:24',
      defaultCpus: 1,
      defaultMemoryMib: 256,
      defaultTtlSeconds: 1800,
      maxTtlSeconds: 7200,
      ttlCheckIntervalMs: 30000,
    },
    runtime: {
      type: 'docker',
      docker: {
        socketPath: '/var/run/docker.sock',
        runtime: 'sysbox-runc',
        network: 'bridge',
        hardening: {
          dropAllCaps: true,
          noNewPrivileges: true,
          readOnlyRootfs: false,
          seccompProfile: 'default',
          pidsLimit: 512,
        },
      },
      ...overrides,
    } as ModuleConfig['runtime'],
    mcp: { enabled: true },
    extensions: { properties: [] },
    auth: { enabled: false, strategy: 'none' },
    logging: { level: 'info', format: 'json' },
  };
}

async function buildProvider(config: ModuleConfig = buildConfig()) {
  const moduleRef: TestingModule = await Test.createTestingModule({
    providers: [
      DockerRuntimeProvider,
      { provide: CONFIG, useValue: config },
    ],
  }).compile();
  return moduleRef.get(DockerRuntimeProvider);
}

function fakeContainer(overrides?: Partial<{
  inspectResult: any;
  inspectError: any;
  startError: any;
}>) {
  const start = jest.fn().mockResolvedValue(undefined);
  const remove = jest.fn().mockResolvedValue(undefined);
  const inspect = overrides?.inspectError
    ? jest.fn().mockRejectedValue(overrides.inspectError)
    : jest.fn().mockResolvedValue(
        overrides?.inspectResult ?? {
          State: { Status: 'running' },
        },
      );
  return { start, remove, inspect };
}

describe('DockerRuntimeProvider', () => {
  beforeEach(() => {
    createContainer.mockReset();
    getContainer.mockReset();
    getImage.mockReset();
    pull.mockReset();
    followProgress.mockReset();
    info.mockReset();
    getNetwork.mockReset();
    listNetworks.mockReset();
    // Default: daemon reports no AppArmor support, so the explicit profile is
    // skipped unless a test opts in.
    info.mockResolvedValue({ SecurityOptions: ['name=seccomp'] });
  });

  describe('create', () => {
    it('launches a pinned base by ID and rejects an absent or moved tag without pulling', async () => {
      const id = 'sha256:' + 'a'.repeat(64);
      const config = buildConfig();
      config.runtime.docker!.images = { pinnedIds: { 'node:24': id } };
      const provider = await buildProvider(config);
      const inspect = jest.fn().mockResolvedValueOnce({ Id: id })
        .mockResolvedValueOnce({ Id: 'different' })
        .mockRejectedValueOnce(Object.assign(new Error('missing'), { statusCode: 404 }));
      getImage.mockReturnValue({ inspect });
      getContainer.mockReturnValue({ inspect: jest.fn().mockRejectedValue({ statusCode: 404 }) });
      createContainer.mockRejectedValueOnce(new Error('admitted'));
      const cfg = { name: 'test', image: 'node:24', workdir: '/workspace', cpus: 1, memoryMib: 256, env: {} };
      await expect(provider.create(cfg)).rejects.toThrow('admitted');
      expect(createContainer.mock.calls[0][0].Image).toBe(id);
      await expect(provider.create(cfg)).rejects.toThrow('match its pin');
      await expect(provider.create(cfg)).rejects.toThrow('missing');
      expect(createContainer).toHaveBeenCalledTimes(1);
      expect(pull).not.toHaveBeenCalled();
    });

    it('applies hardening defaults to the HostConfig', async () => {
      getImage.mockReturnValue({ inspect: jest.fn().mockResolvedValue({}) });
      const fake = fakeContainer();
      // We capture the create call and short-circuit start + workdir-mkdir exec.
      fake.start.mockResolvedValue(undefined);
      const execStart = jest.fn().mockResolvedValue({
        on: (event: string, cb: any) => {
          if (event === 'end') setImmediate(cb);
          if (event === 'close') setImmediate(cb);
        },
        once: (event: string, cb: any) => {
          if (event === 'end') setImmediate(cb);
          if (event === 'close') setImmediate(cb);
        },
      });
      const containerWithExec: any = {
        ...fake,
        exec: jest.fn().mockResolvedValue({
          start: execStart,
          inspect: jest.fn().mockResolvedValue({ ExitCode: 0 }),
        }),
        modem: { demuxStream: jest.fn() },
      };
      createContainer.mockResolvedValue(containerWithExec);
      getContainer.mockReturnValue({ inspect: jest.fn().mockRejectedValue({ statusCode: 404 }) });

      const config = buildConfig();
      config.runtime.docker!.allowHostPortPublishing = true;
      const provider = await buildProvider(config);
      await provider.create({
        name: 'sandbox-abc',
        image: 'node:24',
        workdir: '/workspace',
        cpus: 2,
        memoryMib: 1024,
        env: { FOO: 'bar' },
        ports: { '8080': 3000 },
      });

      const opts = createContainer.mock.calls[0][0];
      expect(opts.name).toBe('sandbox-abc');
      expect(opts.HostConfig.Runtime).toBe('sysbox-runc');
      expect(opts.HostConfig.Memory).toBe(1024 * 1024 * 1024);
      expect(opts.HostConfig.NanoCpus).toBe(2_000_000_000);
      expect(opts.HostConfig.NetworkMode).toBe('bridge');
      expect(opts.HostConfig.PortBindings).toEqual({
        '3000/tcp': [{ HostPort: '8080', HostIp: '127.0.0.1' }],
      });
      expect(opts.HostConfig.CapDrop).toEqual(['ALL']);
      expect(opts.HostConfig.SecurityOpt).toContain('no-new-privileges:true');
      expect(opts.HostConfig.PidsLimit).toBe(512);
      expect(opts.HostConfig.ReadonlyRootfs).toBe(false);
      expect(opts.Env).toEqual(['FOO=bar']);
    });

    it('translates networkPolicy=deny-all to NetworkMode=none', async () => {
      getImage.mockReturnValue({ inspect: jest.fn().mockResolvedValue({}) });
      const fake = fakeContainer();
      const containerWithExec: any = {
        ...fake,
        exec: jest.fn().mockResolvedValue({
          start: jest.fn().mockResolvedValue({
            on: (e: string, cb: any) => {
              if (e === 'end' || e === 'close') setImmediate(cb);
            },
            once: (e: string, cb: any) => {
              if (e === 'end' || e === 'close') setImmediate(cb);
            },
          }),
          inspect: jest.fn().mockResolvedValue({ ExitCode: 0 }),
        }),
        modem: { demuxStream: jest.fn() },
      };
      createContainer.mockResolvedValue(containerWithExec);
      getContainer.mockReturnValue({ inspect: jest.fn().mockRejectedValue({ statusCode: 404 }) });

      const provider = await buildProvider();
      await provider.create({
        name: 'sandbox-net',
        image: 'node:24',
        workdir: '/workspace',
        cpus: 1,
        memoryMib: 256,
        env: {},
        networkPolicy: 'deny-all',
      });

      expect(createContainer.mock.calls[0][0].HostConfig.NetworkMode).toBe('none');
    });

    function execableContainer(exitCode = 0) {
      const fake = fakeContainer();
      return {
        ...fake,
        exec: jest.fn().mockResolvedValue({
          start: jest.fn().mockResolvedValue({
            on: (e: string, cb: any) => {
              if (e === 'end' || e === 'close') setImmediate(cb);
            },
            once: (e: string, cb: any) => {
              if (e === 'end' || e === 'close') setImmediate(cb);
            },
          }),
          inspect: jest.fn().mockResolvedValue({ ExitCode: exitCode }),
        }),
        modem: { demuxStream: jest.fn() },
      } as any;
    }

    describe('Sysbox application mode', () => {
      const request = {
        name: 'sandbox-profile',
        image: 'node:24',
        cpus: 1,
        memoryMib: 256,
        workdir: '/workspace',
        env: { APP_ENV: 'test' },
      };
      const config = () => {
        const c = buildConfig();
        c.runtime.docker!.hardening!.sysboxApplicationMode = true;
        return c;
      };

      beforeEach(() => {
        info.mockResolvedValue({
          SecurityOptions: ['name=seccomp,profile=builtin', 'name=apparmor'],
        });
        getImage.mockReturnValue({ inspect: jest.fn().mockResolvedValue({}) });
        getContainer.mockReturnValue({
          inspect: jest.fn().mockRejectedValue({ statusCode: 404 }),
        });
      });

      function emulateDocker(extraEnv: string[] = []) {
        const container = execableContainer();
        const inspect = jest.fn().mockImplementation(async () => {
          const opts = createContainer.mock.calls[0][0];
          return {
            Config: { Env: [...opts.Env, ...extraEnv] },
            HostConfig: { Privileged: false, ...opts.HostConfig },
            State: { Status: 'exited' },
          };
        });
        container.inspect = inspect;
        createContainer.mockResolvedValue(container);
        return container;
      }

      function emulateRestore(user = '', mounts: unknown[] = []) {
        const container = emulateDocker();
        container.inspect.mockImplementation(async () => {
          const opts = createContainer.mock.calls[0][0];
          return {
            Config: { ...opts, User: user },
            HostConfig: { Privileged: false, ...opts.HostConfig },
            State: { Running: true },
            Mounts: mounts,
          };
        });
        return container;
      }

      it.each([
        ['', [], true],
        ['0:0', [], true],
        ['1000:1000', [], false],
        ['node', [], false],
        ['0', [{}], false],
      ] as const)('checks the effective restore user %s and mounts %j', async (user, mounts, fast) => {
        const container = emulateRestore(user, [...mounts]);
        const provider = await buildProvider(config());
        const restore = { timings: {} };
        const box = await provider.create({ ...request, restore });
        expect(!!box.rootArchive).toBe(fast);
        expect(container.exec).toHaveBeenCalledTimes(fast ? 0 : 1);
        expect(restore.timings).toMatchObject({
          setupMs: expect.any(Number), startMs: expect.any(Number),
        });
      });

      it('overlaps only the private bridge attachment, after profile checks', async () => {
        const container = emulateRestore();
        const provider = await buildProvider(config());
        Object.assign(provider, { ingressEnabled: true, selfContainerId: 'proxy' });
        let release!: () => void;
        const starting = new Promise<void>(resolve => { release = resolve; });
        container.start.mockReturnValue(starting);
        const connect = jest.fn(async () => {
          expect(container.inspect).toHaveBeenCalled();
          expect(container.start).toHaveBeenCalled();
          release();
        });
        getNetwork.mockReturnValue({ inspect: jest.fn(), connect });
        const restore = { timings: {}, parallelIngress: true };
        await provider.create({ ...request, restore });
        expect(connect).toHaveBeenCalledWith({ Container: 'proxy' });
        expect(restore).toMatchObject({ ingressAttached: true });
      });

      it('never connects a private proxy before a rejected profile or with deny-all', async () => {
        const provider = await buildProvider(config());
        Object.assign(provider, { ingressEnabled: true, selfContainerId: 'proxy' });
        const connect = jest.fn();
        getNetwork.mockReturnValue({ inspect: jest.fn(), connect, disconnect: jest.fn(), remove: jest.fn() });
        const restore = { timings: {}, parallelIngress: true };
        emulateDocker(['SYSBOX_X=1']);
        await expect(provider.create({ ...request, restore })).rejects.toThrow('application profile');
        emulateRestore();
        await provider.create({ ...request, restore, networkPolicy: 'deny-all' });
        expect(connect).not.toHaveBeenCalled();
      });

      it('sets the runtime policy before launching a sandbox', async () => {
        const container = emulateDocker();
        await (await buildProvider(config())).create(request);
        expect(container.start).toHaveBeenCalledTimes(1);
        expect(createContainer.mock.calls[0][0].Env).toEqual([
          'APP_ENV=test',
          'SYSBOX_SYSCONT_MODE=FALSE',
          'SYSBOX_HONOR_CAPS=TRUE',
          'SYSBOX_ALLOW_TRUSTED_XATTR=FALSE',
        ]);
      });

      it.each([false, true])(
        'keeps the fixed runtime settings until env -i for browser exec (stream=%s)',
        async (stream) => {
          const container = emulateDocker();
          const provider = await buildProvider(config());
          const sandbox = await provider.create(request);
          const { Env, HostConfig } = createContainer.mock.calls[0][0];
          container.inspect.mockResolvedValue({
            Config: {
              Env,
              User: '1000:18080',
              Labels: { 'devic-sandbox.browser': 'isolated-v1' },
            },
            HostConfig: { ...HostConfig, Tmpfs: { '/run/devic-browser': 'rw' } },
          });
          const options = await (sandbox as any).browserExecOptions(stream);
          expect(options.Env).toEqual([
            'APP_ENV=',
            'SYSBOX_SYSCONT_MODE=FALSE',
            'SYSBOX_HONOR_CAPS=TRUE',
            'SYSBOX_ALLOW_TRUSTED_XATTR=FALSE',
          ]);
          expect(options.Cmd.slice(0, 2)).toEqual(['/usr/bin/env', '-i']);
          expect(options.Cmd.join(' ')).not.toContain('APP_ENV');
          expect(options.Cmd.join(' ')).not.toContain('SYSBOX_');
        },
      );

      it('applies the same policy to offline baseline helpers', async () => {
        const helper = emulateDocker();
        const container = helper;
        container.wait = jest.fn().mockResolvedValue({ StatusCode: 0 });
        container.logs = jest.fn().mockResolvedValue(Buffer.alloc(0));
        const provider = await buildProvider(config());
        await (provider as any).getBaseManifest('node:24');
        expect(createContainer.mock.calls[0][0].HostConfig).toMatchObject({
          Runtime: 'sysbox-runc',
          NetworkMode: 'none',
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges:true', 'apparmor=docker-default'],
          PidsLimit: 512,
        });
        expect(helper.remove).toHaveBeenCalled();
      });

      it('rejects caller-supplied runtime settings before container operations', async () => {
        const provider = await buildProvider(config());
        await expect(
          provider.create({ ...request, env: { SYSBOX_SETTING: 'private' } }),
        ).rejects.toThrow('reserved');
        expect(getImage).not.toHaveBeenCalled();
        expect(getContainer).not.toHaveBeenCalled();
        expect(createContainer).not.toHaveBeenCalled();
      });

      it.each(['node:24', 'devic-snapshot:profile-test'])(
        'discards %s containers with inherited runtime settings before start',
        async (image) => {
          const container = emulateDocker(['SYSBOX_UNKNOWN=private']);
          const provider = await buildProvider(config());
          const baselineImage = image === request.image ? undefined : request.image;
          await expect(
            provider.create({ ...request, image, baselineImage }),
          ).rejects.toThrow('does not match the Sysbox application profile');
          expect(container.start).not.toHaveBeenCalled();
          expect(container.remove).toHaveBeenCalledWith({ force: true, v: true });
        },
      );

      it('requires a compatible runtime and security options', async () => {
        const wrongRuntime = config();
        wrongRuntime.runtime.docker!.runtime = 'runc';
        await expect(buildProvider(wrongRuntime)).rejects.toThrow('sysbox-runc');
        const wrongCaps = config();
        wrongCaps.runtime.docker!.hardening!.dropAllCaps = false;
        await expect(buildProvider(wrongCaps)).rejects.toThrow('dropAllCaps');
        const provider = await buildProvider(config());
        info.mockResolvedValueOnce({ SecurityOptions: ['name=apparmor'] });
        await expect(provider.create(request)).rejects.toThrow('seccomp');
        info.mockResolvedValue({ SecurityOptions: ['name=seccomp'] });
        for (let attempt = 0; attempt < 2; attempt++) {
          await expect(provider.create(request)).rejects.toThrow('AppArmor');
        }
        expect(createContainer).not.toHaveBeenCalled();
      });

      it('blocks starting and connecting to legacy containers without removing them', async () => {
        const legacy = fakeContainer({
          inspectResult: { State: { Status: 'exited' }, Config: { Env: [] } },
        });
        getContainer.mockReturnValue(legacy);
        const handle = await (await buildProvider(config())).get(request.name);
        await expect(handle!.start()).rejects.toThrow('application profile');
        await expect(handle!.connect()).rejects.toThrow('application profile');
        expect(legacy.start).not.toHaveBeenCalled();
        expect(legacy.remove).not.toHaveBeenCalled();
      });
    });

    it.each([
      [1, true, false],
      [0, false, false],
      [0, true, true],
    ] as const)('checks cached startup with exit=%i running=%s', async (code, running, ok) => {
      const owner = 'test-owner';
      const labels = { 'operator.restore.owner': owner, 'operator.restore.base': 'base' };
      getImage.mockImplementation((id) => ({
        inspect: async () => id === 'cached'
          ? { Id: 'cached', Config: { Labels: labels } }
          : { Id: 'base' },
      }));
      const container = execableContainer(code);
      container.inspect.mockResolvedValue({ State: { Running: running } });
      createContainer.mockResolvedValue(container);
      const provider = await buildProvider();
      const result = provider.create({
        name: 'cached-boot', image: 'node:24', workdir: '/workspace',
        cpus: 1, memoryMib: 384, env: {}, ports: {},
        allocation: { owner, diskMib: 512 },
      }, 'cached');
      if (ok) await expect(result).resolves.toBeDefined();
      else await expect(result).rejects.toThrow('startup check');
    });

    it('respects hardening.readOnlyRootfs and inlines a seccomp profile file', async () => {
      getImage.mockReturnValue({ inspect: jest.fn().mockResolvedValue({}) });
      createContainer.mockResolvedValue(execableContainer());
      getContainer.mockReturnValue({ inspect: jest.fn().mockRejectedValue({ statusCode: 404 }) });

      // The Docker API expects the profile's JSON content (not a path), so the
      // provider reads the file and inlines it.
      const dir = mkdtempSync(join(tmpdir(), 'seccomp-'));
      const profilePath = join(dir, 'sec.json');
      const profileJson = '{"defaultAction":"SCMP_ACT_ERRNO"}';
      writeFileSync(profilePath, profileJson);

      const provider = await buildProvider(
        buildConfig({
          type: 'docker',
          docker: {
            runtime: 'runc',
            network: 'bridge',
            hardening: {
              dropAllCaps: false,
              noNewPrivileges: true,
              readOnlyRootfs: true,
              seccompProfile: profilePath,
              pidsLimit: 1024,
            },
          },
        }),
      );

      await provider.create({
        name: 'sandbox-h',
        image: 'node:24',
        workdir: '/workspace',
        cpus: 1,
        memoryMib: 256,
        env: {},
      });

      const opts = createContainer.mock.calls[0][0];
      expect(opts.HostConfig.Runtime).toBe('runc');
      expect(opts.HostConfig.CapDrop).toBeUndefined();
      expect(opts.HostConfig.ReadonlyRootfs).toBe(true);
      expect(opts.HostConfig.SecurityOpt).toContain('no-new-privileges:true');
      expect(opts.HostConfig.SecurityOpt).toContain(`seccomp=${profileJson}`);
      expect(opts.HostConfig.PidsLimit).toBe(1024);
    });

    it('applies an AppArmor profile and runAsUser when supported', async () => {
      getImage.mockReturnValue({ inspect: jest.fn().mockResolvedValue({}) });
      createContainer.mockResolvedValue(execableContainer());
      getContainer.mockReturnValue({ inspect: jest.fn().mockRejectedValue({ statusCode: 404 }) });
      info.mockResolvedValue({ SecurityOptions: ['name=seccomp', 'name=apparmor'] });

      const provider = await buildProvider(
        buildConfig({
          type: 'docker',
          docker: {
            runtime: 'sysbox-runc',
            network: 'bridge',
            hardening: {
              dropAllCaps: true,
              noNewPrivileges: true,
              readOnlyRootfs: false,
              seccompProfile: 'default',
              apparmorProfile: 'docker-default',
              runAsUser: '1000:1000',
              pidsLimit: 512,
            },
          },
        }),
      );

      await provider.create({
        name: 'sandbox-aa',
        image: 'node:24',
        workdir: '/workspace',
        cpus: 1,
        memoryMib: 256,
        env: {},
      });

      const opts = createContainer.mock.calls[0][0];
      expect(opts.User).toBe('1000:1000');
      expect(opts.HostConfig.SecurityOpt).toContain('apparmor=docker-default');
    });

    it('skips the AppArmor profile when the daemon does not support it', async () => {
      getImage.mockReturnValue({ inspect: jest.fn().mockResolvedValue({}) });
      createContainer.mockResolvedValue(execableContainer());
      getContainer.mockReturnValue({ inspect: jest.fn().mockRejectedValue({ statusCode: 404 }) });
      info.mockResolvedValue({ SecurityOptions: ['name=seccomp'] });

      const provider = await buildProvider();
      await provider.create({
        name: 'sandbox-noaa',
        image: 'node:24',
        workdir: '/workspace',
        cpus: 1,
        memoryMib: 256,
        env: {},
      });

      const opts = createContainer.mock.calls[0][0];
      expect(
        (opts.HostConfig.SecurityOpt ?? []).some((o: string) =>
          o.startsWith('apparmor='),
        ),
      ).toBe(false);
    });

    it('rejects an image outside the allowlist', async () => {
      const provider = await buildProvider(
        buildConfig({
          type: 'docker',
          docker: {
            runtime: 'runc',
            network: 'bridge',
            images: { allowlist: ['node', 'debian'] },
          },
        }),
      );

      await expect(
        provider.create({
          name: 'sandbox-bad',
          image: 'eviluser/miner:latest',
          workdir: '/workspace',
          cpus: 1,
          memoryMib: 256,
          env: {},
        }),
      ).rejects.toThrow(/not permitted/);
      expect(createContainer).not.toHaveBeenCalled();
    });

    it('pulls the image when it is missing locally', async () => {
      getImage.mockReturnValue({
        inspect: jest.fn().mockRejectedValue({ statusCode: 404 }),
      });
      pull.mockResolvedValue('progress-stream');
      followProgress.mockImplementation((_stream: any, cb: any) => cb(null));

      const fake = fakeContainer();
      const containerWithExec: any = {
        ...fake,
        exec: jest.fn().mockResolvedValue({
          start: jest.fn().mockResolvedValue({
            on: (e: string, cb: any) => {
              if (e === 'end' || e === 'close') setImmediate(cb);
            },
            once: (e: string, cb: any) => {
              if (e === 'end' || e === 'close') setImmediate(cb);
            },
          }),
          inspect: jest.fn().mockResolvedValue({ ExitCode: 0 }),
        }),
        modem: { demuxStream: jest.fn() },
      };
      createContainer.mockResolvedValue(containerWithExec);
      getContainer.mockReturnValue({ inspect: jest.fn().mockRejectedValue({ statusCode: 404 }) });

      const provider = await buildProvider();
      await provider.create({
        name: 'sandbox-pull',
        image: 'python:3.12',
        workdir: '/workspace',
        cpus: 1,
        memoryMib: 256,
        env: {},
      });

      expect(pull).toHaveBeenCalledWith('python:3.12');
      expect(followProgress).toHaveBeenCalled();
    });
  });

  describe('get', () => {
    it('returns null when the container does not exist (404)', async () => {
      const inspectErr: any = new Error('not found');
      inspectErr.statusCode = 404;
      getContainer.mockReturnValue({
        inspect: jest.fn().mockRejectedValue(inspectErr),
      });

      const provider = await buildProvider();
      expect(await provider.get('missing')).toBeNull();
    });

    it('returns a handle with status running for a running container', async () => {
      getContainer.mockReturnValue({
        inspect: jest.fn().mockResolvedValue({ State: { Status: 'running' } }),
      });

      const provider = await buildProvider();
      const handle = await provider.get('alive');
      expect(handle?.status).toBe('running');
    });

    it('maps exited/created/paused/dead to stopped', async () => {
      const states = ['exited', 'created', 'paused', 'dead'];
      for (const state of states) {
        getContainer.mockReturnValueOnce({
          inspect: jest.fn().mockResolvedValue({ State: { Status: state } }),
        });
        const provider = await buildProvider();
        const handle = await provider.get(`box-${state}`);
        expect(handle?.status).toBe('stopped');
      }
    });
  });

  describe('diff', () => {
    // runtime=runc → diff() uses `docker diff` (container.changes()) directly.
    const runcCfg = () =>
      buildConfig({
        type: 'docker',
        docker: { runtime: 'runc', network: 'bridge' },
      });

    it('maps docker changes Kind to A/C/D (runc)', async () => {
      const changes = jest.fn().mockResolvedValue([
        { Path: '/usr/local/bin/cowsay', Kind: 1 }, // added
        { Path: '/etc/profile', Kind: 0 }, // modified
        { Path: '/workspace/old.txt', Kind: 2 }, // deleted
      ]);
      getContainer.mockReturnValue({
        inspect: jest.fn().mockResolvedValue({ State: { Status: 'running' } }),
        changes,
      });

      const provider = await buildProvider(runcCfg());
      const handle = await provider.get('box');
      const sandbox = await handle!.connect();
      const result = await sandbox.diff();

      expect(result).toEqual([
        { path: '/usr/local/bin/cowsay', kind: 'A' },
        { path: '/etc/profile', kind: 'C' },
        { path: '/workspace/old.txt', kind: 'D' },
      ]);
    });

    it('returns an empty array when docker reports no changes (null body, runc)', async () => {
      getContainer.mockReturnValue({
        inspect: jest.fn().mockResolvedValue({ State: { Status: 'running' } }),
        changes: jest.fn().mockResolvedValue(null),
      });

      const provider = await buildProvider(runcCfg());
      const handle = await provider.get('box');
      const sandbox = await handle!.connect();
      expect(await sandbox.diff()).toEqual([]);
    });

    it('resolves ambiguous Docker JSON names from raw bytes', async () => {
      getContainer.mockReturnValue({
        inspect: jest.fn().mockResolvedValue({ State: { Status: 'running' } }),
        changes: jest.fn().mockResolvedValue([{ Path: '/x\uFFFD', Kind: 1 }]),
      });
      const provider = await buildProvider(runcCfg());
      const sandbox = await (await provider.get('box'))!.connect();
      const resolved = [{ path: '/x\uFFFD', pathBase64: 'L3j/', kind: 'A' }];
      jest.spyOn(sandbox as any, 'diffViaBaseManifest').mockResolvedValue(resolved);
      expect(await sandbox.diff()).toEqual(resolved);
    });

    it('does not silently fall back after a malformed manifest', async () => {
      const changes = jest.fn().mockResolvedValue([]);
      getContainer.mockReturnValue({
        inspect: jest.fn().mockResolvedValue({ State: { Status: 'running' } }),
        changes,
      });
      const provider = await buildProvider();
      const sandbox = await (await provider.get('box'))!.connect();
      jest.spyOn(sandbox as any, 'diffViaBaseManifest')
        .mockRejectedValue(new InvalidManifestError('Truncated filesystem manifest'));
      await expect(sandbox.diff()).rejects.toThrow('Truncated filesystem manifest');
      expect(changes).not.toHaveBeenCalled();
    });

    it('falls back to docker diff under sysbox when the manifest walk fails', async () => {
      // inspect lacks Config.Image → diffViaBaseManifest throws → fallback to
      // container.changes(). Proves the sysbox branch is guarded and never
      // fails a snapshot over the diff strategy.
      const changes = jest
        .fn()
        .mockResolvedValue([{ Path: '/root/x', Kind: 1 }]);
      getContainer.mockReturnValue({
        inspect: jest.fn().mockResolvedValue({ State: { Status: 'running' } }),
        changes,
      });

      const provider = await buildProvider(); // default runtime = sysbox-runc
      const handle = await provider.get('box');
      const sandbox = await handle!.connect();
      expect(await sandbox.diff()).toEqual([{ path: '/root/x', kind: 'A' }]);
      expect(changes).toHaveBeenCalled();
    });
  });

  describe('openShell', () => {
    /**
     * Stand up a provider whose `container.exec` produces a fake bidirectional
     * stream we can drive from the test. The first exec call (the workdir
     * mkdir performed during `create`) gets a fast-completing one-shot; the
     * second one (the persistent shell) wires up to the harness streams.
     */
    async function buildShellHarness(
      opts: { answerProbes?: boolean } = {},
    ) {
      const answerProbes = opts.answerProbes ?? true;
      getImage.mockReturnValue({ inspect: jest.fn().mockResolvedValue({}) });

      // First exec: workdir mkdir. Completes instantly.
      const mkdirExec = {
        start: jest.fn().mockResolvedValue({
          on: (e: string, cb: any) => {
            if (e === 'end' || e === 'close') setImmediate(cb);
          },
          once: (e: string, cb: any) => {
            if (e === 'end' || e === 'close') setImmediate(cb);
          },
        }),
        inspect: jest.fn().mockResolvedValue({ ExitCode: 0 }),
      };

      // Second exec: persistent shell. The duplex stream captures stdin
      // writes from the harness's POV, and the demuxStream mock wires our
      // sinks to it so the test can synthesize stdout/stderr.
      const shellStdin: Buffer[] = [];
      let stdoutSink: PassThrough | undefined;
      let stderrSink: PassThrough | undefined;

      /**
       * openShell() proves the session is alive before returning it, by
       * running a probe (`:`, or the initial `cd`) and waiting for its end
       * marker. A real shell answers; this harness must too, or every session
       * would open "dead" and the tests below would never get a shell.
       *
       * The probe's traffic is then wiped from `shellStdin` so each test still
       * sees only the command it issued itself.
       */
      const answerProbe = (chunk: Buffer): boolean => {
        const text = chunk.toString('utf-8');
        const payload = text.match(/printf '%s' '([A-Za-z0-9+/=]+)'/);
        const marker = text.match(/__DEVIC_END_[0-9a-f]+__/);
        if (!payload || !marker) return false;
        const command = Buffer.from(payload[1], 'base64').toString('utf-8');
        if (!answerProbes) return false;
        if (command !== ':' && !command.startsWith('cd ')) return false;
        setImmediate(() => {
          stdoutSink?.write(Buffer.from(`${marker[0]}:0:/workspace\n`));
          stderrSink?.write(Buffer.from(`${marker[0]}\n`));
          shellStdin.length = 0;
        });
        return true;
      };

      // Listeners the session registers on the exec stream, so a test can
      // play the daemon and end (or fault) the stream under it.
      const streamListeners = new Map<string, Array<(arg?: any) => void>>();
      const shellStream: any = {
        write: jest.fn((chunk: any) => {
          const buf = Buffer.from(chunk);
          shellStdin.push(buf);
          answerProbe(buf);
          return true;
        }),
        end: jest.fn(),
        destroy: jest.fn(),
        once: jest.fn((event: string, cb: (arg?: any) => void) => {
          const list = streamListeners.get(event) ?? [];
          list.push(cb);
          streamListeners.set(event, list);
        }),
        on: jest.fn(),
      };
      const modem = {
        demuxStream: jest.fn((_s: any, out: PassThrough, err: PassThrough) => {
          stdoutSink = out;
          stderrSink = err;
        }),
      };
      const shellExec = {
        start: jest.fn().mockResolvedValue(shellStream),
        inspect: jest.fn().mockResolvedValue({ ExitCode: 0 }),
      };

      const exec = jest
        .fn()
        .mockResolvedValueOnce(mkdirExec)
        .mockResolvedValue(shellExec);
      const fake = fakeContainer();
      const containerWithExec: any = { ...fake, exec, modem };
      createContainer.mockResolvedValue(containerWithExec);
      getContainer.mockReturnValue({
        inspect: jest.fn().mockRejectedValue({ statusCode: 404 }),
      });

      const provider = await buildProvider();
      const sandbox = await provider.create({
        name: 'sandbox-shell',
        image: 'node:24',
        workdir: '/workspace',
        cpus: 1,
        memoryMib: 256,
        env: {},
      });

      return {
        provider,
        sandbox,
        // Lazy accessors — sinks only exist after openShell() runs.
        getSinks: () => {
          if (!stdoutSink || !stderrSink) {
            throw new Error('shell sinks not yet wired (openShell not called?)');
          }
          return { stdoutSink, stderrSink };
        },
        shellStdin,
        emitStream: (event: string, arg?: any) => {
          for (const cb of streamListeners.get(event) ?? []) cb(arg);
        },
      };
    }

    function markerFromStdin(stdin: Buffer[]): string {
      const joined = Buffer.concat(stdin).toString('utf-8');
      const m = joined.match(/__DEVIC_END_[0-9a-f]+__/);
      if (!m) throw new Error(`no marker in stdin: ${joined}`);
      return m[0];
    }

    it('resolves run() with the exit code and cwd carried by the markers', async () => {
      const h = await buildShellHarness();
      const shell = await h.sandbox.openShell();
      const runPromise = shell.run('echo hello');

      // Wait one tick so the wrapped command lands in stdin.
      await new Promise((r) => setImmediate(r));
      const marker = markerFromStdin(h.shellStdin);

      // Drive the streams as the shell would.
      const { stdoutSink, stderrSink } = h.getSinks();
      stdoutSink.write(Buffer.from('hello\n'));
      stdoutSink.write(Buffer.from(`${marker}:0:/workspace\n`));
      stderrSink.write(Buffer.from(`${marker}\n`));

      const result = await runPromise;
      expect(result.code).toBe(0);
      expect(result.cwd).toBe('/workspace');
      expect(result.stdout).toBe('hello\n');
      expect(result.stderr).toBe('');
    });

    it('propagates non-zero exit codes and updated cwd from the wrapper', async () => {
      const h = await buildShellHarness();
      const shell = await h.sandbox.openShell();
      const runPromise = shell.run('cd /tmp && false');

      await new Promise((r) => setImmediate(r));
      const marker = markerFromStdin(h.shellStdin);

      const { stdoutSink, stderrSink } = h.getSinks();
      stdoutSink.write(Buffer.from(`${marker}:1:/tmp\n`));
      stderrSink.write(Buffer.from(`${marker}\n`));

      const result = await runPromise;
      expect(result.code).toBe(1);
      expect(result.cwd).toBe('/tmp');
    });

    it('serializes concurrent run() calls', async () => {
      const h = await buildShellHarness();
      const shell = await h.sandbox.openShell();
      const p1 = shell.run('first');
      const p2 = shell.run('second');

      // Only the first command should have been written so far.
      await new Promise((r) => setImmediate(r));
      const joined1 = Buffer.concat(h.shellStdin).toString('utf-8');
      const firstMarkers = joined1.match(/__DEVIC_END_[0-9a-f]+__/g) ?? [];
      // First wrapper emits two marker occurrences (stdout + stderr printfs).
      expect(firstMarkers.length).toBe(2);

      // Complete the first command.
      const marker1 = firstMarkers[0];
      const { stdoutSink, stderrSink } = h.getSinks();
      stdoutSink.write(Buffer.from(`${marker1}:0:/workspace\n`));
      stderrSink.write(Buffer.from(`${marker1}\n`));
      await p1;

      // Now the second one should be written and waiting.
      await new Promise((r) => setImmediate(r));
      const joined2 = Buffer.concat(h.shellStdin).toString('utf-8');
      const allMarkers = joined2.match(/__DEVIC_END_[0-9a-f]+__/g) ?? [];
      expect(allMarkers.length).toBe(4);
      const marker2 = allMarkers[2];
      expect(marker2).not.toBe(marker1);

      stdoutSink.write(Buffer.from(`${marker2}:0:/workspace\n`));
      stderrSink.write(Buffer.from(`${marker2}\n`));
      await p2;
    });

    it('returns the same shell session on repeated openShell calls', async () => {
      const h = await buildShellHarness();
      const s1 = await h.sandbox.openShell();
      const s2 = await h.sandbox.openShell();
      expect(s1).toBe(s2);
    });

    it('aborts a command that blows its time budget and tears down the shell', async () => {
      const h = await buildShellHarness();
      const shell = await h.sandbox.openShell();
      // Never drive the streams: the command emits no end marker, simulating an
      // interactive/hung foreground command.
      const runPromise = shell.run('sleep 999', { timeoutMs: 20 });

      await expect(runPromise).rejects.toMatchObject({
        name: 'ShellCommandTimeoutError',
        timeoutMs: 20,
      });
      // The wedged shell must be discarded so it cannot poison later commands.
      expect(shell.closed).toBe(true);
    });

    it('hands out a fresh shell after a timeout reset', async () => {
      const h = await buildShellHarness();
      const stuck = await h.sandbox.openShell();
      await expect(
        stuck.run('hang', { timeoutMs: 20 }),
      ).rejects.toMatchObject({ name: 'ShellCommandTimeoutError' });

      const next = await h.sandbox.openShell();
      expect(next).not.toBe(stuck);
      expect(next.closed).toBe(false);
    });

    it('times out a command queued behind a wedged one on its own budget', async () => {
      const h = await buildShellHarness();
      const shell = await h.sandbox.openShell();
      // A wedges the shell with a long budget and never completes.
      const a = shell.run('wedge', { timeoutMs: 10000 });
      // B is queued behind A with a short budget. It must expire on its own
      // budget instead of waiting out A's — the whole point of bounding the
      // queue wait, not just execution.
      const b = shell.run('queued', { timeoutMs: 80 });

      await expect(b).rejects.toMatchObject({
        name: 'ShellCommandTimeoutError',
        timeoutMs: 80,
      });
      // Tearing the shell down to unblock the queue also aborts the wedged A.
      await expect(a).rejects.toBeDefined();
      expect(shell.closed).toBe(true);
    });

    it('rejects with the runtime error when the exec never starts', async () => {
      // Docker answers 200 and reports the OCI failure INSIDE the hijacked
      // stream, which then closes. Reproduced verbatim from a container whose
      // sysbox runtime was restarted underneath it.
      const runtimeError =
        'OCI runtime exec failed: exec failed: container_linux.go:439: ' +
        'starting container process caused: get handle to ' +
        '/proc/thread-self/fd: unsafe procfs detected: operation not permitted';
      const h = await buildShellHarness({ answerProbes: false });

      const opening = h.sandbox.openShell();
      await new Promise((r) => setImmediate(r));
      h.getSinks().stdoutSink.write(Buffer.from(runtimeError));
      await new Promise((r) => setImmediate(r));
      h.emitStream('end');

      await expect(opening).rejects.toMatchObject({
        name: 'ShellUnavailableError',
        reason: expect.stringContaining('unsafe procfs detected'),
      });
    });

    it('does not hand out a session that died while opening', async () => {
      const h = await buildShellHarness({ answerProbes: false });
      const opening = h.sandbox.openShell();
      await new Promise((r) => setImmediate(r));
      h.emitStream('end');
      await expect(opening).rejects.toMatchObject({
        name: 'ShellUnavailableError',
      });

      // The failed session must not be cached: the next call opens a new one.
      const retry = h.sandbox.openShell();
      await new Promise((r) => setImmediate(r));
      h.emitStream('end');
      await expect(retry).rejects.toBeDefined();
      // Two shells attempted → two execs beyond the create-time mkdir.
      expect(h.shellStdin.length).toBeGreaterThan(0);
    });

    it('does not arm a timeout when the per-call budget is 0', async () => {
      const h = await buildShellHarness();
      const shell = await h.sandbox.openShell();
      const runPromise = shell.run('echo hi', { timeoutMs: 0 });

      // Give a real timer ample time to (wrongly) fire, then complete normally.
      await new Promise((r) => setTimeout(r, 30));
      const marker = markerFromStdin(h.shellStdin);
      const { stdoutSink, stderrSink } = h.getSinks();
      stdoutSink.write(Buffer.from('hi\n'));
      stdoutSink.write(Buffer.from(`${marker}:0:/workspace\n`));
      stderrSink.write(Buffer.from(`${marker}\n`));

      const result = await runPromise;
      expect(result.code).toBe(0);
      expect(shell.closed).toBe(false);
    });
  });

  describe('readFile / writeFile', () => {
    /**
     * Stand up a connected sandbox whose `container.exec` is driven by
     * `handler(cmd)` → { code, stdout?, stderr? }. Each exec captures whatever
     * is written to its stdin, so tests can assert writeFile streams the bytes
     * in via `cat >` instead of the host-side putArchive. `putArchive` /
     * `getArchive` are jest.fn()s so a regression back to the archive path is
     * caught by an unexpected call.
     */
    async function buildFsSandbox(
      handler: (cmd: string) => {
        /** `null` models a process the runtime refused to start. */
        code: number | null;
        stdout?: Buffer;
        stderr?: Buffer;
      },
      drainDelayMs = 0,
    ) {
      getImage.mockReturnValue({ inspect: jest.fn().mockResolvedValue({}) });

      const execCalls: Array<{ opts: any; stdin: Buffer[] }> = [];
      const putArchive = jest.fn().mockResolvedValue(undefined);
      const getArchive = jest.fn().mockResolvedValue(undefined);

      const exec = jest.fn(async (opts: any) => {
        const cmd: string = opts.Cmd[2];
        const stdin: Buffer[] = [];
        execCalls.push({ opts, stdin });
        let result = { code: 0 } as {
          code: number | null;
          stdout?: Buffer;
          stderr?: Buffer;
        };
        const stream = new Duplex({
          read() {},
          write(chunk, _encoding, done) {
            stdin.push(Buffer.from(chunk));
            done();
          },
          final(done) {
            stream.push(null);
            done();
          },
        });
        stream.resume();
        if (!opts.AttachStdin) setTimeout(() => stream.end(), drainDelayMs);
        return {
          start: jest.fn(async () => {
            // Resolve the command's result once (before demux/inspect run) so
            // both the demux sinks and the exit code stay consistent.
            result = handler(cmd);
            (stream as any).__result = result;
            return stream;
          }),
          inspect: jest.fn(async () => ({
            Running: false,
            ExitCode: result.code,
          })),
        };
      });

      const modem = {
        demuxStream: jest.fn(
          (s: any, out: PassThrough, err: PassThrough) => {
            const r = s.__result ?? {};
            if (r.stdout?.length) out.write(r.stdout);
            if (r.stderr?.length) err.write(r.stderr);
          },
        ),
      };

      const fake = fakeContainer();
      const container: any = { ...fake, exec, modem, putArchive, getArchive };
      createContainer.mockResolvedValue(container);
      getContainer.mockReturnValue({
        inspect: jest.fn().mockRejectedValue({ statusCode: 404 }),
      });

      const provider = await buildProvider();
      const sandbox = await provider.create({
        name: 'sandbox-fs',
        image: 'node:24',
        workdir: '/workspace',
        cpus: 1,
        memoryMib: 256,
        env: {},
      });

      return { sandbox, exec, execCalls, putArchive, getArchive };
    }

    it('writeFile streams bytes into the container via `cat >`, not putArchive', async () => {
      const h = await buildFsSandbox(() => ({ code: 0 }));
      const content = Buffer.from([0x00, 0xff, 0x10, 0x68, 0x69]);

      await h.sandbox.writeFile('/workspace/memory/memory.md', content);

      const call = h.execCalls.find((c) =>
        c.opts.Cmd[2].includes('cat > '),
      );
      expect(call).toBeDefined();
      expect(call!.opts.AttachStdin).toBe(true);
      expect(call!.opts.Cmd[2]).toContain("mkdir -p '/workspace/memory'");
      expect(call!.opts.Cmd[2]).toContain("cat > '/workspace/memory/memory.md'");
      // The exact bytes reached stdin, binary-safe.
      expect(Buffer.concat(call!.stdin)).toEqual(content);
      // The host-side archive path must never be used.
      expect(h.putArchive).not.toHaveBeenCalled();
    });

    it('writeFile throws with stderr when the command exits non-zero', async () => {
      const h = await buildFsSandbox(() => ({
        code: 1,
        stderr: Buffer.from('cat: permission denied\n'),
      }));

      await expect(
        h.sandbox.writeFile('/workspace/x', Buffer.from('hi')),
      ).rejects.toThrow(/writeFile \/workspace\/x failed \(exit 1\): cat: permission denied/);
    });

    it('readFile reads through the container via `cat --`, binary-safe', async () => {
      const bytes = Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x7f]);
      const h = await buildFsSandbox((cmd) =>
        cmd.startsWith('cat -- ') ? { code: 0, stdout: bytes } : { code: 0 },
      );

      const out = await h.sandbox.readFile('/workspace/blob.bin');

      expect(out).toEqual(bytes);
      const call = h.execCalls.find((c) => c.opts.Cmd[2].startsWith('cat -- '));
      expect(call!.opts.Cmd[2]).toBe("cat -- '/workspace/blob.bin'");
      expect(h.getArchive).not.toHaveBeenCalled();
    });

    it('readFile refuses to return the runtime error as file content', async () => {
      // The OCI runtime rejecting the exec leaves ExitCode null and writes the
      // reason into the stream. Read as exit 0, that text would BE the file —
      // and a snapshot would then store it.
      const runtimeError = Buffer.from(
        'OCI runtime exec failed: unsafe procfs detected\n',
      );
      const h = await buildFsSandbox((cmd) =>
        cmd.startsWith('cat -- ')
          ? { code: null, stderr: runtimeError }
          : { code: 0 },
      );

      await expect(h.sandbox.readFile('/workspace/blob.bin')).rejects.toMatchObject({
        name: 'ShellUnavailableError',
        reason: expect.stringContaining('unsafe procfs detected'),
      });
    });

    it('readFile throws when the file is missing (non-zero exit)', async () => {
      const h = await buildFsSandbox((cmd) =>
        cmd.startsWith('cat -- ')
          ? { code: 1, stderr: Buffer.from('cat: /nope: No such file or directory\n') }
          : { code: 0 },
      );

      await expect(h.sandbox.readFile('/nope')).rejects.toThrow(
        /readFile \/nope failed \(exit 1\): cat: \/nope: No such file or directory/,
      );
    });

    /**
     * copyToHost must go through the container too. getArchive serves the
     * file from the HOST's overlay mount, which under sysbox-runc does not
     * see what the container wrote into a workdir inherited from a committed
     * layer — every save of an image-restored snapshot 404'd on a tarball that
     * was sitting in the container, intact. These lock the exec path in.
     */
    it('streams a multi-chunk binary upload as the container user', async () => {
      const h = await buildFsSandbox(() => ({ code: 0 }));
      const dir = mkdtempSync(join(tmpdir(), 'operator-upload-'));
      try {
        const bytes = Buffer.alloc(512 * 1024, 0xff);
        const source = join(dir, 'archive');
        writeFileSync(source, bytes);
        await h.sandbox.copyFromHost(source, '/workspace/snapshot.gz');
        const { opts, stdin } = h.execCalls.at(-1)!;
        expect(opts.AttachStdin).toBe(true);
        expect(opts.User).toBeUndefined();
        expect(stdin.length).toBeGreaterThan(1);
        expect(Buffer.concat(stdin)).toEqual(bytes);
        expect(h.putArchive).not.toHaveBeenCalled();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('copyToHost streams the file out via `cat --`, not getArchive', async () => {
      const bytes = Buffer.from([0x1f, 0x8b, 0x00, 0xff, 0x42]);
      const h = await buildFsSandbox((cmd) =>
        cmd.startsWith('cat -- ') ? { code: 0, stdout: bytes } : { code: 0 },
      );
      const dest = join(tmpdir(), `copytohost-${Date.now()}.bin`);

      try {
        await h.sandbox.copyToHost('/workspace/snap.tar.gz', dest);

        expect(readFileSync(dest)).toEqual(bytes);
        const call = h.execCalls.find((c) =>
          c.opts.Cmd[2].startsWith('cat -- '),
        );
        expect(call!.opts.Cmd[2]).toBe("cat -- '/workspace/snap.tar.gz'");
        expect(h.getArchive).not.toHaveBeenCalled();
      } finally {
        rmSync(dest, { force: true });
      }
    });

    it('copyToHost throws and leaves no partial file when the read fails', async () => {
      const h = await buildFsSandbox((cmd) =>
        cmd.startsWith('cat -- ')
          ? {
              code: 1,
              stdout: Buffer.from('partial'),
              stderr: Buffer.from('cat: /workspace/gone: No such file\n'),
            }
          : { code: 0 },
      );
      const dest = join(tmpdir(), `copytohost-fail-${Date.now()}.bin`);

      try {
        await expect(
          h.sandbox.copyToHost('/workspace/gone', dest),
        ).rejects.toThrow(
          /copyToHost \/workspace\/gone failed \(exit 1\): cat: \/workspace\/gone: No such file/,
        );
        // A truncated artifact must never survive a failed capture: the caller
        // would happily register it as the snapshot.
        expect(existsSync(dest)).toBe(false);
      } finally {
        rmSync(dest, { force: true });
      }
    });

    it('handles a destination write failure before Docker finishes streaming', async () => {
      const h = await buildFsSandbox(() => ({ code: 0, stdout: Buffer.from('data') }), 100);
      // Opening a directory as a file fails even when tests run as root.
      const dest = mkdtempSync(join(tmpdir(), 'copytohost-write-error-'));
      try {
        await expect(h.sandbox.copyToHost('/workspace/snap.tar.gz', dest))
          .rejects.toMatchObject({ code: 'EISDIR' });
        // Allow the mocked Docker stream to finish: no later unhandled rejection.
        await new Promise((resolve) => setTimeout(resolve, 120));
      } finally {
        rmSync(dest, { recursive: true, force: true });
      }
    });
  });

  describe('remove', () => {
    it('is idempotent on missing containers (404)', async () => {
      const err: any = new Error('not found');
      err.statusCode = 404;
      getContainer.mockReturnValue({
        remove: jest.fn().mockRejectedValue(err),
      });

      const provider = await buildProvider();
      await expect(provider.remove('gone')).resolves.toBeUndefined();
    });

    it('forces removal with volumes', async () => {
      const remove = jest.fn().mockResolvedValue(undefined);
      getContainer.mockReturnValue({ remove });

      const provider = await buildProvider();
      await provider.remove('alive');

      expect(remove).toHaveBeenCalledWith({ force: true, v: true });
    });
  });

  describe('sweepOrphanedNetworks', () => {
    const ingressConfig = () =>
      buildConfig({
        type: 'docker',
        docker: {
          socketPath: '/var/run/docker.sock',
          runtime: 'sysbox-runc',
          network: 'bridge',
        },
      } as any);

    const withIngress = () => {
      const cfg = ingressConfig();
      (cfg as any).ingress = { enabled: true };
      return cfg;
    };

    // A timestamp well outside the grace window so the network is sweepable.
    const OLD = new Date(Date.now() - 3600_000).toISOString();

    it('is a no-op when ingress is disabled', async () => {
      const provider = await buildProvider(); // no ingress
      const removed = await provider.sweepOrphanedNetworks!();
      expect(removed).toBe(0);
      expect(listNetworks).not.toHaveBeenCalled();
    });

    it('removes managed networks with no attached containers', async () => {
      listNetworks.mockResolvedValue([{ Id: 'net1', Name: 'devic-a' }]);
      const remove = jest.fn().mockResolvedValue(undefined);
      getNetwork.mockReturnValue({
        inspect: jest.fn().mockResolvedValue({ Created: OLD, Containers: {} }),
        remove,
      });

      const provider = await buildProvider(withIngress());
      const removed = await provider.sweepOrphanedNetworks!();

      expect(listNetworks).toHaveBeenCalledWith({
        filters: JSON.stringify({ label: ['devic-sandbox.managed=true'] }),
      });
      expect(remove).toHaveBeenCalled();
      expect(removed).toBe(1);
    });

    it('leaves networks that still have a sandbox container attached', async () => {
      listNetworks.mockResolvedValue([{ Id: 'net1', Name: 'devic-a' }]);
      const remove = jest.fn().mockResolvedValue(undefined);
      getNetwork.mockReturnValue({
        inspect: jest.fn().mockResolvedValue({
          Created: OLD,
          Containers: { abc123: { Name: 'sbx' } },
        }),
        remove,
      });

      const provider = await buildProvider(withIngress());
      const removed = await provider.sweepOrphanedNetworks!();

      expect(remove).not.toHaveBeenCalled();
      expect(removed).toBe(0);
    });

    it('protects freshly-created networks inside the grace window', async () => {
      listNetworks.mockResolvedValue([{ Id: 'net1', Name: 'devic-a' }]);
      const remove = jest.fn().mockResolvedValue(undefined);
      getNetwork.mockReturnValue({
        inspect: jest.fn().mockResolvedValue({
          Created: new Date().toISOString(),
          Containers: {},
        }),
        remove,
      });

      const provider = await buildProvider(withIngress());
      const removed = await provider.sweepOrphanedNetworks!();

      expect(remove).not.toHaveBeenCalled();
      expect(removed).toBe(0);
    });

    it('continues past a network that fails to remove (race)', async () => {
      listNetworks.mockResolvedValue([
        { Id: 'net1', Name: 'devic-a' },
        { Id: 'net2', Name: 'devic-b' },
      ]);
      const conflict: any = new Error('has active endpoints');
      conflict.statusCode = 403;
      const remove2 = jest.fn().mockResolvedValue(undefined);
      getNetwork
        .mockReturnValueOnce({
          inspect: jest.fn().mockResolvedValue({ Created: OLD, Containers: {} }),
          remove: jest.fn().mockRejectedValue(conflict),
        })
        .mockReturnValueOnce({
          inspect: jest.fn().mockResolvedValue({ Created: OLD, Containers: {} }),
          remove: remove2,
        });

      const provider = await buildProvider(withIngress());
      const removed = await provider.sweepOrphanedNetworks!();

      expect(remove2).toHaveBeenCalled();
      expect(removed).toBe(1);
    });

    it('returns 0 without throwing when listing fails', async () => {
      listNetworks.mockRejectedValue(new Error('daemon down'));
      const provider = await buildProvider(withIngress());
      await expect(provider.sweepOrphanedNetworks!()).resolves.toBe(0);
    });
  });
  describe('listManaged', () => {
    const managed = (name: string, extra: Record<string, any> = {}) => ({
      Names: [`/${name}`],
      Labels: { 'devic-sandbox.managed': 'true', 'devic-sandbox.name': name },
      Created: 1_700_000_000,
      State: 'running',
      ...extra,
    });

    it('reports sandbox containers with name, creation time and state', async () => {
      listContainers.mockResolvedValue([managed('sandbox-abc', { State: 'exited' })]);
      const provider = await buildProvider(buildConfig());
      await expect(provider.listManaged!()).resolves.toEqual([
        { name: 'sandbox-abc', createdAtMs: 1_700_000_000_000, status: 'exited' },
      ]);
    });

    it('leaves out helpers that share the managed label but are not sandboxes', async () => {
      // Snapshot sources and test fixtures go through create() under their own
      // name and have no sandbox document; a caller reconciling against the
      // database would read them as orphans and destroy work in progress.
      listContainers.mockResolvedValue([
        managed('sandbox-real'),
        managed('devic-snap-src-1778833388717'),
        {
          ...managed('baseline-probe'),
          Labels: {
            'devic-sandbox.managed': 'true',
            'devic-sandbox.baseline': 'true',
          },
        },
      ]);
      const provider = await buildProvider(buildConfig());
      const result = await provider.listManaged!();
      expect(result.map((c) => c.name)).toEqual(['sandbox-real']);
    });

    it('falls back to the container name when the label is missing', async () => {
      listContainers.mockResolvedValue([
        {
          Names: ['/sandbox-nolabel'],
          Labels: { 'devic-sandbox.managed': 'true' },
          Created: 1,
          State: 'running',
        },
      ]);
      const provider = await buildProvider(buildConfig());
      const result = await provider.listManaged!();
      expect(result[0].name).toBe('sandbox-nolabel');
    });

    it('returns nothing rather than throwing when the daemon is unreachable', async () => {
      listContainers.mockRejectedValue(new Error('no socket'));
      const provider = await buildProvider(buildConfig());
      await expect(provider.listManaged!()).resolves.toEqual([]);
    });
  });
});
