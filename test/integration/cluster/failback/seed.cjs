// Feed to "node -" inside the disposable control-plane container. No host ports.
const assert = require('node:assert/strict');
const { setTimeout: wait } = require('node:timers/promises');
const { S3Client, CreateBucketCommand } = require('@aws-sdk/client-s3');
const { P, QA_PHASE } = process.env;
assert(P && QA_PHASE);
const a = P + '-a';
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
    const ws = await api('health/workers').catch(() => ({ workers: [] }));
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
(async () => {
  await ready([a]);
  await client.send(new CreateBucketCommand(bucket));
  const s = await api('sandboxes', { image: 'node:22-slim', ttlSeconds: 900 });
  await cmd(s, 'echo original > /workspace/marker');
  const snap = await capture(s, 's3', 'workdir');
  console.log('captured', snap.status);
  await remove(s);
  const b = await restore(snap.snapshotId, true);
  await cmd(b, 'echo confirmed > /workspace/marker');
  console.log('linked');
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
