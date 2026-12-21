/** Real controller, MongoDB, OpenSSL and Go SDK. Loopback-only provider. */
'use strict';
const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const { execFileSync } = require('node:child_process');
const {
  randomUUID,
  generateKeyPairSync,
  X509Certificate,
} = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const fixture = require('./hcloud-fixture.cjs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

module.exports = (lab, nova) => {
  const dir = mkdtempSync(join(tmpdir(), 'operator-hcloud-'));
  const binary = join(dir, 'fixture');
  const issuerCert = join(dir, 'ca.pem'),
    issuerKey = join(dir, 'ca.key');
  const token = randomUUID();
  const credentials = {
    OPERATOR_HCLOUD_BIN: binary,
    OPERATOR_HCLOUD_RESERVE_TOKEN: token,
  };
  const cloud = fixture.cloud;
  const target = fixture.offer(nova.capacity, 0.03);
  const common = { issuerCert, issuerKey, clouds: [cloud] };
  before(() => {
    fixture.build(binary);
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=operator-test',
        '-keyout',
        issuerKey,
        '-out',
        issuerCert,
      ],
      { stdio: 'ignore' },
    );
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  async function api(t, handler) {
    const server = await fixture.listen(binary, token, handler);
    t.after(() => new Promise((resolve) => server.close(resolve)));
  }

  test('lost Hetzner POST survives restart, one enrollment, durable drain and confirmed absence', async (t) => {
    const id = '9007199254740993';
    let vm,
      ticket,
      creations = 0,
      deletions = 0,
      visible = false;
    await api(t, (req, body) => {
      const u = new URL(req.url, 'http://localhost');
      if (req.method === 'POST') {
        creations++;
        assert.equal(u.pathname, '/servers');
        assert.equal(body.location, target.region);
        assert.equal(body.server_type, target.flavorId);
        assert.equal(String(body.image), target.imageId);
        assert.deepEqual(body.networks, [101]);
        assert.deepEqual(body.firewalls, [{ firewall: 99 }]);
        const init = JSON.parse(body.user_data.split('\n')[1]);
        const job = JSON.parse(init.write_files[0].content);
        assert.equal(job.worker, body.name);
        assert.equal(job.url, 'https://controller.invalid/enroll');
        assert.equal(init.write_files[0].permissions, '0600');
        ticket = job.secret;
        vm = fixture.server(id, body);
        return;
      }
      if (u.pathname === '/servers') {
        assert.equal(u.searchParams.get('name'), vm.name);
        return [200, { servers: visible ? [vm] : [] }];
      }
      assert.equal(u.pathname, '/servers/' + id);
      if (req.method === 'DELETE') {
        deletions++;
        vm.status = 'deleting';
        return [200, { action: { id: 1, status: 'running' } }];
      }
      return vm
        ? [200, { server: vm }]
        : [404, { error: { code: 'not_found', message: 'gone' } }];
    });
    const {
      pool,
      restart,
      posts,
      runtime,
      db,
      credentials: env,
    } = lab(
      t,
      [409],
      {
        ...common,
        priorities: [nova, target, { ...nova, region: 'SBG5' }],
        maxWorkers: 1,
      },
      credentials,
    );
    const key = randomUUID();
    const worker = await pool.create(key);
    assert.equal(worker.state, 'retrying');
    await pool.reconcile();
    const pending = await pool.create(key);
    assert.equal(pending.state, 'requested');
    assert.equal(pending.provider, 'hcloud');
    assert.equal(pending.previousAttempts[0].provider, 'openstack');
    assert.equal(creations, 1);
    assert.equal((await pool.status()).hourlyEur, target.hourlyEur);
    await pool.stop();
    env.OPERATOR_HCLOUD_RESERVE_TOKEN = randomUUID();
    await assert.rejects(restart().status(), /Drain/);
    env.OPERATOR_HCLOUD_RESERVE_TOKEN = token;
    const next = restart();
    await next.reconcile();
    assert.equal((await next.create(key)).state, 'requested');
    await assert.rejects(next.create(randomUUID()), /spend limit/);
    visible = true;
    await next.reconcile();
    const current = await next.create(key);
    assert.equal(current.id, worker.id);
    assert.equal(current.serverId, id);
    assert.equal(current.state, 'booting');
    assert.equal(posts.length, 1);
    assert.notEqual(ticket, posts[0].ticket);
    const record = await db
      .collection('operator_openstack_workers')
      .findOne({ _id: worker.id });
    for (const secret of [ticket, token, posts[0].ticket])
      assert.ok(
        !JSON.stringify([record, await next.status()]).includes(secret),
      );
    runtime.c = { pool: 'test', port: 9443 };
    runtime.authorize = () => {};
    const profile = {
      kernel: '6.8.0',
      driver: 'overlay2',
      runtime: 'sysbox-runc',
      idmappedOverlay: true,
    };
    const { publicKey } = generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const enroll = () => next.enroll(worker.id, id, ticket, publicKey, profile);
    await assert.rejects(
      next.enroll(worker.id, '123', ticket, publicKey, profile),
      { status: 403 },
    );
    await assert.rejects(
      next.enroll(worker.id, id, posts[0].ticket, publicKey, profile),
      { status: 403 },
    );
    vm.public_net.firewalls[0].status = 'pending';
    await assert.rejects(enroll(), { status: 503 });
    vm.public_net.firewalls[0].status = 'applied';
    const { certificate, capacity } = await enroll();
    assert.equal(
      new X509Certificate(certificate).checkHost(worker.id),
      worker.id,
    );
    assert.deepEqual(capacity, target.capacity);
    await assert.rejects(enroll(), { status: 403 });
    runtime.prewarmInventory = () => [
      {
        id: worker.id,
        dockerRuntime: 'sysbox-runc',
        cacheSlots: 1,
        captureVersion: 2,
        used: { slots: 0 },
        volume: 'disk',
      },
    ];
    runtime.confirmEmpty = async () => true;
    await next.reconcile();
    assert.equal((await next.create(key)).state, 'ready');
    await next.drain(worker.id);
    const snapshots = db.collection('snapshots');
    await snapshots.insertOne({
      pendingSave: { artifact: { pin: { workerId: worker.id } } },
    });
    await next.reconcile();
    assert.equal(deletions, 0);
    await snapshots.deleteOne({
      'pendingSave.artifact.pin.workerId': worker.id,
    });
    await next.reconcile();
    await next.reconcile();
    assert.equal((await next.create(key)).state, 'deleting');
    assert.equal(deletions, 1);
    assert.equal((await next.status()).hourlyEur, target.hourlyEur);
    vm = null;
    await next.reconcile();
    assert.equal((await next.create(key)).state, 'removed');
    assert.equal((await next.status()).hourlyEur, 0);
    assert.equal(creations, 1);
  });

  test('ranked Hetzner offer falls back to Nova only after explicit unavailability', async (t) => {
    let attempts = 0;
    await api(t, (req) => {
      assert.equal(req.method, 'POST');
      attempts++;
      return [
        422,
        { error: { code: 'resource_unavailable', message: 'private detail' } },
      ];
    });
    const billing = {
      bootSeconds: 60,
      minimumSeconds: 3600,
      incrementSeconds: 3600,
    };
    const { pool, posts } = lab(
      t,
      ['ACTIVE'],
      {
        ...common,
        priorities: [
          { ...nova, billing },
          { ...target, billing },
        ],
        rankByCost: { workSeconds: 1200 },
      },
      credentials,
    );
    const key = randomUUID();
    const h = await pool.create(key);
    assert.equal(h.provider, 'hcloud');
    assert.equal(h.state, 'retrying');
    assert.equal(h.reason, 'Hetzner HTTP 422');
    await pool.reconcile();
    const current = await pool.create(key);
    assert.equal(current.id, h.id);
    assert.equal(current.provider, 'openstack');
    assert.equal(current.state, 'booting');
    assert.equal(current.previousAttempts[0].provider, 'hcloud');
    assert.equal(attempts, 1);
    assert.equal(posts.length, 1);
  });

  test('missing helper fails before reserving a billable attempt', async (t) => {
    const { pool, db } = lab(
      t,
      [],
      { ...common, priorities: [target, nova] },
      { ...credentials, OPERATOR_HCLOUD_BIN: join(dir, 'missing') },
    );
    await assert.rejects(pool.create(randomUUID()), /helper unavailable/);
    assert.equal(
      await db.collection('operator_openstack_workers').countDocuments(),
      0,
    );
  });
};
