// The trusted control plane supplies a per-environment key over stdin. Login
// values never enter public browser results, shell variables or disk snapshots.
const crypto = require('node:crypto');
const originOf = (raw) => {
  const u = new URL(raw);
  if (u.protocol !== 'https:' || u.username || u.password)
    throw Error('A secure site is required');
  return u.origin;
};
function recordId(origin, record) {
  const identity =
    record.type === 'localStorage'
      ? [origin, 'localStorage', record.name]
      : [origin, record.name, record.domain, record.path];
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(identity))
    .digest('hex');
}
function seal(key, origin, record) {
  const id = recordId(origin, record);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(
    'aes-256-gcm',
    Buffer.from(key, 'base64'),
    iv,
  );
  cipher.setAAD(Buffer.from(id));
  const data = Buffer.concat([
    cipher.update(JSON.stringify(record), 'utf8'),
    cipher.final(),
  ]);
  return {
    id,
    origin,
    name: record.name,
    ...(record.type === 'localStorage'
      ? { type: 'localStorage' }
      : { expires: record.expires }),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}
function unseal(key, row) {
  const cipher = crypto.createDecipheriv(
    'aes-256-gcm',
    Buffer.from(key, 'base64'),
    Buffer.from(row.iv, 'base64'),
  );
  cipher.setAAD(Buffer.from(row.id));
  cipher.setAuthTag(Buffer.from(row.tag, 'base64'));
  return JSON.parse(
    Buffer.concat([
      cipher.update(Buffer.from(row.data, 'base64')),
      cipher.final(),
    ]).toString(),
  );
}
// A synthetic document shares the origin's storage without running application
// scripts or contacting the origin. It also works before the first navigation.
async function withSiteStorage(page, origin, operation) {
  const tab = await page.browserContext().newPage();
  try {
    await tab.setBypassServiceWorker(true);
    await tab.setCacheEnabled(false);
    await tab.setRequestInterception(true);
    tab.on('request', (request) => {
      void request
        .respond({
          status: 200,
          contentType: 'text/html',
          body: '<!doctype html>',
        })
        .catch(() => {});
    });
    await tab.goto(origin + '/', { waitUntil: 'domcontentloaded' });
    if (new URL(tab.url()).origin !== origin)
      throw Error('Unexpected storage origin');
    return await operation(tab);
  } finally {
    await tab.close();
  }
}
async function save(page, key, target, includeLocalStorage = false) {
  const origin = originOf(target);
  if (new URL(page.url()).origin !== origin)
    throw Error('BROWSER_RETURN_TO_LOGIN_SITE');
  const host = new URL(origin).hostname;
  const cdp = await page.createCDPSession();
  let cookies;
  try {
    ({ cookies } = await cdp.send('Network.getCookies', {
      urls: [page.url()],
    }));
  } finally {
    await cdp.detach();
  }
  const records = cookies
    .filter(
      (c) =>
        c.domain.replace(/^\./, '') === host &&
        !c.partitionKey &&
        c.expires !== 0,
    )
    .slice(0, 200)
    .map((c) => seal(key, origin, c));
  if (includeLocalStorage) {
    const entries = await withSiteStorage(page, origin, (tab) =>
      tab.evaluate(() => {
        const entries = [];
        for (let i = 0; i < localStorage.length; i++) {
          const key = Storage.prototype.key.call(localStorage, i);
          entries.push([
            key,
            Storage.prototype.getItem.call(localStorage, key),
          ]);
        }
        return entries;
      }),
    );
    if (new URL(page.url()).origin !== origin)
      throw Error('BROWSER_RETURN_TO_LOGIN_SITE');
    if (records.length + entries.length > 1000)
      throw Error('BROWSER_SITE_STORAGE_TOO_LARGE');
    for (const [name, value] of entries)
      records.push(seal(key, origin, { type: 'localStorage', name, value }));
    // Keep saved sites restorable in one Operator request and MongoDB document.
    if (Buffer.byteLength(JSON.stringify(records)) > 8 * 1024 * 1024)
      throw Error('BROWSER_SITE_STORAGE_TOO_LARGE');
  }
  return records;
}
async function restore(page, key, rows) {
  const storage = new Map();
  for (const row of rows) {
    const c = unseal(key, row);
    const origin = originOf(row.origin);
    if (
      recordId(origin, c) !== row.id ||
      c.name !== row.name ||
      row.type !== c.type
    )
      throw Error('Invalid sealed record');
    if (c.type === 'localStorage') {
      if (typeof c.value !== 'string') throw Error('Invalid storage value');
      if (!storage.has(origin)) storage.set(origin, []);
      storage.get(origin).push([c.name, c.value]);
      continue;
    }
    if (
      c.domain.replace(/^\./, '') !== new URL(origin).hostname ||
      (c.expires > 0 && c.expires < Date.now() / 1000)
    )
      continue;
    // The URL form preserves host-only cookies. Domain cookies retain their
    // original domain and path. Partitioned cookies are never widened.
    const options = {
      name: c.name,
      value: c.value,
      path: c.path,
      secure: c.secure,
      httpOnly: c.httpOnly,
      sameSite: c.sameSite,
      ...(c.expires > 0 && { expires: c.expires }),
    };
    if (c.domain.startsWith('.')) options.domain = c.domain;
    else options.url = origin + c.path;
    const cdp = await page.createCDPSession();
    try {
      await cdp.send('Network.setCookie', options);
    } finally {
      await cdp.detach();
    }
  }
  for (const [origin, entries] of storage)
    await withSiteStorage(page, origin, (tab) =>
      tab.evaluate((pairs) => {
        for (const [name, value] of pairs)
          Storage.prototype.setItem.call(localStorage, name, value);
      }, entries),
    );
}
module.exports = { save, restore, originOf };
