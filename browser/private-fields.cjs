// Runs in Puppeteer's isolated realm. References live only as long as this
// document and element, and never enter the page's DOM or the replay.
function privateFields(fill) {
  const identities = (globalThis.devicFieldIds ??= new WeakMap());
  const inputs = document.querySelectorAll('input, textarea');
  const fields = [];
  if (location.protocol !== 'https:') return fields;
  function labelText(node) {
    if (!node) return '';
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT, {
      acceptNode: (text) =>
        text.parentElement?.closest('input, textarea, select, script, style')
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT,
    });
    const parts = [];
    while (walker.nextNode()) parts.push(walker.currentNode.textContent);
    return parts.join(' ').trim();
  }
  for (const el of inputs) {
    const type = el.type;
    if (
      ['button', 'submit', 'reset', 'image', 'file', 'hidden'].includes(type) ||
      el.matches(':disabled') ||
      el.readOnly ||
      !el.checkVisibility() ||
      !el.getClientRects().length
    )
      continue;
    const label = (
      Array.from(el.labels || [], labelText)
        .join(' ')
        .trim() ||
      (el.getAttribute('aria-labelledby') || '')
        .split(/\s+/)
        .map((id) => labelText(document.getElementById(id)))
        .join(' ')
        .trim() ||
      el.getAttribute('aria-label') ||
      el.placeholder ||
      el.name ||
      el.id ||
      type
    )
      .trim()
      .slice(0, 180);
    let identity = identities.get(el);
    if (!identity || identity.type !== type || identity.label !== label) {
      identity = { id: crypto.randomUUID(), type, label };
      identities.set(el, identity);
    }
    if (!fill) {
      fields.push({ ...identity, origin: location.origin });
      if (fields.length === 100) break;
    } else if (identity.id === fill.field) {
      if (type === 'checkbox' || type === 'radio') el.click();
      else {
        const proto =
          el instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, fill.text);
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return true;
    }
  }
  return fill ? false : fields;
}

const fieldFrames = new WeakMap();
async function detectedFields(page) {
  const frames = page.frames().slice(0, 48);
  const groups = await Promise.all(
    frames.map((frame) =>
      frame
        .isolatedRealm()
        .evaluate(privateFields, null)
        .catch(() => []),
    ),
  );
  const fields = groups.flat().slice(0, 100);
  const current = new Map();
  for (const [i, group] of groups.entries()) {
    for (const field of group) current.set(field.id, frames[i]);
  }
  fieldFrames.set(page, current);
  return fields;
}
async function fillField(page, args) {
  const frame = fieldFrames.get(page)?.get(args.field);
  if (
    !frame ||
    (await frame
      .isolatedRealm()
      .evaluate(privateFields, { field: args.field, text: args.text })
      .catch(() => false)) !== true
  ) {
    throw Error('BROWSER_FIELD_CHANGED');
  }
}
module.exports = { detectedFields, fillField };
