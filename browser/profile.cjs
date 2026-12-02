// The trusted control plane supplies a per-environment key over stdin. Cookie
// values never enter public browser results, shell variables or disk snapshots.
const crypto = require('node:crypto');
const originOf = (raw) => {
  const u = new URL(raw);
  if (u.protocol !== 'https:' || u.username || u.password)
    throw Error('A secure site is required');
  return u.origin;
};
function seal(key, origin, cookie) {
  const id = crypto
    .createHash('sha256')
    .update(JSON.stringify([origin, cookie.name, cookie.domain, cookie.path]))
    .digest('hex');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(
    'aes-256-gcm',
    Buffer.from(key, 'base64'),
    iv,
  );
  cipher.setAAD(Buffer.from(id));
  const data = Buffer.concat([
    cipher.update(JSON.stringify(cookie), 'utf8'),
    cipher.final(),
  ]);
  return {
    id,
    origin,
    name: cookie.name,
    expires: cookie.expires,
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
async function save(page, key, target) {
  const origin = originOf(target);
  if (originOf(page.url()) !== origin)
    throw Error('Return to the authorized site first');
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
  return cookies
    .filter(
      (c) =>
        c.domain.replace(/^\./, '') === host &&
        !c.partitionKey &&
        c.expires !== 0,
    )
    .slice(0, 200)
    .map((c) => seal(key, origin, c));
}
async function restore(page, key, rows) {
  for (const row of rows) {
    const c = unseal(key, row);
    const origin = originOf(row.origin);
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
}
module.exports = { save, restore, originOf };
