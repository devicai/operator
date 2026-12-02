const http = require('node:http');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const puppeteer = require('puppeteer');
const profiles = require('./profile.cjs');
let manualOwner, manualOrigin;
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
  return {
    url: page.url(),
    title: await page.title(),
    elements,
    totalElements: elements.length,
    screenshot: await screen(),
  };
}
function screen() {
  return page.screenshot({ type: 'jpeg', quality: 68, encoding: 'base64' });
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
    manualOwner = undefined;
    op = 'close';
  }
  if (op === 'release' && !manualOwner) return { released: true };
  if (op === 'take_control') {
    const origin = profiles.originOf(args.origin);
    if (manualOwner && manualOwner !== args.owner)
      throw Error('Browser is under manual control');
    if (!manualOwner) {
      manualOwner = args.owner;
      manualOrigin = origin;
      try {
        await page.goto(origin, { waitUntil: 'domcontentloaded' });
      } catch (error) {
        manualOwner = undefined;
        throw error;
      }
    }
    return { screenshot: await screen(), url: page.url() };
  }
  if (op === 'restore_profile') {
    if (manualOwner) throw Error('Manual login in progress');
    await profiles.restore(page, args.key, args.records);
    return { restored: true };
  }
  if (manualOwner) {
    if (args.owner !== manualOwner)
      return { error: 'BROWSER_UNDER_MANUAL_CONTROL' };
    if (op === 'private_frame')
      return { screenshot: await screen(), url: page.url() };
    if (op === 'release') {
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
    if (op === 'seal_site')
      return {
        records: await profiles.save(
          page,
          args.key,
          manualOrigin,
          args.includeLocalStorage === true,
        ),
        ...(args.includeLocalStorage === true && {
          localStorageIncluded: true,
        }),
      };
    if (op !== 'private_action') throw Error('Invalid manual action');
    if (args.type === 'navigate') {
      await page.goto(checkedUrl(args.url), { waitUntil: 'domcontentloaded' });
      return { screenshot: await screen(), url: page.url() };
    }
    if (args.type === 'click') await page.mouse.click(args.x, args.y);
    else if (args.type === 'type') await page.keyboard.type(args.text);
    else if (args.type === 'press') await page.keyboard.press(args.key);
    else if (args.type === 'scroll')
      await page.mouse.wheel({ deltaY: args.amount });
    else throw Error('Invalid manual action');
    return { screenshot: await screen(), url: page.url() };
  }

  if (op === 'open') {
    await start(args);
    if (!args.url) return observed();
    op = 'navigate';
  }
  if (!page) throw Error('Browser closed');
  if (op === 'frame') return { screenshot: await screen() };
  if (op === 'observe') return observed();
  if (op === 'element')
    return (
      refs.find((e) => e.ref === args.ref) || { error: 'Unknown reference' }
    );
  if (op === 'navigate') {
    const url = checkedUrl(args.url);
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
        args.ref
          ? await page.click(element(args.ref))
          : await page.mouse.click(args.x, args.y);
        break;
      case 'type':
        if (args.ref) await page.focus(element(args.ref));
        await page.keyboard.type(args.text || '');
        break;
      case 'press':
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
    const work = queue.then(() => handle(msg));
    queue = work.catch(() => {});
    res.end(JSON.stringify(await work));
  } catch (error) {
    res.end(
      JSON.stringify({
        error: [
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
