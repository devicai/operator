// Run from the built Operator project in a disposable QA container. Supply
// QA_BROWSER_IMAGE, QA_DOCKER_RUNTIME, QA_MONGO_URL and QA_REDIS_URL. The
// runtime's socket must be mounted at /var/run/docker.sock.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { execFileSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { NestFactory } = require('@nestjs/core');
const { getConnectionToken } = require('@nestjs/mongoose');
const Docker = require('dockerode');
const { SandboxRegistry } = require('../../dist/sandboxes/sandbox-registry');

async function main() {
  const {
    QA_BROWSER_IMAGE: image,
    QA_DOCKER_RUNTIME: runtime,
    QA_MONGO_URL: mongo,
    QA_REDIS_URL: redis,
  } = process.env;
  assert(image && runtime && mongo && redis, 'Supply all four QA variables');
  const db = 'snapshot_qa_' + randomUUID().replaceAll('-', '');
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'operator-restore-'));
  const config = {
    server: { basePath: '/api/v1' },
    database: { provider: 'mongodb', uri: new URL('/' + db, mongo).href },
    redis: { url: redis },
    defaults: {
      defaultImage: image,
      defaultCpus: 1,
      defaultMemoryMib: 768,
      defaultTtlSeconds: 1800,
      maxTtlSeconds: 3600,
    },
    runtime: {
      type: 'docker',
      docker: { runtime, images: { allowlist: [image.split(':')[0]] } },
    },
    browser: { image },
    ingress: {
      enabled: true,
      access: 'public',
      wildcardDomain: 'snapshot-qa.invalid',
      proxyHost: '127.0.0.1',
    },
    snapshots: { compression: 'gzip' },
    maintenance: {
      containerSweepIntervalMs: 86400000,
      containerSweepGraceMs: 86400000,
    },
    mcp: { enabled: false },
    auth: { enabled: false },
  };
  await fs.writeFile(path.join(temp, 'config.yml'), JSON.stringify(config));
  process.chdir(temp);
  const { AppModule } = require('../../dist/app.module');
  const app = await NestFactory.create(AppModule, {
    logger: ['error'],
    abortOnError: false,
  });
  const docker = new Docker();
  const snapshots = new Set();
  const boxes = new Set();
  app.useWebSocketAdapter(new (require('@nestjs/platform-ws').WsAdapter)(app));
  app.setGlobalPrefix('api/v1');
  await app.listen(0, '127.0.0.1');
  const base = (await app.getUrl()) + '/api/v1/';
  const conn = app.get(getConnectionToken());
  assert.equal(conn.name, db);
  async function request(route, body, method = 'POST') {
    return fetch(base + route, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  async function post(route, body) {
    const response = await request(route, body);
    assert(
      response.ok,
      route +
        ' returned ' +
        response.status +
        ': ' +
        (response.ok ? '' : await response.text()),
    );
    return response.json();
  }
  async function command(id, command) {
    const result = await post('sandboxes/' + id + '/command', { command });
    assert.equal(result.code, 0, result.stderr);
    return result.stdout.trim();
  }
  async function stop(id) {
    await post('sandboxes/' + id + '/stop', { save: false });
    assert((await request('sandboxes/' + id, undefined, 'DELETE')).ok);
    boxes.delete(id);
  }
  try {
    const source = await post('sandboxes', { browserEnabled: true });
    boxes.add(source.sandboxId);
    const sourceInfo = await docker.getContainer(source.name).inspect();
    assert(
      !['default', 'bridge', 'host', 'none'].includes(
        sourceInfo.HostConfig.NetworkMode,
      ),
    );

    const digest = await command(
      source.sandboxId,
      'head -c 2097152 /dev/urandom > /workspace/sample && echo full > /home/node/outside && sha256sum /workspace/sample',
    );
    await post('sandboxes/' + source.sandboxId + '/browser', {
      session: randomUUID().replaceAll('-', '').slice(0, 24),
      op: 'open',
    });
    for (const scope of ['workdir', 'full']) {
      let snap = await post('snapshots', {
        sandboxId: source.sandboxId,
        scope,
        async: true,
      });
      snapshots.add(snap.snapshotId);
      // Walking a cold Sysbox image can outlive a single HTTP request.
      const deadline = Date.now() + 15 * 60_000;
      while (snap.status === 'creating' && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        const response = await request(
          'snapshots/' + snap.snapshotId,
          undefined,
          'GET',
        );
        assert(response.ok, 'Cannot read the capture status');
        snap = await response.json();
      }
      assert.equal(snap.status, 'ready');
      const members = execFileSync('tar', ['-tzf', snap.snapshotPath], {
        encoding: 'utf8',
      });
      assert.doesNotMatch(members, /(^|\/)run\/devic-browser(\/|$)/m);
      if (scope === 'full') {
        assert.doesNotMatch(
          members,
          /^(?:\.\/)?etc\/(?:hosts|hostname|resolv\.conf)$/m,
        );
        // A TTY used to mangle accented baseline filenames, making unchanged
        // certificate files appear in a Sysbox diff.
        assert.doesNotMatch(
          members,
          /^(?:\.\/)?(?:etc\/ssl\/certs|usr\/share\/ca-certificates)\//m,
        );
      }
      const route = 'snapshots/' + snap.snapshotId + '/restore';
      // Corrupt only the fixture just created inside this disposable Operator.
      const original = await fs.readFile(snap.snapshotPath);
      try {
        await fs.writeFile(snap.snapshotPath, 'truncated QA fixture');
        const failed = await request(route, { linked: true });
        assert.equal(failed.status, 500);
        const row = await conn.db
          .collection('sandboxes')
          .findOne({ snapshotId: snap.snapshotId, status: 'failed' });
        assert(row, 'missing failed restore');
        await assert.rejects(docker.getContainer(row.name).inspect(), {
          statusCode: 404,
        });
        assert.equal(await app.get(SandboxRegistry).get(row.sandboxId), null);
        const saved = await conn.db
          .collection('snapshots')
          .findOne({ snapshotId: snap.snapshotId });
        assert.equal(saved.ownerSandboxId, undefined);
      } finally {
        await fs.writeFile(snap.snapshotPath, original);
      }
      if (scope === 'full') {
        // A legacy full archive may already contain an unchanged read-only
        // file from the base image. Check that it restores alongside user data.
        const encoded = await command(
          source.sandboxId,
          [
            'set -e',
            'd=$(mktemp -d)',
            'mkdir -p "$d/etc" "$d/workspace/etc"',
            'for n in resolv.conf hosts hostname; do echo stale-network > "$d/etc/$n"; done',
            'echo keep-project-hosts > "$d/workspace/etc/hosts"',
            'echo previous > "$d/workspace/legacy-marker"',
            'tar -czf - -C / etc/debian_version -C "$d" etc/resolv.conf ./etc/hosts etc/hostname workspace/etc/hosts workspace/legacy-marker | base64 -w0',
            'rm -rf "$d"',
          ].join('\n'),
        );
        try {
          await fs.writeFile(snap.snapshotPath, Buffer.from(encoded, 'base64'));
          const legacy = await post(route, { linked: false });
          boxes.add(legacy.sandboxId);
          assert.equal(
            await command(legacy.sandboxId, 'cat /workspace/legacy-marker'),
            'previous',
          );
          await command(
            legacy.sandboxId,
            [
              'set -e',
              'grep -qx keep-project-hosts /workspace/etc/hosts',
              'for n in resolv.conf hosts hostname; do test -s /etc/$n && ! grep -q stale-network /etc/$n || exit 1; done',
            ].join('\n'),
          );
          await stop(legacy.sandboxId);
        } finally {
          await fs.writeFile(snap.snapshotPath, original);
        }
      }
      const restored = await post(route, { linked: true });
      boxes.add(restored.sandboxId);
      assert(restored.browserEnabled && !restored.attachedToExisting);
      const info = await docker.getContainer(restored.name).inspect();
      assert.equal(info.HostConfig.Runtime, runtime);
      assert.notEqual(
        info.HostConfig.NetworkMode,
        sourceInfo.HostConfig.NetworkMode,
      );
      assert.equal(
        await command(restored.sandboxId, "stat -c '%u:%g:%a' /workspace"),
        '0:18080:3770',
      );
      assert.equal(
        await command(restored.sandboxId, 'sha256sum /workspace/sample'),
        digest,
      );
      assert.equal(
        await command(
          restored.sandboxId,
          'test ! -x /run/devic-browser && id -u',
        ),
        '1000',
      );
      await command(
        restored.sandboxId,
        scope === 'full'
          ? 'grep -qx full /home/node/outside'
          : 'test ! -e /home/node/outside',
      );
      const browser = 'sandboxes/' + restored.sandboxId + '/browser';
      const session = randomUUID().replaceAll('-', '').slice(0, 24);
      await post(browser, { session, op: 'open' });
      const frame = await post(browser, { session, op: 'frame' });
      assert(frame.screenshot?.length > 100, 'missing Chromium frame');
      await stop(restored.sandboxId);
      console.log(
        JSON.stringify({
          runtime,
          scope,
          bytes: 2097152,
          sha256Matched: true,
          terminalUid: 1000,
          chromiumFrame: true,
          failedRestoreCleaned: true,
        }),
      );
    }
  } finally {
    for (const id of boxes) await stop(id);
    for (const id of snapshots)
      assert((await request('snapshots/' + id, undefined, 'DELETE')).ok);
    await conn.dropDatabase();
    await app.close();
    process.chdir(os.tmpdir());
    await fs.rm(temp, { recursive: true, force: true });
  }
}
main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
