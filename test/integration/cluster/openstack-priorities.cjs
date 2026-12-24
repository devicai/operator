/** Run with node --test after yarn build. Real, isolated MongoDB. No cloud requests. */
'use strict';
const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdtempSync, rmSync } = require('node:fs');
const { createServer } = require('node:net');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { mongo } = require('mongoose');
const { OpenStackPool } = require('../../../dist/cluster/openstack/pool');
const { Nova, identity } = require('../../../dist/cluster/openstack/nova');
const { openstack } = require('../../../dist/cluster/openstack/settings');

let dir, server, client;
before(async () => {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((ok) => probe.close(ok));
  dir = mkdtempSync(join(tmpdir(), 'operator-priority-'));
  server = spawn(
    'mongod',
    [
      '--dbpath',
      dir,
      '--bind_ip',
      '127.0.0.1',
      '--port',
      String(port),
      '--nounixsocket',
      '--wiredTigerCacheSizeGB',
      '0.25',
    ],
    { stdio: 'ignore' },
  );
  await once(server, 'spawn');
  client = new mongo.MongoClient('mongodb://127.0.0.1:' + port, {
    serverSelectionTimeoutMS: 10000,
  });
  await client.connect();
});
after(async () => {
  await client?.close();
  if (server?.pid && server.exitCode === null && server.signalCode === null) {
    const done = once(server, 'exit');
    server.kill();
    await done;
  }
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const need = { slots: 1, cpus: 2, memoryMib: 1024, diskMib: 512 };
const target = (region, flavorId, hourlyEur) => ({
  region,
  flavorId,
  hourlyEur,
  imageId: randomUUID(),
  networkId: randomUUID(),
  securityGroup: 'qa-' + region,
  capacity: { slots: 2, cpus: 2, memoryMib: 3072, diskMib: 16384 },
});
const first = target('GRA11', 'd2-8', 0.04);
const second = target('SBG5', 'd2-8', 0.04);
const third = target('GRA11', 'c3-4', 0.05);

function lab(t, responses, overrides = {}, email) {
  const db = client.db(randomUUID());
  const posts = [],
    reads = [],
    deletes = [],
    instances = new Map();
  const token = randomUUID();
  const runtime = {
    workers: () => [],
    prewarmInventory: () => [],
    revoke() {},
  };
  t.mock.method(global, 'fetch', async (url, opts) => {
    const u = new URL(url);
    if (u.host === 'identity.invalid')
      return Response.json(
        {
          token: {
            project: { id: 'test' },
            expires_at: new Date(Date.now() + 3600000).toISOString(),
            catalog: [
              {
                type: 'compute',
                endpoints: ['GRA11', 'SBG5'].map((region) => ({
                  region,
                  interface: 'public',
                  url: 'https://compute.invalid/' + region,
                })),
              },
            ],
          },
        },
        { headers: { 'x-subject-token': token } },
      );
    assert.equal(opts.headers['X-Auth-Token'], token);
    const [, region, , id] = u.pathname.split('/');
    if (opts.method === 'POST') {
      const { server: s } = JSON.parse(opts.body);
      const data = JSON.parse(
        Buffer.from(s.user_data, 'base64').toString().split('\n')[1],
      );
      posts.push({
        region,
        ...s,
        ticket: JSON.parse(data.write_files[0].content).secret,
      });
      const result = responses.shift();
      if (typeof result === 'number')
        return new Response(null, { status: result });
      const uuid = randomUUID();
      instances.set(uuid, {
        region,
        id: uuid,
        name: s.name,
        status: result,
        metadata: { ...s.metadata },
        image: { id: s.imageRef },
      });
      if (result === 'lost') throw Error('Lost response');
      return Response.json({ server: { id: uuid } }, { status: 202 });
    }
    const s = instances.get(id);
    if (opts.method === 'DELETE') {
      deletes.push([region, id]);
      return new Response(null, { status: 204 }); // Nova may still list the VM.
    }
    reads.push([region, id]);
    if (id === 'detail')
      return Response.json({
        servers: [...instances.values()].filter((i) => i.region === region),
      });
    return s?.region === region
      ? Response.json({ server: s })
      : new Response(null, { status: 404 });
  });
  const pools = [];
  t.after(async () => {
    for (const p of pools) await p.stop();
  });
  function restart(changes = {}) {
    const c = openstack.parse({
      deployment: 'qa',
      projectId: 'test',
      authUrl: 'https://identity.invalid/v3',
      enrollmentUrl: 'https://controller.invalid/enroll',
      issuerCert: '/ca',
      issuerKey: '/issuer',
      priorities: [first, second, third],
      maxWorkers: 2,
      maxHourlyEur: 0.1,
      maxStartsPerHour: 3,
      ...overrides,
      ...changes,
    });
    const auth = identity(
      { OS_USERNAME: 'test', OS_PASSWORD: randomUUID() },
      c.projectId,
    );
    const pool = new OpenStackPool(c, db, runtime, new Nova(c, auth), email);
    pools.push(pool);
    return pool;
  }
  return {
    db,
    pool: restart(),
    restart,
    runtime,
    instances,
    posts,
    reads,
    deletes,
  };
}

test('verified failed build, delayed delete, regional rejection and lost POST keep one logical worker', async (t) => {
  const { pool, restart, posts, reads, deletes, instances } = lab(t, [
    'ERROR',
    409,
    'lost',
  ]);
  const key = randomUUID();
  const worker = await pool.create(key);
  const old = instances.get(worker.serverId);
  const nonce = old.metadata.operator_nonce;
  old.metadata.operator_nonce = randomUUID();
  await pool.reconcile();
  assert.equal(deletes.length, 0);
  old.metadata.operator_nonce = nonce;
  await pool.reconcile();
  assert.deepEqual(deletes, [['GRA11', old.id]]);
  await pool.reconcile();
  assert.equal((await pool.create(key)).state, 'deleting');
  assert.equal(posts.length, 1);
  instances.delete(old.id);
  await pool.reconcile();
  assert.equal((await pool.create(key)).state, 'retrying');
  assert.equal((await pool.status()).hourlyEur, 0);
  await pool.stop();
  const resumed = restart();
  await resumed.reconcile();
  assert.equal((await resumed.create(key)).state, 'retrying');
  await resumed.reconcile();
  assert.equal((await resumed.create(key)).state, 'requested');
  await resumed.reconcile();
  assert.deepEqual(reads.at(-2), ['GRA11', 'detail']);
  const current = await resumed.create(key);
  assert.equal(current.id, worker.id);
  assert.equal(current.state, 'booting');
  assert.equal(current.priority, 3);
  assert.equal(current.serverId, [...instances.keys()][0]);
  assert.deepEqual(
    current.previousAttempts.map((a) => [a.region, a.reason]),
    [
      ['GRA11', 'Nova build failed'],
      ['SBG5', 'OpenStack HTTP 409'],
    ],
  );
  assert.equal(posts.length, 3);
  for (const [i, target] of [first, second, third].entries()) {
    const s = posts[i];
    assert.equal(s.name, worker.id);
    assert.equal(s.region, target.region);
    assert.equal(s.flavorRef, target.flavorId);
    assert.equal(s.imageRef, target.imageId);
    assert.equal(s.networks[0].uuid, target.networkId);
    assert.equal(s.security_groups[0].name, target.securityGroup);
  }
  assert.equal(new Set(posts.map((s) => s.metadata.operator_nonce)).size, 3);
  assert.equal(new Set(posts.map((s) => s.ticket)).size, 3);
  await assert.rejects(
    resumed.enroll(worker.id, current.serverId, posts[0].ticket),
    { status: 403 },
  );
  const status = await resumed.status();
  assert.equal(status.hourlyEur, third.hourlyEur);
  assert(posts.every((s) => !JSON.stringify(status).includes(s.ticket)));
  await assert.rejects(resumed.create(randomUUID()), /Hourly launch limit/);
});

test('automatic demand skips undersized, expensive and missing options, even after rejection', async (t) => {
  const small = { ...first, capacity: { ...first.capacity, cpus: 1 } };
  const { pool, runtime, posts } = lab(t, [404, 'ACTIVE'], {
    auto: true,
    priorities: [
      second,
      small,
      target('SBG5', 'extra', 0.15),
      target('absent', 'small', 0.01),
      third,
    ],
    maxStartsPerHour: 2,
  });
  await pool.start();
  assert.equal(runtime.requestCapacity({ ...need, cpus: 3 }), false);
  assert.equal(runtime.requestCapacity(need), true);
  await pool.reconcile();
  await pool.reconcile();
  assert.deepEqual(
    posts.map((s) => s.flavorRef),
    ['d2-8', 'c3-4'],
  );
  const worker = (await pool.status()).workers[0];
  assert.equal(worker.priority, 5);
  assert.equal(worker.automatic, true);
  assert.equal(worker.state, 'booting');
});

test('restart always checks the original region and stops fallback if priorities changed', async (t) => {
  const { pool, restart, posts, reads, deletes, instances } = lab(t, ['lost']);
  const key = randomUUID();
  await pool.create(key);
  await pool.stop();
  const next = restart({ priorities: [second, first] });
  const old = [...instances.values()][0];
  old.status = 'ERROR';
  await next.reconcile();
  assert.deepEqual(reads[0], ['GRA11', 'detail']);
  assert.deepEqual(deletes, [['GRA11', old.id]]);
  instances.clear();
  await next.reconcile();
  assert.equal((await next.create(key)).state, 'removed');
  assert.equal(posts.length, 1);
});

test('stops at the hourly start limit across attempts', async (t) => {
  const { pool, posts } = lab(t, [409, 409], { maxStartsPerHour: 2 });
  const key = randomUUID();
  await pool.create(key);
  await pool.reconcile();
  await pool.reconcile();
  assert.equal(
    (await pool.create(key)).fallbackStopped,
    'Hourly launch limit reached',
  );
  assert.equal(posts.length, 2);
  await assert.rejects(pool.create(randomUUID()), /Hourly launch limit/);
});

test('a failed attempt cannot consume the budget of an existing worker', async (t) => {
  const { pool, posts } = lab(t, ['ACTIVE', 409], {
    maxHourlyEur: 0.08,
    priorities: [first, third],
  });
  await pool.create(randomUUID());
  const key = randomUUID();
  await pool.create(key);
  await pool.reconcile();
  assert.equal(
    (await pool.create(key)).fallbackStopped,
    'No further eligible priority',
  );
  assert.equal((await pool.status()).hourlyEur, 0.04);
  assert.equal(posts.length, 2);
});

for (const code of [401, 403, 413, 429, 503])
  test('no fallback for HTTP ' + code, async (t) => {
    const { pool, posts } = lab(t, [code]);
    const key = randomUUID();
    await pool.create(key);
    await pool.reconcile();
    await pool.reconcile();
    assert.equal(
      (await pool.create(key)).state,
      code === 503 ? 'requested' : 'rejected',
    );
    assert.equal(posts.length, 1);
  });

test('reserves the cheapest remaining slot when satisfying the minimum', async (t) => {
  const { pool, posts } = lab(t, ['ACTIVE'], {
    priorities: [third, first],
    maxHourlyEur: 0.08,
    minWorkers: 2,
    auto: true,
  });
  await pool.start();
  await pool.reconcile();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].flavorRef, first.flavorId);
  assert.equal((await pool.status()).workers[0].priority, 2);
});

test('a pending automatic retry stops when auto is disabled during restart', async (t) => {
  const { pool, posts, instances, restart } = lab(t, ['ERROR'], {
    auto: true,
    minWorkers: 1,
  });
  await pool.start();
  await pool.reconcile();
  assert.equal((await pool.status()).workers[0].state, 'deleting');
  instances.clear();
  await pool.reconcile();
  assert.equal((await pool.status()).workers[0].state, 'retrying');
  await pool.stop();
  const next = restart({ auto: false, minWorkers: 0 });
  await next.reconcile();
  assert.equal(
    (await next.status()).workers[0].fallbackStopped,
    'Automatic scaling disabled',
  );
  assert.equal(posts.length, 1);
});

test('a pending automatic retry stops when capacity has become available', async (t) => {
  const { pool, posts, instances, runtime } = lab(t, ['ERROR'], { auto: true });
  await pool.start();
  runtime.requestCapacity(need);
  await pool.reconcile();
  await pool.reconcile();
  assert.equal((await pool.status()).workers[0].state, 'deleting');
  instances.clear();
  await pool.reconcile();
  runtime.prewarmInventory = () => [
    {
      id: 'static',
      used: { slots: 0, cpus: 0, diskMib: 0, memoryMib: 0 },
      capacity: first.capacity,
      freeDiskMib: 8192,
      draining: false,
    },
  ];
  await pool.reconcile();
  assert.equal(
    (await pool.status()).workers[0].fallbackStopped,
    'Capacity already available',
  );
  assert.equal(posts.length, 1);
});

for (const mode of ['observe', 'proactive']) {
  test('local first with ' + mode + ' forecasts preserves real demand and launch limits', async (t) => {
    const { pool, posts, runtime } = lab(t, ['ACTIVE'], {
      auto: true,
      maxWorkers: 1,
      maxStartsPerHour: 1,
      forecast: { mode, horizonSeconds: 30, historyWindows: 2, minWindows: 2 },
    });
    const w = {
      id: 'local',
      capacity: { slots: 5, cpus: 10, memoryMib: 5120, diskMib: 4000 },
      used: { slots: 4, cpus: 8, memoryMib: 4096, diskMib: 2048 },
      freeDiskMib: 4096,
    };
    runtime.prewarmInventory = () => [w];
    let clock = Date.now();
    t.mock.method(Date, 'now', () => clock);
    await pool.start();
    await pool.reconcile();
    for (let i = 0; i < 2; i++) {
      runtime.onPortableStart(need);
      runtime.onPortableStart(need);
      clock += 30000;
      await pool.reconcile();
    }
    const status = await pool.status();
    assert.equal(status.forecast.recommend, true);
    assert.equal(status.forecast.probabilityPercent, 100);
    assert.equal(posts.length, mode === 'observe' ? 0 : 1);
    if (mode === 'proactive') assert.equal(status.workers[0].predicted, true);
    w.used.slots = 5;
    for (let i = 0; i < 8; i++) assert.equal(runtime.requestCapacity(need), true);
    await pool.reconcile();
    assert.equal(posts.length, 1);
  });
}

test('a pending S3 publication blocks drain across a controller restart, even after the slot clears', async (t) => {
  const { db, pool, runtime, restart, instances, deletes } = lab(t, ['ACTIVE']);
  const worker = await pool.create(randomUUID());
  const volume = randomUUID();
  const box = randomUUID();
  const snapshot = randomUUID();
  const heartbeat = { id: worker.id, used: { slots: 0 }, draining: true };
  runtime.workers = runtime.prewarmInventory = () => [heartbeat];
  runtime.authorize = () => {};
  let empty = false;
  runtime.confirmEmpty = async (id, disk) => {
    assert.equal(id, worker.id);
    assert.equal(disk, volume);
    return empty;
  };
  await db
    .collection('operator_openstack_workers')
    .updateOne(
      { _id: worker.id },
      { $set: { state: 'ready', volume, joined: Date.now() } },
    );
  await db.collection('sandboxes').insertOne({
    sandboxId: box,
    status: 'stopped',
    metadata: { workerId: worker.id },
  });
  await db.collection('snapshots').insertOne({
    snapshotId: snapshot,
    saveState: 'saving',
    pendingSave: { sandbox: box },
  });
  await pool.drain(worker.id);
  await pool.stop();
  const resumed = restart();
  const state = async () => (await resumed.status()).workers[0];
  await resumed.reconcile();
  assert.equal((await state()).state, 'draining');
  assert.match((await state()).blocked, /saves/);
  assert.equal(deletes.length, 0);
  await db
    .collection('snapshots')
    .updateOne(
      { snapshotId: snapshot },
      { $set: { saveState: 'idle' }, $unset: { pendingSave: '' } },
    );
  await resumed.reconcile();
  assert.equal((await state()).state, 'draining');
  assert.equal(deletes.length, 0);
  empty = true;
  await resumed.reconcile();
  assert.deepEqual(deletes, [['GRA11', worker.serverId]]);
  instances.clear();
  await resumed.reconcile();
  assert.equal((await state()).state, 'removed');
});

test('only an owned ACTIVE server with the selected image receives a private forward grant', async (t) => {
  const { execFileSync } = require('node:child_process');
  const { existsSync, readFileSync } = require('node:fs');
  const directory = mkdtempSync(join(dir, 'grants-'));
  const controllerCa = join(directory, 'ca.pem');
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
      '/CN=test',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-keyout',
      join(directory, 'key'),
      '-out',
      controllerCa,
    ],
    { stdio: 'ignore' },
  );
  const { pool, instances, posts } = lab(t, ['BUILD'], {
    enrollmentUrl: 'https://localhost:19444/api/v1/cluster/openstack/enroll',
    bootstrap: {
      controllerCa,
      host: 'localhost',
      restoreCache: { maxMib: 128 },
      images: { 'node:24': 'sha256:' + '1'.repeat(64) },
      forward: {
        directory,
        network: 'ext',
        source: '192.0.2.1',
        publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI' + 'a'.repeat(43),
      },
    },
  });
  const worker = await pool.create(randomUUID());
  const grant = join(directory, worker.serverId + '.json');
  const instance = instances.get(worker.serverId);
  instance.addresses = { ext: [{ addr: '8.8.8.8', version: 4 }] };
  await pool.reconcile();
  assert.equal(existsSync(grant), false);
  instance.status = 'ACTIVE';
  instance.image.id = randomUUID();
  await pool.reconcile();
  assert.equal(existsSync(grant), false);
  instance.image.id = first.imageId;
  const nonce = instance.metadata.operator_nonce;
  instance.metadata.operator_nonce = randomUUID();
  await pool.reconcile();
  assert.equal(existsSync(grant), false);
  instance.metadata.operator_nonce = nonce;
  await pool.reconcile();
  const data = readFileSync(grant, 'utf8');
  assert.equal(data.includes(posts[0].ticket), false);
  assert.equal(JSON.parse(data).id, worker.serverId);
  instance.status = 'ERROR';
  await pool.reconcile();
  assert.equal(existsSync(grant), false);
});

test('worker mail survives restart, confirms deletion, deduplicates pressure and retries SMTP separately', async (t) => {
  const { WorkerMailer } = require('../../../dist/cluster/worker-mailer');
  const { workerEmail } = require('../../../dist/cluster/email-config');
  const email = workerEmail.parse({
    from: 'from@example.org', to: ['ops@example.org'],
    smtp: { host: 'test.invalid', port: 465, security: 'tls', auth: false }, capacity: {},
  });
  const { db, pool, runtime, instances, deletes } = lab(t, ['ACTIVE'], {}, email);
  const c = {cluster: {role:'control-plane', email, openstack:{deployment:'qa'}}};
  const hosts = db.collection('operator_openstack_workers');
  const capacity = {slots:5,cpus:4,memoryMib:4096,diskMib:20480};
  let used = {slots:4,cpus:0,memoryMib:0,diskMib:0};
  const local = () => ({id:'local',used,capacity});
  const cloud = await pool.create(randomUUID());
  const volume = randomUUID();
  let active = true;
  const remote = {id:cloud.id,used:{...used,slots:0},capacity,volume,draining:true};
  runtime.workers = () => active ? [local(),remote] : [];
  runtime.prewarmInventory = () => [remote];
  runtime.authorize = () => {};
  runtime.confirmEmpty = async () => true;
  const sent = [];
  let down = true;
  function restart() {
    const service = new WorkerMailer({db}, c, runtime);
    t.mock.method(service.smtp, 'sendMail', async message => {
      if (down) throw Error('simulated outage');
      sent.push(message);
      return {rejected:[]};
    });
    return service;
  }
  const first = restart();
  await first.onApplicationBootstrap();
  await first.onModuleDestroy();
  const box = await hosts.findOne({_id:cloud.id});
  await pool.change(box,{state:'ready',joined:Date.now(),volume});
  const before = restart();
  await before.sample();
  await before.deliver();
  await before.onModuleDestroy();
  assert.equal(sent.length,0);
  assert.equal((await hosts.findOne({_id:cloud.id})).emailQueue[0].attempts,1);
  await pool.drain(cloud.id);
  await pool.reconcile();
  assert.equal(deletes.length,1);
  assert.equal((await hosts.findOne({_id:cloud.id})).emailQueue.length,1);
  instances.clear();
  await pool.reconcile();
  assert.equal((await hosts.findOne({_id:cloud.id})).emailQueue.length,2);
  const service = restart();
  down = false;
  await service.deliver();
  assert.equal(sent.length,0);
  for (const store of [hosts,db.collection('operator_worker_capacity')])
    await store.updateMany({'emailQueue.0.due':{$exists:true}}, {$set:{'emailQueue.0.due':0}});
  await service.deliver();
  await service.deliver();
  assert.deepEqual(sent.map(x=>x.subject.split(' ').at(-1)), ['started','reached','stopped']);
  assert.match(sent[1].text,/slots 4\/5/);
  active=false;
  await service.sample();
  active=true;
  await service.sample();
  await service.deliver();
  assert.equal(sent.length,3);
  used={...used,slots:2};
  await service.sample();
  used={...used,cpus:4};
  await service.sample();
  await service.deliver();
  assert.equal(sent.length,4);
  assert.match(sent[3].text,/cpus 4\/4/);
  await service.onModuleDestroy();
});

test('partial SMTP acceptance retries just the failed recipient', async (t) => {
  const { WorkerMailer } = require('../../../dist/cluster/worker-mailer');
  const { workerEmail } = require('../../../dist/cluster/email-config');
  const email = workerEmail.parse({
    from:'from@example.org', to:['a@example.org','b@example.org'],
    smtp:{host:'relay.invalid',security:'starttls',port:587,auth:false},capacity:{},
  });
  const db=client.db(randomUUID());
  const capacity={slots:1,memoryMib:512,diskMib:4096,cpus:1};
  const service=new WorkerMailer({db},{cluster:{role:'control-plane',email}},
    {workers:()=>[{id:'local',used:capacity,capacity}]});
  const sent=[];
  t.mock.method(service.smtp,'sendMail',async message=>{
    sent.push(message.bcc);
    return sent.length===1 ? {accepted:email.to.slice(0,1),rejected:email.to.slice(1)} : {rejected:[]};
  });
  await service.sample();
  await service.deliver();
  const alerts = db.collection('operator_worker_capacity');
  assert.ok(!JSON.stringify(await alerts.findOne({})).includes('example.org'));
  await alerts.updateOne({},{$set:{'emailQueue.0.due':0}});
  await service.deliver();
  await service.deliver();
  assert.deepEqual(sent,[email.to,['b@example.org']]);
  await service.onModuleDestroy();
});
