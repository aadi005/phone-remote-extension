// Click the Point selection (docs/AGENT.md "Clicks"): a real CDP click at its centre when trusted input is on (dev
// builds), otherwise the content script's synthetic click. Throws when there is no content script (the router injects).
import { isEnabled, trustedClick } from './trusted-input.js';

export async function pointClick(tab, api = globalThis.chrome) {
  const send = (action, args = {}) => api.tabs.sendMessage(tab.id, { pr: 'cmd', action, args }, { frameId: 0 });
  if (await isEnabled(api)) {
    const sel = (await send('point.state'))?.info?.selected;
    if (sel) { // none: point.click below says why (or clicks a password field, which point.state never reports)
      const at = await send('point.locate', { id: sel.id });
      if (!at?.ok) return at;
      const c = await trustedClick(at.info, tab, api);
      if (c.ok) return { ok: true, info: { id: sel.id, role: sel.role, label: sel.label.slice(0, 60) } };
      if (c.error !== 'needs_trusted') return c; // the debugger failed mid-click: never click a second time
    }
  }
  return send('point.click');
}
