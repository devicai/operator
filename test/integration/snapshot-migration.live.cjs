// Run after yarn build on a dedicated local Docker daemon. No external S3 or Mongo access.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomBytes } = require('node:crypto');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const { buffer } = require('node:stream/consumers');
const { gzipSync, zstdCompressSync } = require('node:zlib');
const { pack } = require('tar-stream');
const { mongo } = require('mongoose');
const {
  S3Client,
  CreateBucketCommand,
  PutObjectCommand,
} = require('@aws-sdk/client-s3');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-migration-'));
const root = path.resolve(__dirname, '../..');
const nonce = () => randomBytes(24).toString('hex');
const name = 'op-migration-' + nonce().slice(0, 10);
const env = {
  ...process.env,
  HOME: dir,
  MINIO_ROOT_USER: nonce(),
  MINIO_ROOT_PASSWORD: nonce(),
  QA_KEY: nonce(),
};
const image = process.env.MIGRATION_TEST_IMAGE || 'node:22-slim';
const containers = [];
const docker = (...args) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      MINIO_ROOT_USER: env.MINIO_ROOT_USER,
      MINIO_ROOT_PASSWORD: env.MINIO_ROOT_PASSWORD,
    },
  }).trim();
const service = (port, ...args) => {
  const id = docker(
    'run',
    '--pull=never',
    '-d',
    '--label',
    name,
    '-p',
    '127.0.0.1::' + port,
    ...args,
  );
  containers.push(id);
  return '127.0.0.1:' + docker('port', id, String(port)).split(':').pop();
};
const runtimeDir = path.join(dir, 'rollback', '.devic-sandbox', 'snapshots');
const sourceDir = path.join(dir, 'source');
const configFile = path.join(dir, 'config.yml');
let mongoClient, s3, app, base, url, cfg;
const sessions = new Set();
async function until(fn) {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (await fn()) return;
    await wait(250);
  }
  throw Error('Readiness timeout');
}
async function request(method, route, body, expected) {
  const response = await fetch(base + route, {
    method,
    headers: { 'x-api-key': env.QA_KEY, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60000),
  });
  assert.ok(
    expected ? response.status === expected : response.ok,
    method + ' ' + route + ' status ' + response.status,
  );
  const value = await response.text();
  return value ? JSON.parse(value) : {};
}
async function start(db, remote) {
  const server = require('node:net').createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cfg.server.port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  base = 'http://127.0.0.1:' + cfg.server.port + '/api/v1';
  const config = {
    ...cfg,
    database: { uri: url + db },
    snapshots: {
      ...cfg.snapshots,
      s3: remote ? cfg.snapshots.s3 : { enabled: false },
    },
  };
  fs.writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
  const fd = fs.openSync(path.join(dir, 'api.log'), 'a', 0o600);
  app = spawn(process.execPath, [path.join(root, 'dist/main.js')], {
    cwd: dir,
    env: { ...env, HOME: remote ? dir : path.join(dir, 'rollback') },
    stdio: ['ignore', fd, fd],
  });
  fs.closeSync(fd);
  await until(async () => {
    assert.equal(app.exitCode, null);
    return request('GET', '/sandboxes').then(
      () => true,
      () => false,
    );
  });
}
async function stop() {
  if (!app || app.exitCode !== null || app.signalCode) return;
  for (const id of sessions)
    await request('POST', '/sandboxes/' + id + '/stop', { save: false }).catch(
      () => {},
    );
  sessions.clear();
  const done = once(app, 'exit');
  app.kill('SIGTERM');
  const timer = setTimeout(() => app.kill('SIGKILL'), 8000);
  await done;
  clearTimeout(timer);
  app = undefined;
}
async function restore(id, save) {
  const s = await request('POST', '/snapshots/' + id + '/restore', {
    linked: save,
    ttlSeconds: 240,
  });
  sessions.add(s.sandboxId);
  const sandbox = docker(
    'inspect',
    '--format',
    '{{.Id}}',
    'sandbox-' + s.sandboxId,
  );
  assert.match(sandbox, /^[a-f0-9]{64}$/);
  containers.push(sandbox);
  const cmd = async (command) => {
    const r = await request('POST', '/sandboxes/' + s.sandboxId + '/command', {
      command,
    });
    assert.equal(r.code, 0);
    return r.stdout.trim();
  };
  assert.equal(
    await cmd('cat /workspace/marker'),
    save || id === 'full' ? id : 'saved-' + id,
  );
  if (save) {
    await cmd('echo saved-' + id + ' > /workspace/marker');
    await request(
      'POST',
      '/snapshots',
      { sandboxId: s.sandboxId, storage: 'local' },
      400,
    );
  }
  await request('POST', '/sandboxes/' + s.sandboxId + '/stop', { save });
  sessions.delete(s.sandboxId);
}
function cli(from, to, way, action, plan, expected = true) {
  const args = [
    path.join(root, 'dist/migration/cli.js'),
    way,
    action,
    ...(plan ? [plan] : []),
  ];
  const r = spawnSync(process.execPath, args, {
    env: {
      ...env,
      MIGRATION_CONFIG: configFile,
      MIGRATION_SOURCE_URI: url + from,
      MIGRATION_TARGET_URI: url + to,
      MIGRATION_ARCHIVES: way === 'to-s3' ? sourceDir : runtimeDir,
      MIGRATION_RUNTIME_DIR: runtimeDir,
    },
    encoding: 'utf8',
    timeout: 60000,
  });
  assert(!r.error && r.status !== null);
  assert.equal(r.status, expected ? 0 : 1, r.stderr);
  return expected ? JSON.parse(r.stdout) : r.stderr;
}
async function fixture(id, version, full = false) {
  const tar = pack();
  tar.entry({ name: full ? 'workspace/marker' : './marker' }, Buffer.from(id));
  tar.finalize();
  const data = full
    ? zstdCompressSync(await buffer(tar))
    : gzipSync(await buffer(tar));
  const file = id + (full ? '.tar.zst' : '.tar.gz');
  fs.writeFileSync(path.join(sourceDir, file), data);
  return {
    snapshotId: id,
    sandboxId: 'old-' + id,
    status: 'ready',
    name: id,
    workdir: '/workspace',
    image,
    networkPolicy: 'deny-all',
    cpus: 1,
    memoryMib: 256,
    slug: 'qa-' + id,
    metadata: { currentCwd: '/workspace', deletes: [] },
    ...(version
      ? {
          scope: full ? 'full' : 'workdir',
          compression: full ? 'zstd' : 'gzip',
          persistVersion: version,
        }
      : {}),
    snapshotPath: '/old/' + file,
    sizeBytes: data.length,
  };
}
async function main() {
  const mongoAddr = service(27017, 'mongo:7');
  const redisAddr = service(6379, 'redis:7-alpine');
  const endpoint =
    'http://' +
    service(
      9000,
      '-e',
      'MINIO_ROOT_USER',
      '-e',
      'MINIO_ROOT_PASSWORD',
      'quay.io/minio/minio:latest',
      'server',
      '/data',
    );
  url = 'mongodb://' + mongoAddr + '/';
  mongoClient = new mongo.MongoClient(url);
  await mongoClient.connect();
  const source = mongoClient.db('standalone').collection('snapshots');
  const target = mongoClient.db('distributed').collection('snapshots');
  const local = mongoClient.db('reverted').collection('snapshots');
  const bucket = 'qa-' + name;
  s3 = new S3Client({
    endpoint,
    forcePathStyle: true,
    region: 'us-east-1',
    credentials: {
      accessKeyId: env.MINIO_ROOT_USER,
      secretAccessKey: env.MINIO_ROOT_PASSWORD,
    },
  });
  await until(() =>
    fetch(endpoint + '/minio/health/ready').then(
      (r) => r.ok,
      () => false,
    ),
  );
  await s3.send(new CreateBucketCommand({ Bucket: bucket }));
  cfg = {
    database: { uri: url + 'distributed' },
    redis: { url: 'redis://' + redisAddr },
    server: { port: 3217, basePath: '/api/v1' },
    runtime: {
      type: 'docker',
      docker: {
        socketPath: docker(
          'context',
          'inspect',
          '--format',
          '{{.Endpoints.docker.Host}}',
        ).replace('unix://', ''),
        runtime: 'runc',
        network: 'bridge',
        images: {
          pinnedIds: {
            [image]: docker('image', 'inspect', '-f', '{{.Id}}', image),
          },
        },
        hardening: { apparmorProfile: 'unconfined' },
      },
    },
    snapshots: {
      imageCache: { enabled: false, commitLive: false },
      s3: {
        enabled: true,
        requireRemote: true,
        bucket,
        prefix: 'qa',
        endpoint,
        accessKeyId: '$' + '{MINIO_ROOT_USER}',
        secretAccessKey: '$' + '{MINIO_ROOT_PASSWORD}',
      },
    },
    auth: {
      enabled: true,
      strategy: 'api-key',
      apiKeys: [{ name: 'test', key: '$' + '{QA_KEY}' }],
    },
    mcp: { enabled: false },
  };
  fs.writeFileSync(configFile, JSON.stringify(cfg), { mode: 0o600 });
  fs.mkdirSync(sourceDir);
  await source.insertMany([
    await fixture('legacy', 0),
    await fixture('one', 1),
    await fixture('replace', 1, true),
  ]);
  const forward = (...a) => cli('standalone', 'distributed', 'to-s3', ...a);
  const sessionsDb = mongoClient.db('standalone').collection('sandboxes');
  await sessionsDb.insertOne({
    sandboxId: 'old',
    snapshotId: 'legacy',
    status: 'running',
  });
  await source.updateOne(
    { snapshotId: 'legacy' },
    { $set: { ownerSandboxId: 'old' } },
  );
  assert.match(forward('plan', undefined, false), /Drain active/);
  await sessionsDb.updateOne(
    { sandboxId: 'old' },
    { $set: { status: 'expired' } },
  );
  const plan = forward('plan');
  assert.equal(plan.count, 3);
  assert.equal(await target.countDocuments(), 0);
  assert.equal(forward('stage', plan.plan).uploaded, 3);
  assert.equal(await target.countDocuments(), 0);
  await source.updateOne({ snapshotId: 'one' }, { $set: { slug: 'changed' } });
  assert.match(forward('apply', plan.plan, false), /Stale/);
  await source.deleteOne({ snapshotId: 'replace' });
  await source.insertOne(await fixture('full', 2, true));
  const apply = forward('apply', forward('plan').plan);
  assert.equal(apply.reused, 2);
  assert.equal(apply.uploaded, 1);
  assert.equal(
    await target.countDocuments({ ownerSandboxId: { $exists: true } }),
    0,
  );
  assert.equal(
    await mongoClient
      .db('distributed')
      .collection('operator_migration')
      .countDocuments({ plan: apply.plan }),
    3,
  );
  assert.equal((await target.findOne({ snapshotId: 'one' })).slug, 'changed');
  assert.equal(await target.countDocuments({ snapshotId: 'replace' }), 0);
  assert.match(forward('apply', apply.plan, false), /unused/);
  console.log(
    'PASS staged 3, rejected stale plan, reused 2, delta +1 -1, refused overwrite',
  );
  await start('distributed', true);
  for (const id of ['legacy', 'one']) await restore(id, true);
  await stop();
  for (const [id, v] of [
    ['legacy', 1],
    ['one', 2],
  ]) {
    const d = await target.findOne({ snapshotId: id });
    assert.equal(d.persistVersion, v);
    assert.equal(d.tarballVersion, v);
    assert.ok(d.recoveryGeneration);
  }
  console.log(
    'PASS linked HTTP restores and first saves from absent version and v1',
  );
  fs.mkdirSync(path.dirname(runtimeDir), { recursive: true });
  const bad = await target.findOne({ snapshotId: 'full' });
  const corrupt = 'qa/full/corrupt';
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: corrupt,
      Body: Buffer.alloc(bad.sizeBytes),
    }),
  );
  await target.updateOne(
    { _id: bad._id },
    { $set: { 'remoteArtifact.key': corrupt } },
  );
  const reverse = (...a) => cli('distributed', 'reverted', 'to-local', ...a);
  const invalid = reverse('plan');
  reverse('apply', invalid.plan, false);
  assert.equal(await local.countDocuments(), 0);
  fs.renameSync(runtimeDir, path.join(dir, 'failed-copy'));
  await target.updateOne(
    { _id: bad._id },
    { $set: { remoteArtifact: bad.remoteArtifact } },
  );
  console.log('PASS corrupt object blocked publication');
  const ok = reverse('apply', reverse('plan').plan);
  assert.equal(ok.restored, 3);
  assert.ok(ok.published);
  assert.equal(
    await local.countDocuments({ remoteArtifact: { $exists: true } }),
    0,
  );
  assert.equal(
    await source.countDocuments({ remoteArtifact: { $exists: true } }),
    0,
  );
  assert.deepEqual(
    fs.readFileSync(path.join(sourceDir, 'full.tar.zst')),
    fs.readFileSync(path.join(runtimeDir, 'full.tar.zst')),
  );
  await start('reverted', false);
  for (const id of ['legacy', 'one', 'full']) await restore(id, false);
  console.log(
    'PASS reverse migration, exact zstd bytes and both updated HTTP markers without S3',
  );
}
(async () => {
  try {
    await main();
  } catch (err) {
    console.error(
      err.message.slice(0, 250),
      err.stack
        .split('\n')
        .filter((l) => l.includes('snapshot-migration.live.cjs:'))
        .slice(0, 2),
    );
    process.exitCode = 1;
  } finally {
    await stop();
    await mongoClient?.close();
    s3?.destroy();
    const existing = new Set(docker('ps', '-aq', '--no-trunc').split('\n'));
    for (const id of containers.reverse()) {
      if (existing.has(id)) docker('rm', '-fv', id);
    }

    fs.rmSync(dir, { recursive: true, force: true });
  }
})();
