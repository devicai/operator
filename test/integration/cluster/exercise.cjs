// Feed to "node -" inside the disposable control-plane container. No host ports.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { setTimeout: wait } = require('node:timers/promises');
const WS = require('ws');
const {
  S3Client,
  CreateBucketCommand,
  ListObjectsV2Command,
} = require('@aws-sdk/client-s3');
const { P, QA_PHASE, QA_IMAGE = 'node:24' } = process.env;
assert(P && QA_PHASE);
const a = P + '-a',
  b = P + '-b';
const client = new S3Client({
  endpoint: 'http://127.0.0.1:9000',
  region: 'us-east-1',
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.MINIO_ROOT_USER,
    secretAccessKey: process.env.MINIO_ROOT_PASSWORD,
  },
});
const bucket = { Bucket: 'operator-qa' };
const file = '/tmp/cluster-fixture.json';
async function api(path, body, method = body ? 'POST' : 'GET', expected) {
  const r = await fetch('http://127.0.0.1:3200/api/v1/' + path, {
    method,
    headers: {
      'X-API-Key': process.env.SANDBOX_API_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  if (expected) {
    assert.equal(r.status, expected, path);
    return;
  }
  assert(r.ok, method + ' ' + path + ' returned ' + r.status);
  if (r.status !== 204) {
    const t = await r.text();
    return t && JSON.parse(t);
  }
}
const remove = (box) => api('sandboxes/' + box.sandboxId, undefined, 'DELETE');
const restore = (snap, linked = false) =>
  api('snapshots/' + snap + '/restore', { linked, ttlSeconds: 240 });
const capture = (box, storage, scope) =>
  api('snapshots', {
    sandboxId: box.sandboxId,
    name: 'cluster-' + storage,
    storage,
    scope,
  });
async function cmd(box, command) {
  const r = await api('sandboxes/' + box.sandboxId + '/command', { command });
  assert.equal(r.code, 0, 'guest command');
  return r.stdout.trim();
}
async function ready(wanted) {
  for (let i = 0; i < 50; i++) {
    const ws = await api('health/workers');
    if (
      ws.workers
        .map((w) => w.id)
        .sort()
        .join() === wanted.join()
    )
      return;
    await wait(500);
  }
  throw Error('Wrong worker inventory');
}
function get(host, path = '/', cookie) {
  return new Promise((ok, fail) => {
    const r = http.get(
      {
        hostname: '127.0.0.1',
        port: 8080,
        path,
        headers: { Host: host, ...(cookie ? { cookie } : {}) },
        timeout: 5000,
      },
      (s) => {
        let body = '';
        s.on('data', (d) => (body += d));
        s.on('end', () =>
          ok({ status: s.statusCode, headers: s.headers, body }),
        );
      },
    );
    r.on('error', fail);
    r.on('timeout', () => r.destroy());
  });
}
async function preview(box) {
  const svc = String.raw`const http=require('node:http'),crypto=require('node:crypto');const h=http.createServer((r,s)=>s.end(r.headers.cookie||r.url!=='/'?'dirty':'ok'));h.on('upgrade',(r,s)=>{if(r.url!='/sock'||r.headers.cookie)return s.destroy();s.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+crypto.createHash('sha1').update(r.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')+'\r\n\r\n');s.write(Buffer.from([129,2,111,107]));});h.listen(8787,'0.0.0.0')`;
  await cmd(
    box,
    'echo ' +
      Buffer.from(svc).toString('base64') +
      ' | base64 -d > /workspace/qa.cjs; nohup node /workspace/qa.cjs >/tmp/qa.log 2>&1 </dev/null &',
  );
  await wait(600);
  const u = new URL(
    (await api('sandboxes/' + box.sandboxId + '/signed-url', {})).url,
  );
  assert.equal((await get(u.host)).status, 403);
  const r = await get(u.host, '/' + u.search);
  assert.equal(r.status, 303);
  const result = await get(
    u.host,
    '/',
    r.headers['set-cookie'][0].split(';')[0],
  );
  assert(result.status === 200 && result.body === 'ok', 'signed HTTP tunnel');
  await new Promise((ok, fail) => {
    const ws = new WS('ws://127.0.0.1:8080/sock' + u.search, {
      headers: { Host: u.host },
      handshakeTimeout: 5000,
    });
    const timer = setTimeout(() => {
      ws.terminate();
      fail(Error('WebSocket timeout'));
    }, 8000);
    ws.on('error', fail);
    ws.on('message', (d) => {
      clearTimeout(timer);
      ws.terminate();
      if (d.toString() === 'ok') ok();
      else fail(Error('WebSocket response'));
    });
  });
  console.log('PASS signed HTTP and WS forwarded over worker tunnel');
  // Exercise an ordinary sandbox without a source snapshot. Policy is
  // resolved on the controller, including on an already published tunnel.
  const path = 'sandboxes/' + box.sandboxId + '/ingress';
  const opened = await api(path, { ingressAccess: 'public' }, 'PATCH');
  assert.equal(opened.publicUrlRequiresToken, false);
  assert.equal((await get(u.host)).body, 'ok');
  assert.equal(
    (await get(u.host, '/', r.headers['set-cookie'][0].split(';')[0])).body,
    'ok',
  );
  const inherited = await api(path, { ingressAccess: 'inherit' }, 'PATCH');
  assert.equal(inherited.effectiveIngressAccess, 'signed');
  assert.equal((await get(u.host)).status, 403);
  console.log(
    'PASS public override and return to signed policy on the same worker',
  );
}
const replicas = (id) => api('snapshots/' + id + '/prewarm');
async function prepared(id, version) {
  for (let attempt = 0; attempt < 110; attempt++) {
    const result = await replicas(id);
    assert(result.enabled);
    assert.equal(result.minReplicas, 1);
    if (result.ready === 1 && result.version === version) {
      assert.deepEqual(result.workers, [
        { id: a, state: 'ready' },
        { id: b, state: 'unsupported' },
      ]);
      return;
    }
    await wait(500);
  }
  throw Error('Image readiness timeout');
}
async function main() {
  if (QA_PHASE === 'bucket') {
    await client.send(new CreateBucketCommand(bucket));
    return;
  }
  if (QA_PHASE === 'adaptive') {
    await ready([a, b]);
    const seed = await api('sandboxes', { image: QA_IMAGE, ttlSeconds: 240 });
    await cmd(seed, 'echo original > /workspace/marker');
    const snap = await capture(seed, 's3', 'workdir');
    await remove(seed);
    for (const cache of ['bypass', 'built', 'hit']) {
      const session = await restore(snap.snapshotId);
      assert.equal(session.metadata.workerId, a);
      const timing = session.metadata.restoreTiming;
      assert.equal(timing.cache, cache);
      assert.equal(typeof timing.startMs, 'number');
      assert(timing.readyMs >= timing.totalMs);
      assert.equal(timing.acquireMs === undefined, cache === 'hit');
      assert.equal(timing.missSignalMs === undefined, cache === 'hit');
      if (cache !== 'hit') assert(timing.missSignalMs <= timing.reserveMs + timing.createMs + 1);
      assert.equal(await cmd(session, 'cat /workspace/marker'), 'original');
      await cmd(session, 'echo changed > /workspace/marker');
      await remove(session);
    }
    await api('snapshots/' + snap.snapshotId, undefined, 'DELETE');
    console.log('PASS adaptive direct, isolated build, then hit without downloading');
    return;
  }
  if (QA_PHASE === 'partition') {
    await ready([a, b]);
    const box = await api('sandboxes', { image: QA_IMAGE, ttlSeconds: 240 });
    assert.equal(box.metadata.workerId, a);
    await cmd(box, 'echo durable >/workspace/marker');
    fs.writeFileSync(
      '/tmp/lease.json',
      JSON.stringify({ sandboxId: box.sandboxId }),
    );
    return;
  }
  if (QA_PHASE === 'resume') {
    await ready([a, b]);
    const box = JSON.parse(fs.readFileSync('/tmp/lease.json'));
    assert.equal(await cmd(box, 'cat /workspace/marker'), 'durable');
    await remove(box);
    console.log(
      'PASS reconnect and resume original allocation after heartbeat loss',
    );
    return;
  }
  if (QA_PHASE === 'setup') {
    await ready([a, b]);
    const r = await fetch('http://127.0.0.1:3200/api/v1/health/workers');
    assert.equal(r.status, 401);
    assert(!fs.existsSync('/var/run/docker.sock'));
    await api('sandboxes', { memoryMib: 1024 }, 'POST', 503);
    const x = await api('sandboxes', {
      image: QA_IMAGE,
      exposedHttpPort: 8787,
      ttlSeconds: 240,
    });
    assert.equal(x.metadata.workerId, a);
    await cmd(x, 'export QA_PERSIST=hello');
    assert.equal(await cmd(x, 'echo "$QA_PERSIST"'), 'hello');
    const digest = await cmd(
      x,
      'head -c 2097152 /dev/urandom >/workspace/payload && sha256sum /workspace/payload',
    );
    await api('sandboxes/' + x.sandboxId + '/files', {
      path: '/workspace/check.txt',
      content: 'files-ok',
    });
    assert.equal(await cmd(x, 'cat /workspace/check.txt'), 'files-ok');
    console.log(
      'PASS authenticated inventory, capacity rejection, placement on A, persistent shell and file',
    );
    await preview(x);
    await new Promise((ok, fail) => {
      const socket = new WS('ws://127.0.0.1:3200/ws/terminal', {
        headers: { 'X-API-Key': process.env.SANDBOX_API_KEY },
      });
      const timer = setTimeout(() => {
        socket.terminate();
        fail(Error('Terminal timeout'));
      }, 12000);
      let output = '';
      socket.on('error', fail);
      socket.on('open', () =>
        socket.send(JSON.stringify({ type: 'attach', sandboxId: x.sandboxId })),
      );
      socket.on('message', (payload) => {
        const msg = JSON.parse(payload);
        if (msg.type === 'attached')
          socket.send(
            JSON.stringify({
              type: 'command',
              command: 'echo remote-terminal',
            }),
          );
        if (msg.type === 'stdout') output += msg.data;
        if (msg.type === 'done' || msg.type === 'error') {
          clearTimeout(timer);
          socket.terminate();
          if (msg.type === 'done' && output.includes('remote-terminal')) ok();
          else fail(Error('Terminal stream'));
        }
      });
    });
    console.log('PASS streamed terminal command');
    const local = await capture(x, 'local', 'full');
    assert.equal(local.remoteArtifact.pin.workerId, a);
    const s3 = await capture(x, 's3', 'workdir');
    assert(!s3.remoteArtifact.pin);
    const state = { digest, local: local.snapshotId, s3: s3.snapshotId };
    fs.writeFileSync(file, JSON.stringify(state));
    const remote = await restore(state.s3, true);
    assert.equal(remote.metadata.workerId, b);
    assert.equal(await cmd(remote, 'sha256sum /workspace/payload'), digest);
    const same = await restore(state.s3, true);
    assert(same.attachedToExisting && same.sandboxId === remote.sandboxId);
    const pinned = await restore(state.local);
    assert.equal(pinned.metadata.workerId, a);
    assert.equal(await cmd(pinned, 'sha256sum /workspace/payload'), digest);
    await api(
      'snapshots/' + state.local + '/restore',
      { linked: false },
      'POST',
      503,
    );
    await remove(pinned);
    await remove(x);
    await cmd(remote, 'echo from-b >/workspace/update');
    await api('sandboxes/' + remote.sandboxId + '/stop', { save: true });
    await remove(remote);
    console.log(
      'PASS S3 A to B, single linked owner, pinned restore A, capacity and save B',
    );
    return;
  }
  const state = JSON.parse(fs.readFileSync(file));
  if (QA_PHASE === 'offline') {
    await ready([b]);
    await api(
      'snapshots/' + state.local + '/restore',
      { linked: true },
      'POST',
      503,
    );
    const remote = await restore(state.s3);
    assert.equal(remote.metadata.workerId, b);
    assert.equal(await cmd(remote, 'cat /workspace/update'), 'from-b');
    await remove(remote);
    await api('snapshots/' + state.local, { minReplicas: 1 }, 'PATCH', 400);
    await api('snapshots/' + state.s3, { minReplicas: 3 }, 'PATCH', 400);
    await api('snapshots/' + state.s3, { minReplicas: 1 }, 'PATCH');
    const status = await replicas(state.s3);
    assert.equal(status.minReplicas, 1);
    assert.equal(status.ready, 0);
    assert.deepEqual(status.workers, [
      { id: a, state: 'offline' },
      { id: b, state: 'unsupported' },
    ]);
    state.version = status.version;
    fs.writeFileSync(file, JSON.stringify(state));
    console.log('PASS A offline, local refused, portable data available on B');
  } else if (QA_PHASE === 'replacement') {
    await ready([a, b]);
    await api(
      'snapshots/' + state.local + '/restore',
      { linked: true },
      'POST',
      503,
    );
    await prepared(state.s3, state.version);
    assert.equal((await api('sandboxes')).data.length, 0);
    console.log(
      'PASS replacement volume refused, enrolled worker warmed without user sandboxes',
    );
  } else if (QA_PHASE === 'recover') {
    await ready([a, b]);
    await prepared(state.s3, state.version);
    const pinned = await restore(state.local, true);
    assert.equal(pinned.metadata.workerId, a);
    assert.equal(
      await cmd(pinned, 'sha256sum /workspace/payload'),
      state.digest,
    );
    await cmd(pinned, 'echo pinned >/workspace/new');
    await api('sandboxes/' + pinned.sandboxId + '/stop', { save: true });
    await remove(pinned);
    const copy = await restore(state.local);
    assert.equal(await cmd(copy, 'cat /workspace/new'), 'pinned');
    await remove(copy);
    await wait(2300);
    const cloud = await restore(state.s3);
    assert.equal(cloud.metadata.workerId, a);
    assert.equal(await cmd(cloud, 'cat /workspace/update'), 'from-b');
    assert.equal(cloud.metadata.restoreTiming.cache, 'hit');
    assert.equal(cloud.metadata.restoreTiming.acquireMs, undefined);
    await cmd(cloud, 'echo dirty >/workspace/update');
    const warm = await restore(state.s3);
    assert.equal(warm.metadata.workerId, a);
    assert.equal(warm.metadata.restoreTiming.cache, 'hit');
    assert.equal(warm.metadata.restoreTiming.acquireMs, undefined);
    assert.equal(await cmd(warm, 'cat /workspace/update'), 'from-b');
    const spill = await restore(state.s3);
    assert.equal(spill.metadata.workerId, b);
    assert.equal(spill.metadata.restoreTiming.cache, 'bypass');
    await remove(spill);
    await remove(warm);
    await remove(cloud);
    console.log('PASS warm affinity, isolated copies and capacity fallback');
    const writer = await restore(state.s3, true);
    await cmd(writer, 'echo new-generation >/workspace/update');
    await api('sandboxes/' + writer.sandboxId + '/stop', { save: true });
    await remove(writer);
    await prepared(state.s3, state.version + 1);
    const next = await restore(state.s3);
    assert.equal(next.metadata.restoreTiming.cache, 'hit');
    assert.equal(await cmd(next, 'cat /workspace/update'), 'new-generation');
    await remove(next);
    await api('snapshots/' + state.s3, { minReplicas: null }, 'PATCH');
    assert.equal((await replicas(state.s3)).minReplicas, 0);
    console.log(
      'PASS saved generation automatically prepared, scoped replica override reset',
    );
    for (const [id, check] of [
      [state.s3, 'test "$(cat /workspace/update)" = from-b'],
      [state.local, 'test ! -e /workspace/new'],
    ]) {
      const current = await api('snapshots/' + id);
      assert(current.recoveryGeneration?.artifact?.key);
      const path = 'snapshots/' + id + '/rollback';
      const body = { expectedVersion: current.persistVersion };
      const recovered = await api(path, body);
      assert.equal(recovered.persistVersion, current.persistVersion + 1);
      assert.equal(
        recovered.remoteArtifact.key,
        current.recoveryGeneration.artifact.key,
      );
      await api(path, body, 'POST', 409);
      const session = await restore(id);
      await cmd(session, check);
      await remove(session);
    }
    console.log('PASS rollback replay, pinned and S3, stale rollback rejected');
    for (const id of [state.local, state.s3])
      await api('snapshots/' + id, undefined, 'DELETE');
    assert.equal((await api('snapshots')).data.length, 0);
    assert.equal((await api('sandboxes')).data.length, 0);
    assert.equal(
      (await client.send(new ListObjectsV2Command(bucket))).Contents?.length ??
        0,
      0,
    );
    console.log(
      'PASS pinned volume recovered, local write-back, portable B to A, API and bucket empty',
    );
  } else throw Error('Unrecognized phase');
}
main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(
      'FAIL',
      QA_PHASE,
      e.name,
      e.code || '',
      e.stack
        .split('\n')
        .find((l) => l.includes('at '))
        ?.trim(),
      e.name === 'AssertionError' ? e.message.split('\n')[0].slice(0, 120) : '',
    );
    process.exit(1);
  });
