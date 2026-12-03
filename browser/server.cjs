const http = require('node:http');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const puppeteer = require('puppeteer');
const profiles = require('./profile.cjs');
const { captureViewport } = require('./viewport-capture.cjs');
const { agentTarget } = require('./agent-cursor.cjs');
const { detectedFields, fillField } = require('./private-fields.cjs');
let manualOwner, manualOrigin;
const viewers = new Map();
let streaming = false;
let switching = false;
let liveCapture;
function stopCapture() {
  const capture = liveCapture;
  liveCapture = undefined;
  if (capture)
    void capture.then(
      (view) => view.close(),
      () => {},
    );
}
function stopStreams() {
  for (const res of viewers.keys()) res.end();
  viewers.clear();
  stopCapture();
}
function subscribe(args, res) {
  if (
    switching ||
    !page ||
    args.owner !== manualOwner ||
    !Number.isInteger(args.fps) ||
    args.fps < 1 ||
    args.fps > 10 ||
    viewers.size >= 16
  ) {
    res.end(JSON.stringify({ error: 'BROWSER_STREAM_UNAVAILABLE' }) + '\n');
    return;
  }
  res.setHeader('content-type', 'application/x-ndjson');
  res.flushHeaders();
  viewers.set(res, { next: 0, interval: 1000 / args.fps, metadata: 0 });
  res.once('close', () => {
    viewers.delete(res);
    if (!viewers.size) stopCapture();
  });
  if (!streaming) void broadcast();
}
async function broadcast() {
  streaming = true;
  try {
    while (viewers.size) {
      const now = performance.now();
      const ready = [...viewers].filter(
        ([res, v]) => !res.writableNeedDrain && v.next <= now,
      );
      if (ready.length) {
        const currentPage = page;
        let screenshot;
        if (ready.some(([, viewer]) => !viewer.targetFrame)) {
          const capture = (liveCapture ??= captureViewport(currentPage));
          try {
            const view = await capture;
            if (liveCapture !== capture) continue;
            screenshot = view.image();
          } catch (error) {
            if (liveCapture !== capture) continue;
            throw error;
          }
        }
        const withFields =
          manualOwner && ready.some(([, v]) => v.metadata <= now);
        const fields = withFields
          ? await detectedFields(currentPage)
          : undefined;
        const frame = screenshot && JSON.stringify({ screenshot }) + '\n';
        for (const [res, viewer] of ready) {
          // A takeover or release may have happened while capturing this frame.
          if (!viewers.has(res)) continue;
          if (fields && viewer.metadata <= now) {
            res.write(
              JSON.stringify({
                fields,
                url: currentPage.url(),
                saveOrigin: manualOrigin,
              }) + '\n',
            );
            viewer.metadata = now + 800;
          }
          const targetFrame = viewer.targetFrame;
          res.write(targetFrame || frame);
          viewer.targetFrame = undefined;
          viewer.next =
            performance.now() +
            (targetFrame ? Math.max(viewer.interval, 430) : viewer.interval);
        }
      }
      if (viewers.size) {
        const next = Math.min(...[...viewers.values()].map((v) => v.next));
        await delay(Math.max(8, next - performance.now()));
      }
    }
  } catch {
    stopStreams();
  } finally {
    streaming = false;
  }
}
// Only public subscribers receive the cue. Hold the source image briefly so
// a link remains visible while the viewer animates toward it across navigation.
// The resolved target is also returned with the action's observation, so a
// recorded replay can move its cursor the same way the live view does.
let lastTarget;
async function showAgentTarget(target) {
  if (manualOwner) return;
  const recipients = [...viewers];
  try {
    const cursor = await agentTarget(page, target);
    if (!cursor) return;
    lastTarget = cursor;
    if (!recipients.length) return;
    const frame =
      JSON.stringify({
        cursor: { x: cursor.x, y: cursor.y },
        screenshot: await screen(),
      }) + '\n';
    for (const [res, viewer] of recipients) {
      if (!viewers.has(res) || res.writableNeedDrain) continue;
      // Each viewer gets the latest action at its own selected frame rate.
      viewer.targetFrame = frame;
    }
  } catch {
    // A detached element or a closed viewer must not interrupt the agent.
  }
}
async function privateFrame() {
  return {
    screenshot: await screen(),
    url: page.url(),
    fields: await detectedFields(page),
    saveOrigin: manualOrigin,
  };
}
const dir = process.argv[2],
  workspace = '/workspace';
let browser,
  page,
  client,
  server,
  refs = [],
  queue = Promise.resolve();
const downloads = new Map();
const checkedUrl = (input) => {
  const url = new URL(input);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw Error('HTTP(S) URL required');
  return url.href;
};
async function observed() {
  const elements = await page.$$eval(
    'a,button,input,textarea,select,[role=button],[role=link],[tabindex]',
    (els) =>
      els
        .filter(
          (el) =>
            el.getClientRects().length &&
            getComputedStyle(el).visibility !== 'hidden',
        )
        .slice(0, 300)
        .map((el, i) => {
          const r = el.getBoundingClientRect();
          el.setAttribute('data-devic-ref', String(i + 1));
          return {
            ref: i + 1,
            tag: el.tagName.toLowerCase(),
            type: el.type || '',
            text: (el.textContent || '').trim().slice(0, 100),
            placeholder: el.placeholder || '',
            bbox: { x: r.x, y: r.y, width: r.width, height: r.height },
          };
        }),
  );
  refs = elements;
  const target = lastTarget;
  lastTarget = undefined;
  return {
    url: page.url(),
    title: await page.title(),
    elements,
    totalElements: elements.length,
    ...(target && { target }),
    screenshot: await screen(),
  };
}
async function screen() {
  // A one-shot observation needs a fresh frame after its action. A separate
  // capture also keeps private images out of public observations and replays.
  const view = await captureViewport(page);
  try {
    return view.image();
  } finally {
    await view.close();
  }
}
function element(ref) {
  if (!Number.isInteger(ref) || !refs.some((e) => e.ref === ref))
    throw Error('Observe the page to get a current element reference');
  return '[data-devic-ref="' + ref + '"]';
}
async function upload(ref, relative) {
  if (
    typeof relative !== 'string' ||
    path.isAbsolute(relative) ||
    relative.split('/').some((s) => !s || s === '.' || s === '..')
  )
    throw Error('Invalid workspace file');
  const file = await fs.open(
    path.join(workspace, relative),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  let staging;
  try {
    const stat = await file.stat(),
      actual = await fs.realpath('/proc/self/fd/' + file.fd);
    if (
      !actual.startsWith(workspace + '/') ||
      !stat.isFile() ||
      stat.size > 20 * 1024 * 1024
    )
      throw Error('Invalid workspace file');
    const el = await page.$(element(ref));
    if (
      !el ||
      !(await el.evaluate(
        (e) => e instanceof HTMLInputElement && e.type === 'file',
      ))
    )
      throw Error('Select a file input');
    staging = await fs.mkdtemp(dir + '/upload-');
    const copy = path.join(staging, path.basename(relative));
    await fs.writeFile(copy, await file.readFile(), {
      mode: 0o600,
      flag: 'wx',
    });
    await showAgentTarget({ selector: element(ref) });
    await el.uploadFile(copy);
    // Chromium reads selected files when the page submits its form.
  } finally {
    await file.close();
  }
}
async function start(args) {
  if (browser) return;
  await fs.mkdir(dir + '/downloads', { recursive: true, mode: 0o700 });
  browser = await puppeteer.launch({
    headless: 'shell',
    pipe: true,
    executablePath: '/usr/bin/chromium-headless-shell',
    userDataDir: dir + '/profile',
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-breakpad',
      '--disable-crash-reporter',
      '--no-first-run',
    ],
  });
  page = (await browser.pages())[0] || (await browser.newPage());
  await page.setViewport({
    width: args.width || 1280,
    height: args.height || 720,
  });
  client = await browser.target().createCDPSession();
  await client.send('Browser.setDownloadBehavior', {
    behavior: 'allowAndName',
    downloadPath: dir + '/downloads',
    eventsEnabled: true,
  });
  client.on('Browser.downloadWillBegin', (e) =>
    downloads.set(
      e.guid,
      path
        .basename(e.suggestedFilename)
        .replace(/[^\w. -]/g, '_')
        .slice(-100) || 'download',
    ),
  );
  client.on('Browser.downloadProgress', async (e) => {
    if (e.state !== 'completed' || !downloads.has(e.guid)) return;
    const filename = e.guid + '-' + downloads.get(e.guid);
    downloads.delete(e.guid);
    try {
      await fs.copyFile(
        dir + '/downloads/' + e.guid,
        workspace + '/' + filename,
        constants.COPYFILE_EXCL,
      );
      await fs.chmod(workspace + '/' + filename, 0o660);
    } catch {
      /* A missing/colliding file is never overwritten. */
    }
  });
  await restrictNavigation();
}
async function restrictNavigation() {
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    let permitted = true;
    if (req.isNavigationRequest()) {
      try {
        checkedUrl(req.url());
      } catch {
        permitted = false;
      }
    }
    void (permitted ? req.continue() : req.abort()).catch(() => {});
  });
}
async function handle({ op, args = {} }) {
  if (op === 'terminate') {
    stopStreams();
    manualOwner = undefined;
    op = 'close';
  }
  if (op === 'release' && !manualOwner) return { released: true };
  if (op === 'take_control') {
    const requestedOrigin = args.currentPage
      ? undefined
      : profiles.originOf(args.origin);
    if (manualOwner && manualOwner !== args.owner)
      throw Error('Browser is under manual control');
    if (!manualOwner) {
      stopStreams();
      manualOwner = args.owner;
      manualOrigin = requestedOrigin;
      if (requestedOrigin) {
        // Keep a partly loaded login page private if navigation times out.
        await page.goto(requestedOrigin, { waitUntil: 'domcontentloaded' });
      } else {
        // Keep the live document (including its history, scroll and form state).
        try {
          manualOrigin = profiles.originOf(page.url());
        } catch {
          // A blank or HTTP page has no HTTPS storage origin yet.
        }
      }
    }
    return privateFrame();
  }
  if (op === 'restore_profile') {
    if (manualOwner) throw Error('Manual login in progress');
    await profiles.restore(page, args.key, args.records);
    return { restored: true };
  }
  if (op === 'seal_site' || op === 'seal_current_site') {
    // The design tool can seal only the visible site's data outside human control.
    // The manual save uses the origin pinned by the owner during private sign-in.
    if (
      op === 'seal_site'
        ? !manualOwner || args.owner !== manualOwner
        : !!manualOwner
    )
      return { error: 'BROWSER_UNDER_MANUAL_CONTROL' };
    const origin =
      op === 'seal_site' ? manualOrigin : profiles.originOf(args.origin);
    return {
      records: await profiles.save(
        page,
        args.key,
        origin,
        args.includeLocalStorage === true,
      ),
      ...(args.includeLocalStorage === true && { localStorageIncluded: true }),
    };
  }
  if (manualOwner) {
    if (args.owner !== manualOwner)
      return { error: 'BROWSER_UNDER_MANUAL_CONTROL' };
    if (op === 'private_frame') return privateFrame();
    if (op === 'release') {
      stopStreams();
      // Close the human's tab, including its form fields and navigation history.
      // The fresh tab keeps only the browser context's authenticated session.
      const loginPage = page,
        viewport = loginPage.viewport();
      page = await browser.newPage();
      await page.setViewport(viewport);
      await restrictNavigation();
      await loginPage.close();
      refs = [];
      manualOwner = undefined;
      manualOrigin = undefined;
      return { released: true };
    }
    if (op !== 'private_action') throw Error('Invalid manual action');
    if (args.type === 'navigate') {
      const origin = profiles.originOf(args.url);
      await page.goto(checkedUrl(args.url), { waitUntil: 'domcontentloaded' });
      // The person chose this site: it is the one their save keeps.
      manualOrigin = origin;
      return privateFrame();
    }
    if (args.type === 'click') await page.mouse.click(args.x, args.y);
    else if (args.type === 'fill') await fillField(page, args);
    else if (args.type === 'type') await page.keyboard.type(args.text);
    else if (args.type === 'press') await page.keyboard.press(args.key);
    else if (args.type === 'scroll')
      await page.mouse.wheel({ deltaY: args.amount });
    else throw Error('Invalid manual action');
    return privateFrame();
  }

  if (op === 'open') {
    await start(args);
    if (!args.url) return observed();
    op = 'navigate';
  }
  if (!page) throw Error('Browser closed');
  if (op === 'frame')
    return { screenshot: await screen(), currentPageControl: true };
  if (op === 'observe') return observed();
  if (op === 'element')
    return (
      refs.find((e) => e.ref === args.ref) || { error: 'Unknown reference' }
    );
  lastTarget = undefined;
  if (op === 'navigate') {
    const url = checkedUrl(args.url);
    await showAgentTarget({ href: url });
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
    } catch (error) {
      // Puppeteer's message can contain the full URL. Return only a fixed code.
      if (/^net::ERR_NAME_NOT_RESOLVED\b/.test(error.message))
        return { error: 'BROWSER_DNS_NOT_RESOLVED' };
      return { error: 'BROWSER_NAVIGATION_UNCONFIRMED' };
    }
  } else if (op === 'upload') {
    await upload(args.ref, args.path);
  } else if (op === 'action') {
    switch (args.type) {
      case 'click':
        await showAgentTarget(
          args.ref
            ? { selector: element(args.ref), scroll: true }
            : { x: args.x, y: args.y },
        );
        args.ref
          ? await page.click(element(args.ref))
          : await page.mouse.click(args.x, args.y);
        break;
      case 'type':
        if (args.ref) await page.focus(element(args.ref));
        await showAgentTarget({ focused: true });
        await page.keyboard.type(args.text || '');
        break;
      case 'press':
        await showAgentTarget({ focused: true });
        await page.keyboard.press(args.key || 'Enter');
        break;
      case 'scroll':
        await page.mouse.wheel({
          deltaY: (args.direction === 'up' ? -1 : 1) * (args.amount || 300),
        });
        break;
      case 'wait':
        await delay(Math.min(Math.max(args.ms || 500, 0), 10000));
        break;
      default:
        throw Error('Unsupported action');
    }
  } else if (op === 'close') {
    stopStreams();
    await browser.close();
    page = null;
    server.close(async () => {
      await fs.rm(dir, { recursive: true, force: true });
      process.exit(0);
    });
    return { closed: true };
  } else throw Error('Unsupported browser operation');
  if (args.waitForNetwork)
    await page.waitForNetworkIdle({ timeout: 10000 }).catch(() => {});
  return observed();
}
process.umask(0o007);
server = http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const msg = JSON.parse(Buffer.concat(chunks));
    if (msg.op === 'stream') {
      subscribe(msg.args, res);
      return;
    }
    const work = queue.then(async () => {
      switching = ['take_control', 'release', 'terminate', 'close'].includes(
        msg.op,
      );
      try {
        return await handle(msg);
      } finally {
        switching = false;
      }
    });
    queue = work.catch(() => {});
    res.end(JSON.stringify(await work));
  } catch (error) {
    res.end(
      JSON.stringify({
        error: [
          'BROWSER_FIELD_CHANGED',
          'BROWSER_SITE_STORAGE_TOO_LARGE',
          'BROWSER_RETURN_TO_LOGIN_SITE',
        ].includes(error.message)
          ? error.message
          : 'Browser operation failed',
      }),
    );
  }
});
server.listen(dir + '/control.sock');
