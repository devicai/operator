/**
 * Run with Node 24, mongod, OpenSSL and tar. Starts a private, disposable
 * MongoDB, an in-memory S3 endpoint and a separate TLS worker on loopback.
 * The controller uses the production capture and publication code.
 */
'use strict';
const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os'),
  tls = require('node:tls'),
  http2 = require('node:http2'),
  http = require('node:http');
const assert = require('node:assert/strict');

const fromOperator = require('node:module').createRequire(
  path.join(__dirname, '../../../package.json'),
);
fromOperator('ts-node').register({
  transpileOnly: true,
  project: fromOperator.resolve('./tsconfig.json'),
});

const { randomUUID } = require('node:crypto');
const { once } = require('node:events'),
  { randomBytes } = require('node:crypto'),
  { spawn, execFileSync } = require('node:child_process'),
  { gunzipSync } = require('node:zlib');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'operator-loss-'));
process.env.HOME = dir;
process.env.AWS_EC2_METADATA_DISABLED = 'true';
// The test child only serves a private loopback connection. It never runs the received command.
function fakeWorker() {
  const fs = require('node:fs'),
    tls = require('node:tls'),
    http2 = require('node:http2');
  const [dir, mode, port, codec] = process.argv.slice(1);
  const gzip = fs.readFileSync(dir + '/test.tar.gz');
  const bytes = codec === 'zstd' ? require('node:zlib').gunzipSync(gzip) : gzip;
  const hash = require('node:crypto')
    .createHash('sha256')
    .update(bytes)
    .digest('hex');
  const cert = fs.readFileSync(dir + '/cert.pem');
  const socket = tls.connect({
    host: '127.0.0.1',
    port: +port,
    servername: 'localhost',
    cert,
    key: fs.readFileSync(dir + '/key.pem'),
    ca: cert,
    ALPNProtocols: ['operator/1'],
  });
  setTimeout(() => process.exit(1), 10000).unref();
  socket.once('secureConnect', () => {
    const session = http2.performServerHandshake(socket, {
      settings: { maxConcurrentStreams: 128 },
    });
    session.on('error', () => session.destroy());
    session.on('stream', (req, headers) => {
      req.on('error', () => {});
      const body = [];
      req.on('data', (part) => body.push(part));
      req.on('end', () => {
        if (headers[':path'] !== '/capture') return req.end('null');
        if (mode === 'before') return process.exit(0);
        const { saveId } = JSON.parse(Buffer.concat(body));
        const meta =
          mode === 'missing'
            ? {}
            : {
                'operator-capture-version': '2',
                'operator-save-id': mode === 'stale' ? 'stale' : saveId,
                'operator-capture-size':
                  mode === 'malformed' ? '0' : String(bytes.length),
                'operator-capture-sha256': hash,
              };
        req.respond({ ':status': 200, ...meta });
        if (mode === 'altered') bytes[52] ^= 1;
        if (mode === 'short')
          return req.end(bytes.subarray(0, bytes.length - 1));
        if (mode === 'extra')
          return req.end(Buffer.concat([bytes, Buffer.from([1])]));
        if (mode === 'empty') return req.end();
        if (mode !== 'kill' && mode !== 'close') return req.end(bytes);
        req.write(bytes.subarray(0, 65536), () =>
          setTimeout(() => {
            if (mode === 'close') session.destroy();
            else process.kill(process.pid, 'SIGKILL');
          }, 25),
        );
      });
    });
  });
}
(async () => {
  let remote, s3, db, daemon;
  try {
    const { Link } = fromOperator('./src/cluster/wire'),
      { RemoteBox } = fromOperator('./src/cluster/remote-box'),
      { SnapshotsService } = fromOperator('./src/snapshots/snapshots.service'),
      { RemoteSnapshots } = fromOperator('./src/snapshots/remote-snapshots');
    const mongoose = fromOperator('mongoose');
    const net = require('node:net');
    const tcp = net.createServer();
    tcp.listen(0, '127.0.0.1');
    await once(tcp, 'listening');
    const port = tcp.address().port;
    await new Promise((resolve) => tcp.close(resolve));
    const data = path.join(dir, 'mongo');
    fs.mkdirSync(data);
    daemon = spawn(
      'mongod',
      [
        '--bind_ip',
        '127.0.0.1',
        '--port',
        String(port),
        '--dbpath',
        data,
        '--logpath',
        path.join(dir, 'mongod.log'),
        '--wiredTigerCacheSizeGB',
        '0.25',
      ],
      { stdio: 'ignore' },
    );
    const dbName = 'test_' + randomUUID().replaceAll('-', '');
    db = mongoose.createConnection(
      'mongodb://127.0.0.1:' + port + '/' + dbName,
      { serverSelectionTimeoutMS: 10000 },
    );
    await db.asPromise();
    assert.equal(daemon.exitCode, null);
    const snapshots = db.model(
      'Snapshot',
      fromOperator('./src/schemas/snapshot.schema').SnapshotSchema,
    );
    const sandboxes = db.model(
      'Sandbox',
      fromOperator('./src/schemas/sandbox.schema').SandboxSchema,
    );
    const snapshotRepo = new (fromOperator(
      './src/repositories/snapshot.repository',
    ).SnapshotRepository)(snapshots, []);
    const sandboxRepo = new (fromOperator(
      './src/repositories/sandbox.repository',
    ).SandboxRepository)(sandboxes, []);
    const objects = new Map();
    let puts = 0,
      removes = 0;
    s3 = http.createServer(async (req, res) => {
      const key = req.url.split('?')[0];
      if (req.method === 'PUT') {
        puts++;
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        objects.set(key, Buffer.concat(chunks));
        return res.writeHead(200, { ETag: '"opaque"' }).end();
      }
      if (req.method === 'DELETE') {
        removes++;
        objects.delete(key);
        return res.writeHead(204).end();
      }
      if (req.method === 'GET' && objects.has(key))
        return res.end(objects.get(key));
      return res.writeHead(404).end();
    });
    s3.listen(0, '127.0.0.1');
    await once(s3, 'listening');
    const newReader = (root) =>
      new RemoteSnapshots(
        {
          enabled: true,
          bucket: 'operator-test',
          prefix: 'data/',
          endpoint: 'http://127.0.0.1:' + s3.address().port,
          accessKeyId: randomBytes(12).toString('hex'),
          secretAccessKey: randomBytes(32).toString('hex'),
        },
        root,
      );
    remote = newReader(dir);
    const file = dir + '/test.tar.gz';
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-keyout',
        dir + '/key.pem',
        '-out',
        dir + '/cert.pem',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=DNS:localhost',
      ],
      { stdio: 'ignore' },
    );
    const cert = fs.readFileSync(dir + '/cert.pem');
    const buildFile = (bytes) => {
      fs.writeFileSync(dir + '/demo.txt', randomBytes(bytes));
      execFileSync('tar', ['-czf', file, '-C', dir, 'demo.txt']);
    };
    fs.mkdirSync(dir + '/.devic-sandbox/snapshots', { recursive: true });
    let runs = 0;
    for (const [scope, codec] of [
      ['full', 'gzip'],
      ['full', 'zstd'],
      ['workdir', 'gzip'],
    ])
      for (const mode of [
        'before',
        'kill',
        'kill',
        'kill',
        'close',
        'empty',
        'missing',
        'malformed',
        'stale',
        'altered',
        'short',
        'extra',
        'complete',
      ]) {
        buildFile(4096);
        const previousTar = gunzipSync(fs.readFileSync(file));
        if (codec === 'zstd')
          fs.writeFileSync(
            file,
            require('node:zlib').zstdCompressSync(previousTar),
          );
        const prev = await remote.upload('snap1', file);
        const original = fs.readFileSync(file);
        buildFile(131072);
        puts = 0;
        removes = 0;
        const server = tls.createServer({
          key: fs.readFileSync(dir + '/key.pem'),
          cert,
          requestCert: true,
          ca: cert,
          ALPNProtocols: ['operator/1'],
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const child = spawn(
          process.execPath,
          [
            '-e',
            '(' + fakeWorker.toString() + ')()',
            dir,
            mode,
            '' + server.address().port,
            codec,
          ],
          { env: { HOME: dir }, stdio: ['ignore', 'ignore', 'inherit'] },
        );
        let client, socket;
        try {
          [socket] = await Promise.race([
            once(server, 'secureConnection'),
            once(child, 'exit').then(() => {
              throw Error('closed early');
            }),
          ]);
          client = http2.connect('https://localhost', {
            createConnection: () => socket,
          });
          client.on('error', () => client.destroy());
          const box = new RemoteBox(new Link(client), 'testbox');
          box.diff = async () => [
            { path: '/workspace/demo.txt', kind: 'added' },
          ];
          box.writeFile = async () => {};
          let snap = {
            image: 'example',
            workdir: '/workspace',
            metadata: {},
            name: 'snapshot',
            sandboxId: 'sb',
            snapshotId: 'snap1',
            snapshotPath: dir + '/.devic-sandbox/snapshots/snap1.tar.gz',
            compression: codec,
            scope,
            status: 'ready',
            persistVersion: 1,
            tarballVersion: 1,
            ownerSandboxId: 'sb',
            remoteArtifact: prev,
            saveState: 'idle',
          };
          let doc = {
            sandboxId: 'sb',
            snapshotId: 'snap1',
            workdir: '/workspace',
            name: 'testbox',
            metadata: { baseVersion: 1 },
            status: 'running',
          };
          await snapshots.collection.deleteMany({});
          await sandboxes.collection.deleteMany({});
          await snapshots.collection.insertOne(snap);
          await sandboxes.collection.insertOne(doc);
          doc = await sandboxRepo.findOne({ sandboxId: 'sb' }, {});
          const service = new SnapshotsService(
            snapshotRepo,
            sandboxRepo,
            { get: async () => null },
            { cluster: { role: 'control-plane' } },
            null,
            {
              get: async () => ({
                status: 'running',
                connect: async () => box,
              }),
            },
            { isEnabled: () => false, scheduleBuild: () => {} },
          );
          service.remote = remote;
          service.logger = {
            log() {},
            warn() {},
            error(m) {
              if (mode === 'complete') console.error(m);
            },
          };
          const outcome = await service.persistToSnapshot(doc, undefined, {
            terminal: true,
          });
          snap = await snapshotRepo.findOne({ snapshotId: 'snap1' }, {});
          assert.equal(snap.saveId, undefined);
          assert.equal(snap.pendingSave, undefined);
          assert.equal(
            (await sandboxes.findOne({ sandboxId: 'sb' })).savingAttemptId,
            undefined,
          );
          const stored = objects.get(
            '/operator-test/' + snap.remoteArtifact.key,
          );
          const success = mode === 'complete';
          const lease = await remote.acquire(snap.remoteArtifact);
          try {
            const content = fs.readFileSync(lease.path);
            const raw =
              codec === 'zstd'
                ? require('node:zlib').zstdDecompressSync(content)
                : gunzipSync(content);
            const expected = success
              ? gunzipSync(fs.readFileSync(file))
              : previousTar;
            assert.ok(
              raw.equals(expected),
              'Restored tar must match the expected version',
            );
          } finally {
            await lease.release();
          }
          assert.equal(outcome, success ? 'saved' : 'failed');
          assert.equal(snap.persistVersion, success ? 2 : 1);
          assert.equal(puts, success ? 1 : 0);
          assert.equal(removes, 0);
          if (success) {
            assert.equal(snap.recoveryGeneration.artifact.key, prev.key);
            await assert.rejects(service.rollback('snap1', 2, {}));
            await sandboxes.updateOne(
              { sandboxId: 'sb' },
              { $set: { status: 'stopped' } },
            );
            await assert.rejects(service.rollback('snap1', 1, {}));
            const restored = await service.rollback('snap1', 2, {});
            assert.equal(restored.persistVersion, 3);
            assert.equal(restored.remoteArtifact.key, prev.key);
            await assert.rejects(service.rollback('snap1', 2, {}));
            const id = randomUUID();
            const candidate = await remote.upload('snap1', file);
            const pending = {
              id,
              base: 3,
              creating: false,
              owner: null,
              sandbox: 'sb',
              path: restored.snapshotPath,
              artifact: candidate,
            };
            await snapshots.updateOne(
              { snapshotId: 'snap1' },
              {
                $set: {
                  saveId: id,
                  saveState: 'saving',
                  savingSandboxId: 'sb',
                  pendingSave: pending,
                },
              },
            );
            await sandboxes.updateOne(
              { sandboxId: 'sb' },
              {
                $set: {
                  savingSnapshotId: 'snap1',
                  savingAttemptId: id,
                },
              },
            );
            // Simulate process death at the storage/commit boundary.
            if (codec === 'zstd')
              objects.delete('/operator-test/' + candidate.key);
            await service.reconcileSaves();
            await service.reconcileSaves();
            const reconciled = await snapshots.findOne({ snapshotId: 'snap1' });
            assert.equal(reconciled.persistVersion, codec === 'zstd' ? 3 : 4);
            assert.equal(
              reconciled.remoteArtifact.key,
              codec === 'zstd' ? prev.key : candidate.key,
            );
            assert.equal(reconciled.saveState, 'idle');
            assert.equal(reconciled.pendingSave, undefined);
            // Check the published bytes through a fresh SDK client and empty
            // download directory. The old writer's local files cannot help.
            const freshDir = fs.mkdtempSync(path.join(dir, 'reader-'));
            const reader = newReader(freshDir);
            try {
              const copy = await reader.acquire(reconciled.remoteArtifact);
              try {
                assert.equal(path.dirname(copy.path), freshDir);
                const bytes = fs.readFileSync(copy.path);
                const tar =
                  codec === 'zstd'
                    ? require('node:zlib').zstdDecompressSync(bytes)
                    : gunzipSync(bytes);
                const expected =
                  codec === 'zstd'
                    ? previousTar
                    : gunzipSync(fs.readFileSync(file));
                assert.ok(
                  tar.equals(expected),
                  'Fresh restore after reconciliation',
                );
              } finally {
                await copy.release();
              }
              assert.deepEqual(fs.readdirSync(freshDir), []);
            } finally {
              reader.close();
              fs.rmSync(freshDir, { recursive: true, force: true });
            }
            if (codec !== 'zstd')
              assert.equal(
                (await sandboxes.findOne({ sandboxId: 'sb' })).metadata
                  .baseVersion,
                4,
              );
            await assert.rejects(
              service.journal.commit(restored, {
                ...pending,
                id: randomUUID(),
              }),
            );
            const old = reconciled.retiredArtifacts[0].artifact;
            await snapshots.updateOne(
              { snapshotId: 'snap1' },
              { $set: { 'retiredArtifacts.0.after': new Date(0) } },
            );
            await service.collectArtifacts();
            assert.equal(objects.has('/operator-test/' + old.key), false);
            assert.equal(
              objects.has('/operator-test/' + reconciled.remoteArtifact.key),
              true,
            );
            assert.equal(
              objects.has(
                '/operator-test/' + reconciled.recoveryGeneration.artifact.key,
              ),
              true,
            );
            assert.equal(
              (await snapshots.findOne({ snapshotId: 'snap1' }))
                .retiredArtifacts.length,
              0,
            );
            console.log(
              'PASS reconciliation, obsolete writer, rollback and collection',
              scope,
              codec,
            );
          }
          assert.equal(snap.saveState, 'idle');
          if (mode === 'kill' || mode === 'before') {
            if (child.exitCode === null && child.signalCode === null)
              await once(child, 'exit');
            assert.equal(child.signalCode, mode === 'kill' ? 'SIGKILL' : null);
          }
          runs++;
          if (!success) {
            assert.deepEqual(snap.remoteArtifact, prev);
            assert.deepEqual(stored, original);
          }
          console.log(
            'PASS',
            scope,
            codec,
            mode,
            outcome,
            'v' + snap.persistVersion,
            'puts=' + puts,
            'deletes=' + removes,
            'identical=true',
          );
        } finally {
          if (child.exitCode === null && child.signalCode === null)
            child.kill('SIGTERM');
          client?.destroy();
          socket?.destroy();
          server.close();
        }
      }
    console.log(runs, 'checks passed');
  } finally {
    await db?.close();
    if (daemon?.pid && daemon.exitCode === null && daemon.signalCode === null) {
      const ended = once(daemon, 'exit');
      daemon.kill('SIGTERM');
      await ended;
    }
    remote?.close();
    s3?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
