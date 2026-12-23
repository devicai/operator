// Run after yarn build on a dedicated local Docker daemon. No external S3 or Mongo access.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomBytes } = require('node:crypto');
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
  DeleteObjectCommand,
  PutBucketVersioningCommand,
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
let mongoClient, s3, app, base, url, cfg, binaryHash;
const sessions = new Set();
async function until(fn, attempts = 120) {
  for (let attempt = 0; attempt < attempts; attempt++) {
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
async function restore(id, save, expectedMarker = id, expire = false) {
  const s = await request('POST', '/snapshots/' + id + '/restore', {
    linked: save,
    ttlSeconds: expire ? 60 : 240,
    autoExtend: false,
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
  assert.equal(await cmd('cat /workspace/marker'), expectedMarker);
  if (id === 'large') {
    assert.equal(
      (await cmd('sha256sum /workspace/node')).split(' ')[0],
      binaryHash,
    );
  }
  if (save) {
    await cmd('echo saved-' + id + ' > /workspace/marker');
    await request(
      'POST',
      '/snapshots',
      { sandboxId: s.sandboxId, storage: 'local' },
      400,
    );
  }
  if (expire) return s.sandboxId;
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
async function fixture(id, version, full = false, marker = id) {
  const tar = pack();
  tar.entry(
    { name: full ? 'workspace/marker' : './marker' },
    Buffer.from(marker),
  );
  if (id === 'large') {
    const node = execFileSync(
      'docker',
      [
        'run',
        '--pull=never',
        '--rm',
        '--network=none',
        '--read-only',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--entrypoint=/bin/cat',
        image,
        '/usr/local/bin/node',
      ],
      { maxBuffer: 256 * 1024 ** 2 },
    );
    binaryHash = createHash('sha256').update(node).digest('hex');
    tar.entry({ name: './node' }, node);
  }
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
  const forward = (...a) => cli('standalone', 'distributed', 'to-s3', ...a);
  // One receipt predates versioning. Its object always requires full readback.
  const plain = await fixture('plain', 1);
  await source.insertOne(plain);
  const unversioned = forward('stage', forward('plan').plan);
  assert.equal(unversioned.readbackBytes, plain.sizeBytes);
  await s3.send(
    new PutBucketVersioningCommand({
      Bucket: bucket,
      VersioningConfiguration: { Status: 'Enabled' },
    }),
  );
  const large = await fixture('large', 4);
  assert.ok(large.sizeBytes > 8 * 1024 ** 2);
  await source.insertMany([
    await fixture('legacy', 0),
    await fixture('one', 1),
    await fixture('replace', 1, true),
    await fixture('edited', 2),
    large,
  ]);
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
  assert.equal(plan.count, 6);
  assert.equal(await target.countDocuments(), 0);
  const stage = forward('stage', plan.plan);
  assert.equal(stage.uploaded, 5);
  assert.equal(stage.readbackBytes, plan.bytes);
  assert.equal(await target.countDocuments(), 0);
  const ledger = mongoClient.db('distributed').collection('operator_migration');
  // A pre-upgrade receipt can still save the upload. Verify its bytes on
  // both sides again because it lacks proof of inspection and object version.
  await ledger.updateOne(
    { 'artifact.key': /^qa\/replace\// },
    { $unset: { inspectedCodec: '', verifiedVersionId: '' } },
  );
  const resumed = forward('stage', plan.plan);
  assert.equal(resumed.reused, 6);
  assert.equal(resumed.reusedInspections, 5);
  assert.equal(resumed.verifiedVersions, 4);
  assert.equal(
    resumed.readbackBytes,
    plain.sizeBytes + fs.statSync(path.join(sourceDir, 'replace.tar.zst')).size,
  );
  assert.equal(resumed.uploadedBytes, 0);
  console.log('PASS old receipt required tar inspection and full readback');
  const original = await ledger.findOne({ 'artifact.key': /^qa\/one\// });
  assert.ok(
    original.verifiedVersionId && original.verifiedVersionId !== 'null',
  );
  const tampered = await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: original.artifact.key,
      Body: Buffer.alloc(original.artifact.size),
    }),
  );
  assert.ok(
    tampered.VersionId && tampered.VersionId !== original.verifiedVersionId,
  );
  forward('apply', plan.plan, false);
  assert.equal(await target.countDocuments(), 0);
  await s3.send(
    new DeleteObjectCommand({
      Bucket: bucket,
      Key: original.artifact.key,
      VersionId: tampered.VersionId,
    }),
  );
  console.log(
    'PASS same-size replacement rejected despite readable older version',
  );
  await source.updateOne(
    { snapshotId: 'one' },
    {
      $set: { slug: 'changed', ingressAccess: 'signed' },
    },
  );
  assert.match(forward('apply', plan.plan, false), /Stale/);
  const changedPath = path.join(sourceDir, 'legacy.tar.gz');
  const originalBytes = fs.readFileSync(changedPath);
  fs.writeFileSync(changedPath, Buffer.alloc(originalBytes.length));
  forward('plan', undefined, false);
  fs.writeFileSync(changedPath, originalBytes);
  assert.equal(await target.countDocuments(), 0);
  console.log(
    'PASS same-size corrupted local archive rejected during replanning',
  );
  await source.deleteOne({ snapshotId: 'replace' });
  const edited = await fixture('edited', 3, false, 'changed-v3');
  await source.replaceOne({ snapshotId: 'edited' }, edited);
  const added = await fixture('full', 2, true);
  await source.insertOne(added);
  const started = Date.now();
  const delta = forward('plan');
  assert.equal(delta.reusedInspections, 4);
  const apply = forward('apply', delta.plan);
  assert.equal(apply.reused, 4);
  assert.equal(apply.reusedInspections, 4);
  assert.equal(apply.verifiedVersions, 3);
  assert.equal(apply.uploaded, 2);
  assert.equal(apply.uploadedBytes, added.sizeBytes + edited.sizeBytes);
  assert.equal(apply.readbackBytes, apply.uploadedBytes + plain.sizeBytes);
  console.log('PASS incremental plan and apply', {
    ms: Date.now() - started,
    bytes: apply.bytes,
    uploaded: apply.uploadedBytes,
    downloaded: apply.readbackBytes,
    verifiedVersions: apply.verifiedVersions,
  });
  assert.equal(
    await target.countDocuments({ ownerSandboxId: { $exists: true } }),
    0,
  );
  assert.equal(
    await mongoClient
      .db('distributed')
      .collection('operator_migration')
      .countDocuments({ plan: apply.plan }),
    6,
  );
  assert.equal((await target.findOne({ snapshotId: 'one' })).slug, 'changed');
  assert.equal(
    (await target.findOne({ snapshotId: 'one' })).ingressAccess,
    'signed',
  );
  assert.equal(
    (await target.findOne({ snapshotId: 'edited' })).persistVersion,
    3,
  );
  assert.equal(await target.countDocuments({ snapshotId: 'replace' }), 0);
  assert.match(forward('apply', apply.plan, false), /unused/);
  console.log(
    'PASS 6 snapshots, stale plan, ACL change, +1 -1, changed generation, refused overwrite',
  );
  await start('distributed', true);
  const expiring = await restore('edited', true, 'changed-v3', true);
  for (const id of ['legacy', 'one']) await restore(id, true);
  for (const id of ['large', 'plain', 'full']) await restore(id, false);
  const live = mongoClient.db('distributed').collection('sandboxes');
  await until(
    async () =>
      (await live.findOne({ sandboxId: expiring }))?.status === 'expired',
    400,
  );
  sessions.delete(expiring);
  await stop();
  for (const [id, v] of [
    ['legacy', 1],
    ['one', 2],
    ['edited', 4],
  ]) {
    const d = await target.findOne({ snapshotId: id });
    assert.equal(d.persistVersion, v);
    assert.equal(d.tarballVersion, v);
    assert.ok(d.recoveryGeneration);
  }
  console.log(
    'PASS six HTTP restores, two linked stop saves and a real TTL save from v3 to v4',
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
  assert.equal(ok.restored, 6);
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
  for (const id of ['legacy', 'one', 'edited'])
    await restore(id, false, 'saved-' + id);
  for (const id of ['full', 'large', 'plain']) await restore(id, false);
  assert.equal(
    (await local.findOne({ snapshotId: 'one' })).ingressAccess,
    'signed',
  );
  assert.equal(
    (await local.findOne({ snapshotId: 'edited' })).persistVersion,
    4,
  );
  assert.equal(await local.countDocuments({ snapshotId: 'replace' }), 0);
  console.log(
    'PASS six HTTP restores without S3, exact zstd and binary bytes, three updated markers',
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
