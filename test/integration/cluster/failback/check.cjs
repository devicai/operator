const assert = require('node:assert/strict');
const { P, SANDBOX_API_KEY } = process.env;
const { setTimeout: wait } = require('node:timers/promises');
async function call(host, path, body) {
  const r = await fetch('http://' + host + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      'x-api-key': SANDBOX_API_KEY,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  assert(r.ok, path + ' HTTP ' + r.status);
  const text = await r.text();
  return text && JSON.parse(text);
}
const gate = (path) => call('127.0.0.1:8081', path);
const cp = P + '-cp:3200';
const old = P + '-old:3200';
const proxy = '127.0.0.1:8080';
const api = (host, path, body) => call(host, '/api/v1/' + path, body);
const marker = async (host, box, command) => {
  const result = await api(host, 'sandboxes/' + box.sandboxId + '/command', {
    command,
  });
  assert.equal(result.code, 0);
  return result.stdout.trim();
};
async function main(mode) {
  if (mode === 'state') return console.log(await gate('/state'));
  if (mode === 'freeze') {
    await gate('/freeze');
    assert.equal(
      (await fetch('http://' + proxy + '/health/ready')).status,
      503,
    );
    for (let i = 0; i < 120; i++) {
      const state = await gate('/state');
      assert(state.frozen && state.upstream === P + '-cp');
      if (!state.inFlight) return;
      await wait(500);
    }
    throw Error('Drain deadline exceeded');
  }
  if (mode === 'save') {
    const boxes = await api(cp, 'sandboxes?status=running');
    assert.equal(boxes.pagination.total, 1);
    const [box] = boxes.data;
    assert.equal(box.metadata.linked, true);
    await api(cp, 'sandboxes/' + box.sandboxId + '/stop', { save: true });
    return;
  }
  if (mode === 'verify' || mode === 'after') {
    const host = mode === 'verify' ? old : proxy;
    for (let i = 0; i < 60; i++) {
      const health = await call(host, '/health/ready').catch(() => null);
      if (health?.status === 'ready' && health.database === 'connected') break;
      assert(i < 59, 'standby not ready');
      await wait(500);
    }
    const snaps = await api(host, 'snapshots');
    assert.equal(snaps.pagination.total, 1);
    const [snap] = snaps.data;
    assert.equal(snap.persistVersion, 2);
    const box = await api(host, 'snapshots/' + snap.snapshotId + '/restore', {
      linked: false,
      ttlSeconds: 240,
    });
    require('node:fs').appendFileSync('/tmp/guests', box.sandboxId + '\n');
    try {
      assert.equal(
        await marker(host, box, 'cat /workspace/marker'),
        process.env.FAIL_VERIFY ? 'injected mismatch' : 'confirmed',
      );
    } finally {
      await api(host, 'sandboxes/' + box.sandboxId + '/stop', { save: false });
    }
    return;
  }
  assert.equal(mode, 'commit');
  const { downtimeMs } = await gate('/commit');
  console.log('Blocked for', downtimeMs, 'ms');
}
main(process.argv[2]).catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
