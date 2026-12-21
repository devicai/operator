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
const { Clouds } = require('../../../dist/cluster/openstack/clouds');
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

function lab(t, responses, overrides = {}, extraCredentials = {}) {
  const db = client.db(randomUUID());
  const posts = [],
    reads = [],
    deletes = [],
    instances = new Map();
  const token = randomUUID();
  const remoteToken = randomUUID();
  const credentials = {
    ...extraCredentials,
    OS_USERNAME: 'test',
    OS_PASSWORD: randomUUID(),
    OPERATOR_OS_RESERVE_APPLICATION_CREDENTIAL_ID: randomUUID(),
    OPERATOR_OS_RESERVE_APPLICATION_CREDENTIAL_SECRET: randomUUID(),
  };
  const calls = [];
  const runtime = {
    workers: () => [],
    prewarmInventory: () => [],
    revoke() {},
  };
  t.mock.method(global, 'fetch', async (url, opts) => {
    const u = new URL(url);
    const remote = u.host.startsWith('reserve-');
    const cloud = remote ? 'reserve' : 'default';
    const prefix = remote ? 'reserve-' : '';
    if (u.host === prefix + 'identity.invalid') {
      const auth = JSON.parse(opts.body).auth;
      if (remote) {
        assert.deepEqual(auth.identity.methods, ['application_credential']);
        assert.equal(
          auth.identity.application_credential.secret,
          credentials.OPERATOR_OS_RESERVE_APPLICATION_CREDENTIAL_SECRET,
        );
      } else {
        assert.deepEqual(auth.identity.methods, ['password']);
        assert.equal(
          auth.identity.password.user.password,
          credentials.OS_PASSWORD,
        );
      }
      return Response.json(
        {
          token: {
            project: { id: remote ? 'other' : 'test' },
            expires_at: new Date(Date.now() + 3600000).toISOString(),
            catalog: [
              {
                type: 'compute',
                endpoints: ['GRA11', 'SBG5'].map((region) => ({
                  region,
                  interface: 'public',
                  url: 'https://' + prefix + 'compute.invalid/' + region,
                })),
              },
            ],
          },
        },
        { headers: { 'x-subject-token': remote ? remoteToken : token } },
      );
    }
    assert.equal(u.host, prefix + 'compute.invalid');
    assert.equal(opts.headers['X-Auth-Token'], remote ? remoteToken : token);
    calls.push([cloud, opts.method]);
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
        cloud,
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
        servers: [...instances.values()].filter(
          (i) => i.region === region && i.cloud === cloud,
        ),
      });
    return s?.region === region && s.cloud === cloud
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
    const pool = new OpenStackPool(c, db, runtime, new Clouds(c, credentials));
    pools.push(pool);
    return pool;
  }
  return {
    pool: restart(),
    db,
    calls,
    credentials,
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

const reserve = {
  name: 'reserve',
  authUrl: 'https://reserve-identity.invalid/v3',
  projectId: 'other',
};
const remote = { ...first, cloud: 'reserve', imageId: randomUUID() };
const both = { clouds: [reserve], priorities: [first, remote] };

test('cross-cloud fallback pins the original provider for a lost POST and cleanup after restart', async (t) => {
  const { pool, restart, calls, posts, instances, db, credentials } = lab(
    t,
    [409, 'lost'],
    both,
  );
  const key = randomUUID();
  const firstTry = await pool.create(key);
  assert.equal(firstTry.state, 'retrying');
  await pool.reconcile();
  const secondTry = await pool.create(key);
  assert.equal(secondTry.state, 'requested');
  assert.equal(secondTry.id, firstTry.id);
  assert.equal(secondTry.cloud, 'reserve');
  assert.equal(secondTry.previousAttempts[0].cloud, 'default');
  assert.equal(posts[1].imageRef, remote.imageId);
  assert.notEqual(posts[0].ticket, posts[1].ticket);
  await pool.stop();

  // Remove the attempted target, keeping only the credentials for cleanup.
  const resumed = restart({ priorities: [first] });
  await resumed.reconcile();
  const vm = [...instances.values()][0];
  const worker = await resumed.create(key);
  assert.equal(worker.serverId, vm.id);
  assert.equal(worker.state, 'booting');
  vm.status = 'ERROR';
  await resumed.reconcile();
  assert.equal((await resumed.create(key)).state, 'deleting');
  instances.delete(vm.id);
  await resumed.reconcile();
  assert.equal((await resumed.create(key)).state, 'removed');
  assert.deepEqual(calls.slice(0, 2), [
    ['default', 'POST'],
    ['reserve', 'POST'],
  ]);
  assert.ok(calls.slice(2).every(([name]) => name === 'reserve'));
  assert.ok(calls.some(([, method]) => method === 'DELETE'));
  assert.equal(posts.length, 2);
  const saved = await db.collection('operator_openstack_workers').findOne({});
  assert.equal(saved.project, 'other');
  assert.equal(saved.history[0].project, 'test');
  const persisted = JSON.stringify([saved, await resumed.status()]);
  for (const secret of [
    credentials.OS_PASSWORD,
    credentials.OPERATOR_OS_RESERVE_APPLICATION_CREDENTIAL_SECRET,
    posts[0].ticket,
    posts[1].ticket,
  ])
    assert.equal(persisted.includes(secret), false);
});

test('missing or repointed accounts fail closed before contacting any other cloud', async (t) => {
  const { pool, restart, calls } = lab(t, ['ACTIVE'], {
    ...both,
    priorities: [remote, first],
  });
  await pool.create(randomUUID());
  await pool.stop();
  for (const clouds of [
    [],
    [{ ...reserve, projectId: 'changed' }],
    [{ ...reserve, authUrl: 'https://changed.invalid/v3' }],
  ]) {
    const next = restart({ clouds, priorities: [first] });
    await assert.rejects(next.start(), /Drain|Missing cloud/);
  }
  assert.deepEqual(calls, [['reserve', 'POST']]);
});

test('lost response without a matching server never falls through to another account', async (t) => {
  const { pool, calls, instances } = lab(t, ['lost'], both);
  const key = randomUUID();
  await pool.create(key);
  instances.clear();
  await pool.reconcile();
  await pool.reconcile();
  assert.equal((await pool.create(key)).state, 'requested');
  assert.deepEqual(calls, [
    ['default', 'POST'],
    ['default', 'GET'],
    ['default', 'GET'],
  ]);
});

test('hourly and launch limits are shared across accounts', async (t) => {
  const { pool, posts } = lab(t, [409, 'ACTIVE'], {
    ...both,
    maxHourlyEur: 0.06,
    maxStartsPerHour: 3,
  });
  await pool.create(randomUUID());
  await pool.reconcile();
  assert.equal((await pool.status()).hourlyEur, first.hourlyEur);
  await assert.rejects(pool.create(randomUUID()), /spend limit/);
  assert.equal(posts.length, 2);
});

test('an unsuccessful POST uses a start even if the next target is in another cloud', async (t) => {
  const { pool, posts } = lab(t, [409], { ...both, maxStartsPerHour: 1 });
  const key = randomUUID();
  await pool.create(key);
  await pool.reconcile();
  assert.equal(
    (await pool.create(key)).fallbackStopped,
    'Hourly launch limit reached',
  );
  assert.equal(posts.length, 1);
});

test('ranked automatic fallback compares billable time, preserves the spend cap and freezes quotes', async (t) => {
  const billing = { bootSeconds: 30, minimumSeconds: 60, incrementSeconds: 1 };
  const { pool, posts, restart } = lab(t, [409, 'ACTIVE'], {
    ...both,
    auto: true,
    minWorkers: 1,
    maxWorkers: 1,
    maxHourlyEur: 0.06,
    rankByCost: { workSeconds: 3600 },
    priorities: [
      { ...first, billing: { ...billing, incrementSeconds: 3600 } },
      { ...remote, hourlyEur: 0.05, billing },
    ],
  });
  await pool.reconcile();
  assert.equal(posts[0].imageRef, remote.imageId);
  await pool.reconcile();
  const { workers, priorities, selection } = await pool.status();
  assert.equal(selection, 'lowest-estimated-cost');
  assert.deepEqual(
    priorities.map((p) => p.cloud),
    ['reserve', 'default'],
  );
  assert.equal(workers[0].previousAttempts[0].cloud, 'reserve');
  assert.equal(workers[0].cloud, 'default');
  assert.equal(workers[0].projectedEur, 0.08);
  assert.equal(posts.length, 2);
  await pool.stop();
  assert.equal(
    (await restart({ rankByCost: { workSeconds: 120 } }).status()).workers[0]
      .projectedEur,
    0.08,
  );
});

test('legacy retries survive a single-project upgrade but cannot cross an unpinned account boundary', async (t) => {
  const { pool, db, restart, posts } = lab(t, [409, 'ACTIVE']);
  const key = randomUUID();
  const worker = await pool.create(key);
  await pool.stop();
  const collection = db.collection('operator_openstack_workers');
  const oldPolicy = require('node:crypto')
    .createHash('sha256')
    .update(JSON.stringify(pool.c.priorities))
    .digest('hex');
  await collection.updateOne(
    { _id: worker.id },
    {
      $unset: { cloud: '', scope: '', projectedEur: '' },
      $set: { policy: oldPolicy },
    },
  );
  const changed = restart(both);
  await assert.rejects(changed.start(), /Drain/);
  assert.equal(posts.length, 1);
  const resumed = restart();
  await resumed.reconcile();
  const current = await resumed.create(key);
  assert.equal(current.id, worker.id);
  assert.equal(current.state, 'booting');
  assert.equal(current.region, second.region);
  assert.equal(current.cloud, 'default');
  assert.equal(posts.length, 2);
});

// Opt in to the additional Go toolchain and OpenSSL requirements.
if (process.env.OPERATOR_TEST_HCLOUD === '1')
  require('./hetzner.cjs')(lab, first);
