// Resolve a visual target in the same CSS viewport as the streamed screenshot.
// No DOM events are dispatched and no page content leaves the browser.
async function agentTarget(page, target) {
  return page
    .mainFrame()
    .isolatedRealm()
    .evaluate((target) => {
      const normalized = (x, y) => ({
        x: x / innerWidth,
        y: y / innerHeight,
      });
      if (Number.isFinite(target.x) && Number.isFinite(target.y)) {
        if (
          target.x >= 0 &&
          target.x < innerWidth &&
          target.y >= 0 &&
          target.y < innerHeight
        )
          return normalized(target.x, target.y);
        return;
      }
      const candidates = target.href
        ? document.querySelectorAll('a[href],area[href]')
        : [
            target.focused
              ? document.activeElement
              : document.querySelector(target.selector),
          ];
      for (const el of candidates) {
        if (
          !el ||
          el === document.body ||
          el === document.documentElement ||
          (target.href && el.href !== target.href)
        )
          continue;
        if (target.scroll) {
          const r = el.getBoundingClientRect();
          if (
            r.top < 0 ||
            r.bottom > innerHeight ||
            r.left < 0 ||
            r.right > innerWidth
          )
            el.scrollIntoView({
              block: 'center',
              inline: 'center',
              behavior: 'instant',
            });
        }
        for (const rect of el.getClientRects()) {
          const left = Math.max(0, rect.left),
            right = Math.min(innerWidth, rect.right);
          const top = Math.max(0, rect.top),
            bottom = Math.min(innerHeight, rect.bottom);
          if (left >= right || top >= bottom) continue;
          const x = (left + right) / 2,
            y = (top + bottom) / 2;
          if (el.contains(document.elementFromPoint(x, y)))
            return normalized(x, y);
        }
      }
    }, target);
}
module.exports = { agentTarget };
