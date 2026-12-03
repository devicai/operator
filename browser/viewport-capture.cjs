const { CDPSessionEvent } = require('puppeteer');

// DevTools delivers frames from the compositor as the document changes.
// Repeated Page.captureScreenshot calls can stall across a login redirect.
async function captureViewport(page) {
  const client = await page.createCDPSession();
  const close = () => client.detach().catch(() => {});
  let latest;
  const pendingAcks = [];
  let ready, timer;
  const firstFrame = new Promise((resolve) => {
    ready = resolve;
    timer = setTimeout(() => resolve(false), 5000);
  });
  client.once(CDPSessionEvent.Disconnected, () => {
    latest = undefined;
    ready(false);
  });
  client.on('Page.screencastFrame', ({ data, sessionId }) => {
    latest = data;
    pendingAcks.push(sessionId);
    ready(true);
  });
  try {
    await client.send(
      'Page.startScreencast',
      { format: 'jpeg', quality: 68 },
      { timeout: 5000 },
    );
    if (!(await firstFrame)) throw new Error('Browser frame unavailable');
    return {
      image() {
        if (!latest) throw new Error('Browser frame unavailable');
        // Acknowledge at the viewer's selected rate. Chromium bounds the
        // number of unacknowledged frames even when the page animates.
        for (const sessionId of pendingAcks.splice(0)) {
          void client
            .send('Page.screencastFrameAck', { sessionId })
            .catch(() => {});
        }
        return latest;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
module.exports = { captureViewport };
