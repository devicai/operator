// Run against a local Docker daemon and a local MongoDB and Redis. The fixture
// has no external accounts. All HTTP and MCP assertions use this run's sandbox.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { execFileSync } = require('node:child_process');
const { createPublicKey, createHash } = require('node:crypto');
const { randomUUID, randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { NestFactory } = require('@nestjs/core');
const { getConnectionToken } = require('@nestjs/mongoose');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const {
  StreamableHTTPClientTransport,
} = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { parse, stringify } = JSON;
const repo = path.resolve(__dirname, '../..');
async function test() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'operator-browser-'));
  const cookie = randomBytes(24).toString('hex'),
    storageValue = randomBytes(24).toString('hex'),
    image =
      process.env.QA_BROWSER_IMAGE || 'devic-workspace-browser:two-users-qa';
  const db = 'browser_qa_' + randomUUID().replaceAll('-', '');
  let accepted = false,
    documentRequests = 0,
    downloaded = false,
    app,
    client,
    sandboxId,
    plainId,
    restoredId,
    snapshotId,
    origin;
  const cert = path.join(temp, 'cert.pem'),
    priv = path.join(temp, 'key.pem');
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
      '/CN=host.docker.internal',
      '-keyout',
      priv,
      '-out',
      cert,
    ],
    { stdio: 'ignore' },
  );
  const pem = await fs.readFile(cert);
  const spki = createHash('sha256')
    .update(createPublicKey(pem).export({ format: 'der', type: 'spki' }))
    .digest('base64');
  const fixtureImage = 'devic-browser-tls-qa:' + randomUUID();
  await fs.writeFile(
    path.join(temp, 'wrapper'),
    '#!/bin/sh\nexec /usr/bin/chromium-fixture --ignore-certificate-errors-spki-list=' +
      spki +
      ' "--host-resolver-rules=MAP missing.fixture.invalid ~NOTFOUND" "$@"\n',
  );
  await fs.writeFile(
    path.join(temp, 'Dockerfile'),
    [
      'FROM ' + image,
      'USER root',
      'RUN mv /usr/bin/chromium-headless-shell /usr/bin/chromium-fixture',
      'COPY --chmod=755 wrapper /usr/bin/chromium-headless-shell',
      'USER 1000:18080',
    ].join('\n'),
  );
  await fs.writeFile(
    path.join(temp, '.dockerignore'),
    '*\n!Dockerfile\n!wrapper\n',
  );
  execFileSync('docker', ['build', '-t', fixtureImage, temp], {
    stdio: 'ignore',
  });
  const site = https.createServer(
    { cert: pem, key: await fs.readFile(priv) },
    async (req, res) => {
      documentRequests++;
      const auth = req.headers.cookie === 'qa=' + cookie;
      if (req.url === '/status') {
        res.setHeader('Content-Type', 'text/html');
        res.end(
          auth
            ? '<title>Cookie only</title><script>if(localStorage.getItem("qa") === ' +
                JSON.stringify(storageValue) +
                ') document.title="Signed in"</script>'
            : '<title>Guest</title>',
        );
        return;
      }
      if (req.url === '/cursor' || req.url === '/cursor?step=2') {
        res.setHeader('content-type', 'text/html');
        res.end(`<body style="height:300vh"><input aria-label="Draft" style="position:fixed;top:12%;left:10%">
          <label id="location" style="position:fixed;bottom:0">At top</label><input aria-labelledby="location">
          <a style="position:fixed;top:60%;left:70%" href="/cursor?step=2#part">Next</a>
          <script>onscroll=()=>document.querySelector('#location').textContent='Scrolled';
            document.querySelector('[aria-label]').oninput=(e)=>e.target.setAttribute('aria-label','Edited draft');</script>`);
        return;
      }
      if (req.url === '/login-redirect') {
        res.setHeader('content-type', 'text/html');
        res.end(
          '<body style="background:#569">Opening sign-in<script>setTimeout(() => location.replace("/credentials"), 1500)</script>',
        );
        return;
      }
      if (req.url === '/credentials') {
        res.setHeader('content-type', 'text/html');
        res.end(`<label for="account">Work email</label><input id="account" type="email">
          <span id="pw-label">Passphrase</span><input id="pw" type="password" aria-labelledby="pw-label">
          <input type="hidden" name="hidden"><input disabled name="disabled">
          <script>pw.onchange=() => { if (account.value === 'user@example.test' && pw.value === 'test-only-password') {
            pw.remove(); const next = document.createElement('input'); next.placeholder = 'Verification code'; document.body.append(next);
          } }</script>`);
        return;
      }
      if (req.url === '/' || req.url === '/start') {
        res.setHeader(
          'Set-Cookie',
          'qa=' + cookie + '; HttpOnly; SameSite=Lax; Path=/',
        );
        res.setHeader('Content-Type', 'text/html');
        res.end(
          '<title>Document exchange</title><script>localStorage.setItem("qa",' +
            JSON.stringify(storageValue) +
            ');sessionStorage.setItem("temporary","session only")</script><form method="post" action="/receive" enctype="multipart/form-data"><input type="file" name="document"><button>Submit</button></form>',
        );
        return;
      }
      if (!auth) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.url === '/receive') {
        const parts = [];
        for await (const part of req) parts.push(part);
        accepted = Buffer.concat(parts).includes(
          Buffer.from('document-from-terminal'),
        );
        res.setHeader('Content-Type', 'text/html');
        res.end(
          '<title>Uploaded</title><a href="/download">Download processed document</a>',
        );
        return;
      }
      if (req.url === '/download' && accepted) {
        downloaded = true;
        res.setHeader(
          'Content-Disposition',
          'attachment; filename="result.txt"',
        );
        res.end('processed document-from-terminal');
        return;
      }
      res.writeHead(404);
      res.end();
    },
  );
  const otherSite = https.createServer(
    { cert: pem, key: await fs.readFile(priv) },
    (_req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end(
        '<title>Loading</title><script>document.title=localStorage.getItem("qa")===null?"Empty":"Unexpected entry"</script>',
      );
    },
  );
  try {
    await new Promise((resolve) => site.listen(0, resolve));
    await new Promise((resolve) => otherSite.listen(0, resolve));
    const fixture =
      'https://host.docker.internal:' + site.address().port + '/start';
    await fs.writeFile(
      path.join(temp, 'config.yml'),
      stringify({
        server: { basePath: '/api/v1' },
        database: {
          provider: 'mongodb',
          uri: 'mongodb://127.0.0.1:27017/' + db,
        },
        redis: { url: 'redis://127.0.0.1:6379/13' },
        runtime: {
          type: 'docker',
          docker: {
            socketPath:
              process.env.DOCKER_SOCKET ||
              path.join(os.homedir(), '.docker/run/docker.sock'),
            runtime: 'runc',
            network: 'bridge',
            images: { allowlist: [fixtureImage.split(':')[0]] },
          },
        },
        browser: { image: fixtureImage },
        defaults: {
          defaultImage: fixtureImage,
          defaultMemoryMib: 512,
          defaultCpus: 1,
          defaultTtlSeconds: 300,
          maxTtlSeconds: 600,
          ttlCheckIntervalMs: 30000,
          commandTimeoutMs: 30000,
        },
        maintenance: {
          containerSweepIntervalMs: 86400000,
          containerSweepGraceMs: 86400000,
          networkSweepGraceMs: 86400000,
        },
        mcp: { enabled: true },
        auth: { enabled: false },
        extensions: { properties: [] },
        logging: { level: 'error' },
      }),
    );
    process.chdir(temp);
    process.env.OPERATOR_BROWSER_CONTROL_KEY = randomBytes(32).toString('hex');
    app = await NestFactory.create(
      require(path.join(repo, 'dist/app.module')).AppModule,
      { logger: ['error'], abortOnError: false },
    );
    app.useWebSocketAdapter(
      new (require('@nestjs/platform-ws').WsAdapter)(app),
    );
    app.setGlobalPrefix('api/v1');
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
    client = new Client({ name: 'browser-acceptance-test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(origin + '/api/v1/mcp')),
    );
    const list = await client.listTools();
    assert(
      list.tools.some((t) => t.name === 'run_command') &&
        list.tools.some((t) => t.name === 'browser'),
    );
    const call = async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      assert(!result.isError, result.content[0]?.text);
      assert(
        !stringify(result).includes(cookie),
        'fixture cookie in MCP result',
      );
      return parse(result.content.find((c) => c.type === 'text').text);
    };
    const made = await call('create_sandbox', {
      browserEnabled: true,
      useHotPool: true,
    });
    sandboxId = made.sandboxId;
    assert(sandboxId);
    assert.equal(made.browserEnabled, true);
    const retry = await call('create_sandbox', { browserEnabled: true });
    assert.equal(retry.sandboxId, sandboxId);
    assert.equal(retry.reused, true);
    const listResponse = await fetch(origin + '/api/v1/sandboxes');
    assert(
      (await listResponse.json()).data.some(
        (s) => s.sandboxId === sandboxId && s.browserEnabled === true,
      ),
    );
    const command = async (command) => await call('run_command', { command });
    const original = await command(
      'id -u && printf document-from-terminal > /workspace/source.txt',
    );
    assert.equal(original.stdout.trim(), '1000');
    const before = await command('ps -eo comm | sort -u');
    assert(!before.stdout.includes('chromium'));
    const direct = async (route, body) => {
      const r = await fetch(origin + '/api/v1/' + route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: stringify(body),
      });
      assert(r.ok, 'request failed: ' + route + ' ' + r.status);
      return r.json();
    };
    const plain = await direct('sandboxes', {
      image: fixtureImage,
      ttlSeconds: 120,
    });
    plainId = plain.sandboxId;
    assert.equal(plain.browserEnabled, false);
    for (const enabled of [true, false]) {
      const res = await fetch(
        origin + '/api/v1/sandboxes?browserEnabled=' + enabled,
      );
      assert.deepEqual(
        (await res.json()).data.map((s) => s.sandboxId),
        [enabled ? sandboxId : plainId],
      );
    }
    const denied = await fetch(
      origin + '/api/v1/sandboxes/' + plainId + '/browser',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: stringify({ session: '0'.repeat(24), op: 'frame' }),
      },
    );
    assert.equal(denied.status, 400);
    const failedNavigation = await client.callTool({
      name: 'browser',
      arguments: {
        op: 'open',
        args: { url: 'https://missing.fixture.invalid' },
      },
    });
    assert(failedNavigation.isError);
    assert.equal(
      failedNavigation.content[0].text,
      'Error: BROWSER_DNS_NOT_RESOLVED',
    );
    const page = await call('browser', {
      op: 'navigate',
      args: { url: fixture },
    });
    assert.equal(page.title, 'Document exchange');
    const file = page.elements.find((e) => e.type === 'file');
    assert(file);
    await call('browser', {
      op: 'upload',
      args: { ref: file.ref, path: 'source.txt' },
    });
    await call('browser', {
      op: 'action',
      args: {
        type: 'click',
        ref: page.elements.find((e) => e.tag === 'button').ref,
        waitForNetwork: true,
      },
    });
    assert(accepted, 'the site accepted the upload using its HttpOnly cookie');
    const after = await call('browser', { op: 'observe' });
    assert.equal(after.title, 'Uploaded');
    await call('browser', {
      op: 'action',
      args: {
        type: 'click',
        ref: after.elements.find((e) => e.tag === 'a').ref,
      },
    });
    assert(downloaded);
    let output = '';
    for (let i = 0; i < 20; i++) {
      output = (
        await command(
          "cat /workspace/*-result.txt 2>/dev/null | tr '[:lower:]' '[:upper:]'",
        )
      ).stdout.trim();
      if (output) break;
      await delay(200);
    }
    assert.equal(output, 'PROCESSED DOCUMENT-FROM-TERMINAL');
    const permissions = await command(
      'test ! -x /run/devic-browser && test ! -w /opt/devic-browser/server.cjs && test ! -w /opt/devic-browser/client.cjs && cat /proc/self/status | sed -n "/^CapEff:/p;/^NoNewPrivs:/p"',
    );
    assert.match(permissions.stdout, /CapEff:\s+0+\b/);
    assert.match(permissions.stdout, /NoNewPrivs:\s+1/);
    const bad = await client.callTool({
      name: 'browser',
      arguments: { op: 'cookies' },
    });
    assert(bad.isError);
    const sid = 'a'.repeat(24),
      owner = 'b'.repeat(64),
      vaultKey = randomBytes(32).toString('base64');
    const privCall = async (box, session, op, args) => {
      const r = await fetch(
        origin + '/api/v1/sandboxes/' + box + '/browser/control',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-operator-browser-control':
              process.env.OPERATOR_BROWSER_CONTROL_KEY,
          },
          body: stringify({ session, op, args }),
        },
      );
      assert(r.ok, 'private route ' + op + ' ' + r.status);
      const data = await r.json();
      assert(!data.error, 'private operation ' + op);
      return data;
    };
    await direct('sandboxes/' + sandboxId + '/browser', {
      session: sid,
      op: 'open',
    });
    const requestStream = (
      args,
      credential = process.env.OPERATOR_BROWSER_CONTROL_KEY,
    ) =>
      fetch(origin + '/api/v1/sandboxes/' + sandboxId + '/browser/stream', {
        method: 'POST',
        signal: AbortSignal.timeout(20000),
        headers: {
          'content-type': 'application/json',
          'x-operator-browser-control': credential,
        },
        body: stringify({ session: sid, op: 'stream', args }),
      });
    const readStream = async (args) => {
      const response = await requestStream(args);
      assert.equal(response.status, 200);
      const lines = require('node:readline').createInterface({
        input: require('node:stream').Readable.fromWeb(response.body),
      });
      return lines[Symbol.asyncIterator]();
    };
    assert.equal((await requestStream({ fps: 11 })).status, 400);
    assert.equal((await requestStream({ fps: 5 }, 'incorrect')).status, 403);
    const liveStream = await readStream({ fps: 1 });
    const blankFrame = parse((await liveStream.next()).value);
    assert(blankFrame.screenshot);
    const firstAt = Date.now();
    assert(parse((await liveStream.next()).value).screenshot);
    assert(Date.now() - firstAt > 650, 'source respects viewer FPS');
    await privCall(sandboxId, sid, 'take_control', {
      owner,
      origin: new URL(fixture).origin,
    });
    for (
      let pending = await liveStream.next();
      !pending.done;
      pending = await liveStream.next()
    ) {
      // Only a public frame already in transit before takeover may still arrive.
      assert.deepEqual(parse(pending.value), blankFrame);
    }
    const refused = await readStream({ fps: 1 });
    assert(parse((await refused.next()).value).error);
    const priv = (args) =>
      privCall(sandboxId, sid, 'private_action', { owner, ...args });
    const opening = await priv({
      type: 'navigate',
      url: new URL('/login-redirect', fixture).href,
    });
    const privateStream = await readStream({ owner, fps: 5 });
    let form;
    let updatedImage = false;
    while (!updatedImage) {
      const { value, done } = await privateStream.next();
      if (done) break;
      const packet = parse(value);
      if (
        packet.fields &&
        packet.url === new URL('/credentials', fixture).href
      ) {
        form = packet;
      }
      if (
        form &&
        packet.screenshot &&
        packet.screenshot !== opening.screenshot
      ) {
        updatedImage = true;
      }
    }
    assert(updatedImage, 'the private screen shows the redirected login page');
    const current = await privCall(sandboxId, sid, 'private_frame', { owner });
    assert.deepEqual(current.fields, form.fields);
    assert.deepEqual(
      form.fields.map((f) => [f.label, f.type]),
      [
        ['Work email', 'email'],
        ['Passphrase', 'password'],
      ],
    );
    const [email, password] = form.fields;
    await priv({ type: 'fill', field: email.id, text: 'user@example.test' });
    const next = await priv({
      type: 'fill',
      field: password.id,
      text: 'test-only-password',
    });
    assert(next.fields.some((f) => f.label === 'Verification code'));
    assert(next.fields.every((f) => !('value' in f)));
    const stale = await fetch(
      origin + '/api/v1/sandboxes/' + sandboxId + '/browser/control',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-operator-browser-control':
            process.env.OPERATOR_BROWSER_CONTROL_KEY,
        },
        body: stringify({
          session: sid,
          op: 'private_action',
          args: { owner, type: 'fill', field: password.id, text: 'stale' },
        }),
      },
    );
    assert.equal((await stale.json()).error, 'BROWSER_FIELD_CHANGED');
    await priv({ type: 'navigate', url: new URL(fixture).origin });
    const publicFrame = await direct('sandboxes/' + sandboxId + '/browser', {
      session: sid,
      op: 'frame',
    });
    assert.equal(publicFrame.error, 'BROWSER_UNDER_MANUAL_CONTROL');
    const cookieOnly = await privCall(sandboxId, sid, 'seal_site', {
      owner,
      key: vaultKey,
    });
    assert.equal(cookieOnly.records.length, 1);
    const beforeSave = documentRequests;
    const save = await privCall(sandboxId, sid, 'seal_site', {
      owner,
      key: vaultKey,
      includeLocalStorage: true,
    });
    assert.equal(save.localStorageIncluded, true);
    assert.equal(documentRequests, beforeSave);
    assert.deepEqual(
      save.records.map((r) => [r.type || 'cookie', r.name]),
      [
        ['cookie', 'qa'],
        ['localStorage', 'qa'],
      ],
    );
    assert.notEqual(save.records[0].id, save.records[1].id);
    assert(!stringify(save).includes(cookie));
    assert(!stringify(save).includes(storageValue));
    assert(save.records.every((r) => !('value' in r)));
    await privCall(sandboxId, sid, 'release', { owner });
    while (!(await privateStream.next()).done) {
      /* drain pre-release frames */
    }
    console.log(
      'Verified continuous JPEG, rate limit, stream privacy boundaries and labeled private fields.',
    );
    const use = (op, args = {}) =>
      direct('sandboxes/' + sandboxId + '/browser', { session: sid, op, args });
    const targetUrl = new URL('/cursor?step=2#part', fixture).href;
    await use('navigate', { url: new URL('/cursor', fixture).href });
    const cues = await readStream({ fps: 1 });
    assert(parse((await cues.next()).value).screenshot);
    // A direct URL that does not match a visible link must not invent a target.
    await use('navigate', { url: new URL('/cursor#direct', fixture).href });
    for (let i = 0; i < 2; i++)
      assert(!parse((await cues.next()).value).cursor);
    await use('navigate', { url: targetUrl });
    const nextCue = async () => {
      for (let item = await cues.next(); !item.done; item = await cues.next()) {
        const packet = parse(item.value);
        if (packet.cursor) {
          assert(packet.screenshot);
          return packet.cursor;
        }
      }
      throw Error('Missing cursor');
    };
    const link = await nextCue();
    assert(link.x > 0.7 && link.x < 0.8 && link.y > 0.6 && link.y < 0.7);
    const draft = (await use('observe')).elements.find(
      (el) => el.tag === 'input',
    );
    const clickedPage = await use('action', { type: 'click', ref: draft.ref });
    const click = await nextCue();
    assert(click.x > 0.1 && click.x < 0.3 && click.y > 0.12 && click.y < 0.2);
    assert.equal(clickedPage.url, targetUrl);
    await use('action', { type: 'type', text: 'qa draft' });
    await use('action', { type: 'scroll', amount: 500 });
    await use('action', { type: 'wait', ms: 100 });
    const requestsBeforeTake = documentRequests;
    for (let i = 0; i < 2; i++) {
      const current = await privCall(sandboxId, sid, 'take_control', {
        owner,
        currentPage: true,
      });
      assert.equal(current.url, targetUrl);
      assert.equal(current.saveOrigin, new URL(fixture).origin);
      assert(current.fields.some((f) => f.label === 'Edited draft'));
      assert(current.fields.some((f) => f.label === 'Scrolled'));
    }
    assert.equal(documentRequests, requestsBeforeTake);
    assert.equal((await use('frame')).error, 'BROWSER_UNDER_MANUAL_CONTROL');
    await privCall(sandboxId, sid, 'release', { owner });
    console.log(
      'Verified link and element cursor coordinates, in-place takeover and resume without navigation.',
    );
    await use('navigate', { url: fixture });
    const routineSite = await privCall(sandboxId, sid, 'seal_current_site', {
      origin: new URL(fixture).origin,
      key: vaultKey,
      includeLocalStorage: true,
    });
    assert.equal(routineSite.records.length, 2);
    assert(routineSite.localStorageIncluded);
    assert(!stringify(routineSite).includes(storageValue));
    assert(!stringify(routineSite).includes(cookie));
    const snap = await direct('snapshots', {
      sandboxId,
      scope: 'full',
      name: 'browser-qa',
    });
    snapshotId = snap.snapshotId;
    const restored = await direct('snapshots/' + snapshotId + '/restore', {
      linked: false,
    });
    restoredId = restored.sandboxId;
    assert.equal(restored.browserEnabled, true);
    const afterRestore = await direct('sandboxes/' + restoredId + '/command', {
      command: 'cat /workspace/source.txt; test ! -x /run/devic-browser',
    });
    assert.match(afterRestore.stdout, /document-from-terminal/);
    const restoredBrowser = await direct(
      'sandboxes/' + restoredId + '/browser',
      {
        session: '1'.repeat(24),
        op: 'open',
        args: { url: fixture.replace('/start', '/status') },
      },
    );
    assert.equal(restoredBrowser.title, 'Guest');
    const beforeRestore = documentRequests;
    await privCall(restoredId, '1'.repeat(24), 'restore_profile', {
      key: vaultKey,
      records: save.records,
    });
    assert.equal(documentRequests, beforeRestore);
    const signed = await direct('sandboxes/' + restoredId + '/browser', {
      session: '1'.repeat(24),
      op: 'navigate',
      args: { url: fixture.replace('/start', '/status') },
    });
    assert.equal(signed.title, 'Signed in');
    const otherOrigin = await direct('sandboxes/' + restoredId + '/browser', {
      session: '1'.repeat(24),
      op: 'navigate',
      args: { url: 'https://host.docker.internal:' + otherSite.address().port },
    });
    assert.equal(otherOrigin.title, 'Empty');
    await call('browser', { op: 'close' });
    console.log(
      JSON.stringify({
        mcp: true,
        containerCount: 1,
        terminalUid: 1000,
        authenticatedUpload: accepted,
        processedDownload: output,
        privateProfile: true,
        unprivileged: true,
        noCookieTool: true,
        snapshotPreservesFiles: true,
        snapshotContainsLogin: false,
        manualCaptureBlocked: true,
        encryptedProfileRestored: true,
      }),
    );
  } finally {
    for (const id of [sandboxId, plainId, restoredId].filter(Boolean)) {
      const removed = await fetch(origin + '/api/v1/sandboxes/' + id, {
        method: 'DELETE',
      });
      assert(removed.ok, 'temporary sandbox removed');
    }
    if (snapshotId)
      await fetch(origin + '/api/v1/snapshots/' + snapshotId, {
        method: 'DELETE',
      });
    if (client) await client.close();
    if (app) {
      await app.get(getConnectionToken()).dropDatabase();
      await app.close();
    }
    execFileSync('docker', ['image', 'rm', fixtureImage], { stdio: 'ignore' });
    site.closeAllConnections();
    await new Promise((r) => site.close(r));
    otherSite.closeAllConnections();
    await new Promise((r) => otherSite.close(r));
    process.chdir(repo);
    await fs.rm(temp, { recursive: true, force: true });
  }
}
test()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
