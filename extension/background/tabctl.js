// tab.*, nav.* and zoom.* commands (T18). Handled entirely in the service worker with chrome.tabs; no content script involved
// in the service worker with chrome.tabs. The `tabs` permission (owner decision 2026-12-11) makes every tab's title
// readable; without it only the active tab and origins we hold host access to had titles, the rest were "Untitled". favIconUrl is deliberately not forwarded (data: URLs can be huge
// and the 4 KB message cap applies).
// Results travel in the ack's `info` object: tab.list -> {tabs:[{id,title,active,audible}], zoom}, zoom.* -> {zoom}.
import { encode } from '../shared/protocol.js';
import { isRestrictedUrl } from './targets.js';

export const ZOOM_PRESETS = Object.freeze([0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5]);
const TITLE_STEPS = [100, 60, 40]; // longest first; shortened before any tab is dropped
const INFO_BUDGET = 3500; // bytes of the ack envelope we allow for the tab list (cap is 4096)

export const isTabAction = (a) => a.startsWith('tab.') || a.startsWith('zoom.') || a.startsWith('nav.');
const NAV = { 'nav.back': 'goBack', 'nav.forward': 'goForward', 'nav.reload': 'reload' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function navigate(api, action, tab) {
  // Back/forward need no page access, so they also leave the New Tab page; reload stays refused there.
  if (action === 'nav.reload' && isRestrictedUrl(tab.url)) return { ok: false, error: 'restricted_page' };
  try {
    await api.tabs[NAV[action]](tab.id);
  } catch (e) { // goBack/goForward reject with "Cannot find a next page in history."
    return { ok: false, error: 'unsupported', ...(/history/i.test(e?.message) && { info: 'no_history' }) };
  }
  // Answer once the new document is in (2 s cap, under the phone's 3 s), so its following point.show lands there.
  await sleep(300);
  for (let i = 0; i < 17 && (await api.tabs.get(tab.id).catch(() => null))?.status === 'loading'; i++) await sleep(100);
  return { ok: true };
}

// Next preset above/below cur (stays at the ends; works from off-preset factors).
export function stepZoom(cur, dir) {
  const c = Number.isFinite(cur) ? cur : 1;
  const eps = 1e-6;
  if (dir > 0) return ZOOM_PRESETS.find((z) => z > c + eps) ?? ZOOM_PRESETS[ZOOM_PRESETS.length - 1];
  return [...ZOOM_PRESETS].reverse().find((z) => z < c - eps) ?? ZOOM_PRESETS[0];
}

// Raw chrome tabs -> compact list that fits the ack. Shortens titles first (100, 60, then 40 chars), then drops tabs
// from the far end (never the active one) when still too big.
export function summarizeTabs(rawTabs, zoom) {
  const size = (l) => { try { return encode('ack', { ok: true, info: { tabs: l, zoom } }, 'x').length; } catch { return Infinity; } };
  const valid = rawTabs.filter((t) => t && Number.isSafeInteger(t.id));
  let list;
  for (const max of TITLE_STEPS) {
    list = valid.map((t) => ({
      id: t.id,
      title: (typeof t.title === 'string' && t.title ? t.title : 'Untitled').slice(0, max),
      active: !!t.active,
      audible: !!t.audible,
    }));
    if (size(list) <= INFO_BUDGET) break;
  }
  while (list.length > 1 && size(list) > INFO_BUDGET) {
    let i = list.length - 1;
    if (list[i].active) i -= 1;
    list = list.filter((_, k) => k !== i);
  }
  return { tabs: list, zoom };
}

export const sortTabs = (tabs) => [...tabs].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));

async function listInfo(api, activeTab) {
  const tabs = sortTabs(await api.tabs.query({ lastFocusedWindow: true }));
  const act = activeTab ?? tabs.find((t) => t.active);
  const zoom = act ? await api.tabs.getZoom(act.id).catch(() => 1) : 1;
  return summarizeTabs(tabs, zoom);
}

// tabId (nav.* only): the Point agent's tab, instead of the active one.
export async function routeTabAction({ action, args, tabId }, api = globalThis.chrome) {
  try {
    if (action === 'tab.list') return { ok: true, info: await listInfo(api) };
    if (action === 'tab.activate') {
      const t = await api.tabs.update(args.id, { active: true });
      if (!t) return { ok: false, error: 'unsupported', info: 'no_such_tab' };
      return { ok: true };
    }
    if (action.startsWith('nav.') && tabId !== undefined) return await navigate(api, action, await api.tabs.get(tabId));
    const [active] = await api.tabs.query({ active: true, lastFocusedWindow: true });
    if (!active || active.id == null) return { ok: false, error: 'no_media' };
    if (action.startsWith('nav.')) return await navigate(api, action, active);
    if (action === 'tab.next' || action === 'tab.prev') {
      const tabs = sortTabs(await api.tabs.query({ lastFocusedWindow: true }));
      const i = tabs.findIndex((t) => t.id === active.id);
      if (tabs.length < 2 || i < 0) return { ok: true };
      const to = tabs[(i + (action === 'tab.next' ? 1 : tabs.length - 1)) % tabs.length];
      await api.tabs.update(to.id, { active: true });
      return { ok: true };
    }
    // zoom.*: chrome.tabs.setZoom throws on pages that cannot be zoomed (chrome://, Web Store).
    let target;
    if (action === 'zoom.reset') target = 1;
    else if (action === 'zoom.set') target = args.factor;
    else target = stepZoom(await api.tabs.getZoom(active.id), action === 'zoom.in' ? 1 : -1);
    try {
      await api.tabs.setZoom(active.id, action === 'zoom.reset' ? 0 : target); // 0 = the browser default zoom
    } catch {
      return { ok: false, error: 'restricted_page' };
    }
    const zoom = await api.tabs.getZoom(active.id).catch(() => target);
    return { ok: true, info: { zoom } };
  } catch {
    return { ok: false, error: 'unsupported' };
  }
}
