/**
 * Isolated local integration test. Requires a built Operator, Node 24, MongoDB,
 * Redis, OpenSSL 3+, Docker and cached Node images. No OpenStack account.
 * Run on a disposable Docker host. Only the worker gets the Docker socket.
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os');
const { randomUUID, randomBytes, generateKeyPairSync } = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const net = require('node:net'),
  http = require('node:http');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const { NestFactory } = require('@nestjs/core');
const { ValidationPipe } = require('@nestjs/common');
const { getConnectionToken } = require('@nestjs/mongoose');
const root = path.resolve(__dirname, '../../..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'os-operator-'));
const unique = () => randomBytes(32).toString('hex');
const name = 'qa-os-' + unique().slice(0, 12);
const docker = (...a) =>
  execFileSync('docker', a, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
const images = [
  process.env.QA_OPERATOR_NODE || 'node:24-bookworm-slim',
  process.env.QA_IMAGE || 'node:22-alpine',
];
const deps = [];
const apiKey = unique(),
  admin = unique(),
  secret = unique(),
  token = unique();
let app, s3, workerId, workerContainer;
const servers = new Map();
const testIds = new Set();
let launches = 0,
  deletes = 0,
  job;
const original = global.fetch;
const native = process.env.QA_HCLOUD === '1';
const multi = native || process.env.QA_AUTO_RETIRE === '1';
let hetzner;
const reserveSecret = unique(),
  reserveToken = unique();
async function eventually(fn, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const result = await fn();
    if (result) return result;
    await wait(250);
  }
  throw Error('Timed out waiting for ' + fn.toString().slice(0, 120));
}
async function port() {
  const s = net.createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const p = s.address().port;
  await new Promise((resolve) => s.close(resolve));
  return p;
}

function bootstrapJob(data) {
  assert(
    ![
      secret,
      reserveSecret,
      apiKey,
      admin,
      token,
      reserveToken,
      'PRIVATE KEY',
    ].some((k) => data.includes(k)),
  );
  job = JSON.parse(JSON.parse(data.split('\n')[1]).write_files[0].content);
  workerId = job.worker;
  testIds.add(workerId);
}

async function cloud(url, opts) {
  const reserve = String(url).startsWith('https://reserve-');
  const prefix = reserve ? 'reserve-' : '';
  if (url === 'https://' + prefix + 'identity.invalid/v3/auth/tokens') {
    assert.equal(
      JSON.parse(opts.body).auth.identity.application_credential.secret,
      reserve ? reserveSecret : secret,
    );
    return Response.json(
      {
        token: {
          expires_at: new Date(Date.now() + 3600000).toISOString(),
          project: { id: reserve ? 'reserve' : 'qa' },
          catalog: [
            {
              type: 'compute',
              endpoints: [
                {
                  interface: 'public',
                  region: 'local',
                  url: 'https://' + prefix + 'compute.invalid/v2',
                },
              ],
            },
          ],
        },
      },
      { headers: { 'x-subject-token': reserve ? reserveToken : token } },
    );
  }
  if (!String(url).startsWith('https://' + prefix + 'compute.invalid/v2/'))
    return original(url, opts);
  assert.equal(reserve, multi);
  assert.equal(opts.headers['X-Auth-Token'], reserve ? reserveToken : token);
  const u = new URL(url);
  if (opts.method === 'POST') {
    launches++;
    const { server } = JSON.parse(opts.body);
    const id = randomUUID();
    const data = Buffer.from(server.user_data, 'base64').toString();
    bootstrapJob(data);
    servers.set(id, {
      id,
      name: server.name,
      image: { id: server.imageRef },
      metadata: server.metadata,
      status: 'ACTIVE',
    });
    // Nova created the server but the first POST response was lost.
    if (launches === 1) throw Error('Response dropped');
    return Response.json({ server: { id } });
  }
  if (u.pathname.endsWith('/detail'))
    return Response.json({ servers: [...servers.values()] });
  const id = u.pathname.split('/').at(-1);
  if (!servers.has(id)) return new Response(null, { status: 404 });
  if (opts.method === 'DELETE') {
    deletes++;
    servers.delete(id);
    return new Response(null, { status: 204 });
  }
  return Response.json({ server: servers.get(id) });
}

async function run() {
  process.chdir(dir);
  const [arch] = images.map((image) =>
    docker('image', 'inspect', image, '--format', '{{.Architecture}}'),
  );
  const platform = arch === 'amd64' ? 'linux/x64' : 'linux/arm64';
  const base = { cwd: dir, stdio: 'ignore' };
  const dbPort = await port(),
    redisPort = await port(),
    tlsPort = await port();
  fs.mkdirSync('db');
  deps.push(
    spawn(
      'mongod',
      [
        '--dbpath',
        'db',
        '--bind_ip',
        '127.0.0.1',
        '--port',
        String(dbPort),
        '--wiredTigerCacheSizeGB',
        '0.25',
      ],
      base,
    ),
  );
  deps.push(
    spawn(
      'redis-server',
      ['--bind', '127.0.0.1', '--port', String(redisPort), '--save', ''],
      base,
    ),
  );
  await Promise.all(deps.map((dep) => once(dep, 'spawn')));
  const objects = new Map();
  s3 = http
    .createServer(async (req, res) => {
      const key = req.url.split('?')[0];
      if (req.method === 'PUT') {
        const chunks = [];
        for await (const b of req) chunks.push(b);
        objects.set(key, Buffer.concat(chunks));
        return res.writeHead(200, { ETag: '"local"' }).end();
      }
      if (req.method === 'GET' && objects.has(key))
        return res.end(objects.get(key));
      if (req.method === 'DELETE') {
        objects.delete(key);
        return res.writeHead(204).end();
      }
      res.writeHead(404).end();
    })
    .listen(0, '127.0.0.1');
  await once(s3, 'listening');
  const pem = path.join(dir, 'ca.pem'),
    key = path.join(dir, 'ca.key');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:host.docker.internal,DNS:localhost',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-keyout',
      key,
      '-out',
      pem,
    ],
    base,
  );
  const fixture = require('./hcloud-fixture.cjs');
  if (native) {
    const binary = path.join(dir, 'fixture');
    fixture.build(binary);
    const id = '9007199254740993';
    hetzner = await fixture.listen(binary, reserveToken, (req, body) => {
      const u = new URL(req.url, 'http://localhost');
      if (req.method === 'POST') {
        launches++;
        bootstrapJob(body.user_data);
        servers.set(id, fixture.server(id, body));
        return; // lost response
      }
      if (u.pathname === '/servers')
        return [200, { servers: [...servers.values()] }];
      assert.equal(u.pathname, '/servers/' + id);
      if (!servers.has(id))
        return [404, { error: { code: 'not_found', message: 'gone' } }];
      if (req.method === 'DELETE') {
        servers.delete(id);
        deletes++;
        return [200, { action: { id: 1, status: 'running' } }];
      }
      return [200, { server: servers.get(id) }];
    });
    process.env.OPERATOR_HCLOUD_BIN = binary;
    process.env.OPERATOR_HCLOUD_RESERVE_TOKEN = reserveToken;
  }
  Object.assign(process.env, {
    HOME: dir,
    OS_APPLICATION_CREDENTIAL_ID: unique(),
    OS_APPLICATION_CREDENTIAL_SECRET: secret,
    OPERATOR_OPENSTACK_ADMIN_KEY: admin,
    OPERATOR_OS_RESERVE_APPLICATION_CREDENTIAL_ID: unique(),
    OPERATOR_OS_RESERVE_APPLICATION_CREDENTIAL_SECRET: reserveSecret,
  });
  global.fetch = cloud;
  const billing = { bootSeconds: 30, minimumSeconds: 60, incrementSeconds: 1 };
  const local = {
    region: 'local',
    flavorId: 'test',
    networkId: randomUUID(),
    imageId: randomUUID(),
    securityGroup: 'test',
    hourlyEur: 0.1,
    capacity: { slots: 2, cpus: 2, memoryMib: 1024, diskMib: 4096 },
  };
  fs.writeFileSync(
    'config.yml',
    JSON.stringify({
      server: { port: 3200 },
      runtime: { type: 'docker' },
      mcp: { enabled: false },
      database: { uri: 'mongodb://127.0.0.1:' + dbPort + '/localqa' },
      redis: { url: 'redis://127.0.0.1:' + redisPort },
      auth: {
        enabled: true,
        strategy: 'api-key',
        apiKeys: [{ name: 'backend', key: apiKey }],
      },
      snapshots: {
        s3: {
          enabled: true,
          bucket: 'operator-qa',
          region: 'local',
          endpoint: 'http://127.0.0.1:' + s3.address().port,
          accessKeyId: unique(),
          secretAccessKey: unique(),
        },
      },
      cluster: {
        role: 'control-plane',
        listen: '0.0.0.0',
        port: tlsPort,
        cert: pem,
        ca: pem,
        key,
        platform,
        workers: [],
        openstack: {
          deployment: name,
          authUrl: 'https://identity.invalid/v3',
          projectId: 'qa',
          ...(multi
            ? {
                clouds: [
                  native
                    ? fixture.cloud
                    : {
                        name: 'reserve',
                        authUrl: 'https://reserve-identity.invalid/v3',
                        projectId: 'reserve',
                      },
                ],
                rankByCost: { workSeconds: 3600 },
                priorities: [
                  {
                    ...(native
                      ? fixture.offer(local.capacity, local.hourlyEur)
                      : local),
                    cloud: 'reserve',
                    billing,
                  },
                  {
                    ...local,
                    billing,
                    hourlyEur: 0.05,
                    region: 'missing',
                    imageId: randomUUID(),
                    capacity: { ...local.capacity, slots: 1 },
                  },
                ],
              }
            : local),
          issuerKey: key,
          issuerCert: pem,
          enrollmentUrl:
            'https://enroll.invalid/api/v1/cluster/openstack/enroll',
          maxWorkers: 1,
          maxStartsPerHour: 6,
          maxHourlyEur: 0.1,
          bootSeconds: 90,
          auto: true,
          minimumLifetimeSeconds: 1,
          cooldownSeconds: 30,
        },
      },
    }),
  );
  const { AppModule } = require(path.join(root, 'dist/app.module'));
  app = await NestFactory.create(AppModule, {
    logger: ['error'],
    abortOnError: false,
  });
  app.useWebSocketAdapter(new (require('@nestjs/platform-ws').WsAdapter)(app));
  app.setGlobalPrefix('api/v1');
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  await app.listen(0, '127.0.0.1');
  const db = app.get(getConnectionToken()).db;
  async function api(
    endpoint,
    body,
    expected,
    extra = {},
    method = body ? 'POST' : 'GET',
  ) {
    const r = await original((await app.getUrl()) + '/api/v1/' + endpoint, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        ...extra,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(35000),
    });
    const text = await r.text();
    assert.equal(
      r.status,
      expected ?? (body ? 201 : 200),
      endpoint + ' got ' + r.status,
    );
    return text ? JSON.parse(text) : undefined;
  }
  const route = 'cluster/openstack',
    headers = { 'x-operator-admin': admin };
  async function current() {
    return (await api(route, undefined, 200, headers)).workers.find(
      (w) => w.id === workerId,
    );
  }
  await api(route, undefined, 403);
  await api(route, undefined, 401, { ...headers, 'x-api-key': '' });
  const request = {
    image: images[1],
    memoryMib: 256,
    cpus: 1,
    networkPolicy: 'deny-all',
    ttlSeconds: 240,
  };
  await api('sandboxes', { ...request, memoryMib: 2048 }, 503);
  assert.equal(launches, 0);
  for (const r of await Promise.all(
    Array.from({ length: 6 }, () => api('sandboxes', request, 503)),
  ))
    assert.equal(r.code, 'WORKER_CAPACITY_PENDING');
  await eventually(async () => (await current())?.state === 'booting');
  assert.equal(launches, 1);
  console.log(
    'PASS API authorization, oversize refusal, burst and lost provider response',
  );
  const serverId = [...servers.keys()][0];
  assert.equal((await current()).provider, native ? 'hcloud' : 'openstack');
  assert.equal((await current()).priority, multi ? 2 : 1);
  assert.deepEqual((await current()).capacity, local.capacity);
  assert.equal((await current()).cloud, multi ? 'reserve' : 'default');
  if (multi) {
    const plan = await api(route, undefined, 200, headers);
    assert.equal(plan.selection, 'lowest-estimated-cost');
    assert.deepEqual(
      plan.priorities.map((p) => p.cloud),
      ['default', 'reserve'],
    );
    assert.ok(plan.workers[0].projectedEur > 0.1);
    console.log(
      'PASS cross-cloud cost ranking and missing region before enrollment',
    );
  }
  const { publicKey, privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  // Emulate the trusted host report. The lab tests the real enrollment,
  // scheduling, storage and removal APIs without requiring Sysbox on the Mac.
  const profile = {
    kernel: '6.8.0',
    driver: 'overlay2',
    runtime: 'sysbox-runc',
    idmappedOverlay: true,
  };
  const data = {
    profile,
    worker: workerId,
    serverId,
    publicKey: publicKey.export({ format: 'pem', type: 'spki' }),
  };
  const bootstrap = { 'x-api-key': '', 'x-operator-bootstrap': job.secret };
  await api(
    route + '/enroll',
    { ...data, serverId: randomUUID() },
    403,
    bootstrap,
  );
  await api(
    route + '/enroll',
    { worker: workerId, serverId, profile: { error: 'kernel' } },
    403,
    {
      ...bootstrap,
      'x-operator-bootstrap': unique(),
    },
  );
  assert.equal((await current()).state, 'booting');
  const enrolled = await api(route + '/enroll', data, 200, bootstrap);
  assert.deepEqual((await current()).profile, profile);
  await api(route + '/enroll', data, 403, bootstrap);
  const status = JSON.stringify(await current());
  assert(
    !status.includes(job.secret) &&
      !status.includes('ticket') &&
      !status.includes('fingerprint'),
  );
  const worker = path.join(dir, 'worker');
  fs.mkdirSync(worker);
  fs.copyFileSync(pem, worker + '/ca.pem');
  fs.writeFileSync(worker + '/worker.pem', enrolled.certificate);
  fs.writeFileSync(
    worker + '/worker.key',
    privateKey.export({ format: 'pem', type: 'pkcs8' }),
  );
  fs.writeFileSync(
    worker + '/config.yml',
    JSON.stringify({
      runtime: { type: 'docker', docker: { runtime: 'sysbox-runc' } },
      mcp: { enabled: false },
      cluster: {
        role: 'worker',
        id: workerId,
        host: 'host.docker.internal',
        port: tlsPort,
        volume: '/data',
        cert: '/worker/worker.pem',
        ca: '/worker/ca.pem',
        key: '/worker/worker.key',
        capacity: enrolled.capacity,
        restoreCache: { maxMib: 1024, maxEntries: 2 },
      },
    }),
  );
  // The host runtime is simulated only in this test process. Keep Docker's
  // container creation, execution and filesystem real, using local runc.
  fs.writeFileSync(
    worker + '/runtime.cjs',
    `
    const Docker = require('/app/node_modules/dockerode');
    const create = Docker.prototype.createContainer;
    Docker.prototype.createContainer = function(opts, ...args) {
      if (opts.HostConfig.Runtime !== 'sysbox-runc') throw Error('Wrong runtime');
      return create.call(this, {
        ...opts, HostConfig: {...opts.HostConfig, Runtime: 'runc'}
      }, ...args);
    };
  `,
  );
  workerContainer = docker(
    'run',
    '--name',
    name,
    '--pull=never',
    '--platform',
    'linux/' + arch,
    '-d',
    ...(process.platform === 'linux'
      ? ['--add-host', 'host.docker.internal:host-gateway']
      : []),
    '-v',
    worker + ':/worker:ro',
    '-v',
    root + '/dist:/app/dist:ro',
    '-v',
    root + '/node_modules:/app/node_modules:ro',
    '-v',
    '/var/run/docker.sock:/var/run/docker.sock',
    '-w',
    '/worker',
    images[0],
    'node',
    '--require',
    '/worker/runtime.cjs',
    '/app/dist/main',
  );
  const creation = api('sandboxes', request, 201, { Prefer: 'wait=30' });
  const box = await creation;
  assert.equal((await current()).state, 'ready');
  console.log('PASS one-use enrollment and worker mTLS');

  assert.equal(box.metadata.workerId, workerId);
  const managed = db.collection('operator_openstack_workers');
  if (process.env.QA_AUTO_RETIRE === '1') {
    // Simulate upgrading a controller with a live worker from an older image.
    await managed.updateOne({ _id: workerId }, { $unset: { profile: '' } });
    await eventually(async () => {
      const h = await current();
      return h.heartbeat?.draining && h.blocked?.includes('drain and replace');
    });
    assert.equal((await current()).state, 'ready');
    assert.equal(deletes, 0);
    const live = await api('sandboxes/' + box.sandboxId + '/command', {
      command: 'echo still-running',
    });
    assert.equal(live.stdout.trim(), 'still-running');
    await managed.updateOne({ _id: workerId }, { $set: { profile } });
    await eventually(
      async () => (await current()).heartbeat?.draining === false,
    );
    console.log(
      'PASS legacy worker fenced while existing sandbox stays usable',
    );
  }
  await api('snapshots', { sandboxId: box.sandboxId, storage: 'local' }, 400);
  const cmd = await api('sandboxes/' + box.sandboxId + '/command', {
    command: 'echo openstack-qa > /workspace/test && cat /workspace/test',
  });
  assert.equal(cmd.stdout.trim(), 'openstack-qa');
  const snap = await api('snapshots', {
    sandboxId: box.sandboxId,
    storage: 's3',
    scope: 'workdir',
  });
  await eventually(() => objects.size > 0);
  const restored = await api('snapshots/' + snap.snapshotId + '/restore', {
    linked: true,
    ttlSeconds: 240,
  });
  assert.equal(restored.metadata.workerId, workerId);
  const check = await api('sandboxes/' + restored.sandboxId + '/command', {
    command: 'cat /workspace/test',
  });
  assert.equal(check.stdout.trim(), 'openstack-qa');
  await api('sandboxes/' + restored.sandboxId + '/stop', { save: true });
  await api('sandboxes/' + restored.sandboxId, undefined, 204, {}, 'DELETE');
  console.log(
    'PASS admission wait, Docker placement, command, pin rejection, S3 capture, restore and save',
  );
  await api(route + '/workers', {}, 409, {
    ...headers,
    'idempotency-key': unique(),
  });
  if (process.env.QA_AUTO_RETIRE === '1') {
    const start = Date.now();
    await api('sandboxes/' + box.sandboxId, undefined, 204, {}, 'DELETE');
    await wait(10000);
    assert.equal((await current()).state, 'ready');
    await eventually(async () => (await current()).state === 'removed', 60000);
    assert(Date.now() - start >= 30000);
    assert.equal(deletes, 1);
    console.log(
      'PASS automatic cooldown and verified retirement after last sandbox',
    );
  } else {
    await api(route + '/workers/' + workerId + '/drain', {}, 202, headers);
    assert.equal((await current()).heartbeat.draining, true);
    await wait(5500);
    assert.equal(deletes, 0);
    const hold = {
      sandboxId: unique(),
      metadata: { workerId },
      status: 'recovery_pending',
    };
    await db.collection('sandboxes').insertOne(hold);
    await api('sandboxes/' + box.sandboxId, undefined, 204, {}, 'DELETE');
    await wait(5500);
    assert.equal((await current()).state, 'draining');
    assert.equal(deletes, 0);
    await db.collection('sandboxes').deleteOne({ _id: hold._id });
    await eventually(async () => (await current()).state === 'removed');
    assert.equal(deletes, 1);
    assert.equal((await api(route, undefined, 200, headers)).hourlyEur, 0);
    console.log(
      'PASS cost ceiling, drain during live sandbox, recovery hold and verified removal',
    );
  }
  if (native) {
    assert.equal(servers.size, 0);
    assert.equal(launches, 1);
    console.log('PASS Hetzner SDK lifecycle with local sandbox and S3 fixture');
    return;
  }
  const idem = { ...headers, 'idempotency-key': unique() };
  const [a, b] = await Promise.all([
    api(route + '/workers', {}, 202, idem),
    api(route + '/workers', {}, 202, idem),
  ]);
  assert.equal(a.id, b.id);
  assert.equal(launches, 2);
  const machine = servers.get(a.serverId);
  const nonce = machine.metadata.operator_nonce;
  machine.metadata.operator_nonce = unique();
  await managed.updateOne({ _id: a.id }, { $inc: { created: -100000 } });
  await eventually(async () =>
    (await current()).blocked?.includes('Verification'),
  );
  assert.equal(deletes, 1);
  machine.metadata.operator_nonce = nonce;
  await eventually(async () => (await current()).state === 'removed');
  assert.equal((await current()).reason, 'Boot timed out');
  assert.equal(deletes, 2);
  const failed = await api(route + '/workers', {}, 202, {
    ...headers,
    'idempotency-key': unique(),
  });
  const rejected = servers.get(failed.serverId);
  rejected.status = 'ERROR';
  const expectedNonce = rejected.metadata.operator_nonce;
  rejected.metadata.operator_nonce = unique();
  await eventually(async () =>
    (await current()).blocked?.includes('Verification'),
  );
  assert.equal((await current()).state, 'booting');
  assert.equal(deletes, 2);
  rejected.metadata.operator_nonce = expectedNonce;
  await eventually(async () => (await current()).state === 'removed');
  assert.equal((await current()).reason, 'Nova build failed');
  assert.equal(deletes, 3);
  for (const [report, wrongImage, reason] of [
    [{ error: 'idmapped-overlay' }, false, 'idmapped-overlay'],
    [undefined, false, 'missing report'],
    [profile, true, 'Nova worker image'],
  ]) {
    const host = await api(route + '/workers', {}, 202, {
      ...headers,
      'idempotency-key': unique(),
    });
    if (wrongImage) servers.get(host.serverId).image.id = randomUUID();
    const ticket = { 'x-api-key': '', 'x-operator-bootstrap': job.secret };
    const body = {
      worker: host.id,
      serverId: host.serverId,
      profile: report,
      ...(report?.error ? {} : { publicKey: data.publicKey }),
    };
    await api(route + '/enroll', body, 422, ticket);
    await api(route + '/enroll', body, 403, ticket);
    await eventually(async () => (await current()).state === 'removed');
    assert((await current()).reason.includes(reason));
    assert.equal((await current()).joinedAt, undefined);
  }
  assert.equal(deletes, 6);
  console.log(
    'PASS incompatible host, legacy bootstrap and unexpected image removed before placement',
  );
  await api(route + '/workers', {}, 409, {
    ...headers,
    'idempotency-key': unique(),
  });
  console.log(
    'PASS idempotent launch, timeout, failed Nova build, metadata mismatch and hourly launch cap',
  );
}
run()
  .catch((e) => {
    console.error(e.message, e.stack?.split('\n').slice(1, 4).join('\n'));
    process.exitCode = 1;
  })
  .finally(async () => {
    global.fetch = original;
    if (app) await app.close();
    if (workerContainer) docker('rm', '-f', workerContainer);
    if (workerId)
      for (const id of docker(
        'ps',
        '-aq',
        '--filter',
        'label=devic-sandbox.worker',
      )
        .split('\n')
        .filter(Boolean)) {
        const owner = docker(
          'inspect',
          id,
          '--format',
          '{{index .Config.Labels "devic-sandbox.worker"}}',
        );
        if (testIds.has(owner.split('.')[0])) docker('rm', '-f', id);
      }
    for (const ref of docker(
      'image',
      'ls',
      '--format',
      '{{.Repository}}:{{.Tag}}',
      'operator-worker-cache',
    )
      .split('\n')
      .filter(Boolean)) {
      const owner = docker(
        'image',
        'inspect',
        ref,
        '--format',
        '{{index .Config.Labels "operator.restore.owner"}}',
      );
      if (testIds.has(owner.split('.')[0]))
        docker('image', 'rm', '--no-prune', ref);
    }
    s3?.close();
    hetzner?.close();
    for (const d of deps)
      if (d.exitCode === null) {
        d.kill();
        await once(d, 'exit');
      }
    process.chdir(root);
    fs.rmSync(dir, { recursive: true, force: true });
  });
