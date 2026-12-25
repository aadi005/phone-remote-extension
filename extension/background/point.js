// Click the Point selection (docs/AGENT.md "Clicks"): a real CDP click on it when trusted input is on (dev builds),
// otherwise (or when something covers it) the content script's synthetic click. Throws when there is no content script (the router injects).
import { isEnabled, prepareClick, trustedClick } from './trusted-input.js';

export async function pointClick(tab, api = globalThis.chrome) {
  const send = (action, args = {}) => api.tabs.sendMessage(tab.id, { pr: 'cmd', action, args }, { frameId: 0 });
  if (await isEnabled(api)) {
    const sel = (await send('point.state'))?.info?.selected;
    // none: point.click below says why (or clicks a password field, which point.state never reports). Attach before
    // locating: the debugging infobar resizes the viewport, so earlier coordinates could miss.
    if (sel && await prepareClick(tab, api)) {
      const at = await send('point.locate', { id: sel.id });
      if (at?.ok) {
        const c = await trustedClick(at.info, tab, api);
        if (c.ok) return { ok: true, info: { id: sel.id, role: sel.role, label: sel.label.slice(0, 60) } };
        if (c.error !== 'needs_trusted') return c; // the debugger failed mid-click: never click a second time
      } else if (at?.info !== 'covered') return at;
    }
  }
  return send('point.click');
}
