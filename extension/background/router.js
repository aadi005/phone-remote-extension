// Command router (PLAN 6.1): picks the tab and frame, injects the content scripts into already-open tabs when the
// extension has host access, and tracks which frame has the active media. Never throws: resolves {ok, error?, info?}.
import {
  pickTarget, isRestrictedUrl, isRestrictedError, frameStrategy, applyMediaState, bestFrame, pickKeyFrame,
} from './targets.js';
import { patternCovers } from './permissions.js';
import { isTabAction, routeTabAction } from './tabctl.js';
import { trustedRoute, trustedClick, wire as wireTrusted } from './trusted-input.js';
import { pointClick } from './point.js';

export const CONTENT_FILES = ['content/core.js', 'content/media-generic.js', 'content/scroll.js', 'content/keyboard.js', 'content/point.js'];
try { wireTrusted(); } catch { /* no chrome.debugger (Store build) */ }
const KEY = 'mediaFrames'; // storage.session: {[tabId]: frameId}
const AKEY = 'mediaAmbient'; // storage.session: {[tabId]: true} when that tab's media frame only has a muted loop

// ---- media frame map: in-memory cache mirrored to storage.session (the SW may be restarted at any time) ----
let cache = null;
let ambient = new Set();
let queue = Promise.resolve();
export function _resetForTests() { cache = null; ambient = new Set(); queue = Promise.resolve(); }

async function load(api) {
  if (cache) return cache;
  let raw = {};
  try {
    const got = await api.storage.session.get([KEY, AKEY]);
    raw = got?.[KEY] ?? {};
    ambient = new Set(Object.keys(got?.[AKEY] ?? {}).map(Number));
  } catch { /* storage unavailable */ }
  cache = new Map(Object.entries(raw).map(([k, v]) => [Number(k), v]));
  return cache;
}
const persist = (api) => api.storage.session.set({
  [KEY]: Object.fromEntries(cache), [AKEY]: Object.fromEntries([...ambient].map((t) => [t, true])),
}).catch(() => {});
function withMap(api, fn) {
  const run = queue.then(async () => { const m = await load(api); const out = await fn(m); return out; });
  queue = run.then(() => {}, () => {});
  return run;
}
export const getMediaFrame = (tabId, api = globalThis.chrome) => withMap(api, (m) => m.get(tabId));
export const setMediaFrame = (tabId, frameId, api = globalThis.chrome) =>
  withMap(api, async (m) => { if (frameId === undefined) m.delete(tabId); else m.set(tabId, frameId); ambient.delete(tabId); await persist(api); });

// Content-script state message -> the state to forward to the phone, or null to drop it.
export async function noteState(tab, frameId, state, api = globalThis.chrome) {
  try {
    if (!tab || tab.id == null || !state || typeof state !== 'object') return null;
    const out = await withMap(api, async (m) => {
      const r = applyMediaState(m.get(tab.id), frameId, state, ambient.has(tab.id));
      const wasAmbient = ambient.has(tab.id);
      if (r.entry !== m.get(tab.id) || (r.entry !== undefined && r.ambient !== wasAmbient)) {
        if (r.entry === undefined) m.delete(tab.id); else m.set(tab.id, r.entry);
        if (r.entry !== undefined && r.ambient) ambient.add(tab.id); else ambient.delete(tab.id);
        await persist(api);
      }
      return r;
    });
    if (!out.forward || !(tab.active || state.playing)) return null;
    return { ...state, ...(tab.title ? { tabTitle: tab.title } : {}) };
  } catch { return null; }
}

export async function forgetTab(tabId, api = globalThis.chrome) {
  try { await setMediaFrame(tabId, undefined, api); } catch { /* ignore */ }
}

// Tab became active: ask its content script for fresh state. Resolves a state to push to the phone (never null).
export async function pullState(tabId, api = globalThis.chrome) {
  try {
    const tab = await api.tabs.get(tabId);
    if (isRestrictedUrl(tab.url)) return { hasMedia: false, site: 'none', tabTitle: tab.title ?? '', restricted: true };
    const frameId = (await getMediaFrame(tabId, api)) ?? 0;
    const res = await api.tabs.sendMessage(tabId, { pr: 'getState' }, { frameId });
    if (res?.ok && res.state) return { ...res.state, ...(tab.title ? { tabTitle: tab.title } : {}) };
  } catch { /* no content script here */ }
  return { hasMedia: false, site: 'none', needsPermission: true };
}

const classify = (e) => (/port closed|closed before/i.test(String(e?.message ?? e)) ? 'no_reply' : 'no_receiver');
const send = (api, tabId, frameId, msg) =>
  (frameId === undefined ? api.tabs.sendMessage(tabId, msg) : api.tabs.sendMessage(tabId, msg, { frameId }));
const valid = (r) => r && typeof r.ok === 'boolean';

// The manifest's static content_scripts entries (site adapters, MAIN-world bridges) that match this URL and are not
// part of the generic CONTENT_FILES set. Derived from the manifest so it cannot drift. -> [{files, world, allFrames}]
export function manifestInjections(url, api = globalThis.chrome) {
  let cs = [];
  try { cs = api.runtime.getManifest().content_scripts ?? []; } catch { return []; }
  const out = [];
  for (const e of cs) {
    const files = (e.js ?? []).filter((f) => !CONTENT_FILES.includes(f));
    if (!files.length || !(e.matches ?? []).some((p) => patternCovers(p, url))) continue;
    out.push({ files, world: e.world === 'MAIN' ? 'MAIN' : undefined, allFrames: e.all_frames === true });
  }
  return out;
}

// [{frameId, url}] of every frame in the tab, read with scripting (no webNavigation permission). Falls back to the top frame.
async function frameUrls(tabId, api, topUrl) {
  const top = topUrl ? [{ frameId: 0, url: topUrl }] : [];
  try {
    const res = await api.scripting.executeScript({ target: { tabId, allFrames: true }, func: () => globalThis.location.href });
    const out = (res ?? []).filter((r) => Number.isInteger(r?.frameId) && typeof r.result === 'string').map((r) => ({ frameId: r.frameId, url: r.result }));
    return out.length ? out : top;
  } catch { return top; }
}

// Inject the content scripts into every frame of an already-open tab, plus the adapters and MAIN-world scripts the
// manifest would have injected. Re-injection is a no-op (guards in core.js and per file).
// -> null | 'restricted_page' | 'needs_permission'
async function ensureInjected(tabId, api, url) {
  try {
    await api.scripting.executeScript({ target: { tabId, allFrames: true }, files: CONTENT_FILES });
  } catch (e) {
    return isRestrictedError(e) ? 'restricted_page' : 'needs_permission';
  }
  // Adapters / MAIN-world scripts are chosen per FRAME url (an embed on a third-party page lives in a youtube frame).
  const frames = await frameUrls(tabId, api, url);
  const groups = new Map(); // key -> {files, world, frameIds}
  for (const f of frames) {
    for (const m of manifestInjections(f.url, api)) {
      if (!m.allFrames && f.frameId !== 0) continue;
      const key = JSON.stringify([m.files, m.world ?? null]);
      if (!groups.has(key)) groups.set(key, { files: m.files, world: m.world, frameIds: [] });
      groups.get(key).frameIds.push(f.frameId);
    }
  }
  for (const g of groups.values()) {
    try {
      const o = { target: { tabId, frameIds: g.frameIds }, files: g.files };
      if (g.world) o.world = g.world;
      await api.scripting.executeScript(o);
    } catch { /* best effort: the generic scripts are already in */ }
  }
  return null;
}

// Extension installed/reloaded: tabs that were already open lack the static content scripts.
export async function injectOpenTabs(api = globalThis.chrome) {
  try {
    const m = api.runtime.getManifest();
    const pats = [...new Set((m.content_scripts ?? []).flatMap((e) => e.matches ?? []))];
    const tabs = await api.tabs.query({ url: pats });
    for (const t of tabs) if (t.id != null && t.url) await ensureInjected(t.id, api, t.url);
  } catch { /* no access: injected lazily on first command */ }
}

async function probeFrame(tabId, exclude, api) {
  try {
    const results = await api.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => (globalThis.PR && globalThis.PR.media && globalThis.PR.media.bestScore ? globalThis.PR.media.bestScore() : null),
    });
    return bestFrame(results, exclude);
  } catch { return null; }
}

// key.* while the window is not OS-focused: every frame stayed silent. Ask each frame who had an editable focused
// last and send to that one only. -> {res} | {err}
async function deliverPicked(tabId, action, args, api) {
  try {
    const results = await api.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => (globalThis.PR && globalThis.PR.keyboard && globalThis.PR.keyboard.focusInfo ? globalThis.PR.keyboard.focusInfo() : null),
    });
    const frameId = pickKeyFrame(results);
    if (frameId === null) return { err: 'no_reply' };
    return { res: await send(api, tabId, frameId, { pr: 'cmd', action, args: { ...args, _pick: true } }) };
  } catch (e) { return { err: classify(e) }; }
}

// Send to the tab honouring the frame strategy. Returns {res} | {err:'no_receiver'|'no_reply'}.
async function deliver(tab, action, args, api) {
  const tabId = tab.id;
  const msg = { pr: 'cmd', action, args };
  const strategy = frameStrategy(action);
  try {
    if (action === 'point.click') return { res: await pointClick(tab, api) };
    if (strategy === 'all') return { res: await send(api, tabId, undefined, msg) };
    if (strategy === 'top') return { res: await send(api, tabId, 0, msg) };
    const chosen = await getMediaFrame(tabId, api);
    try {
      return { res: await send(api, tabId, chosen ?? 0, msg) };
    } catch (e) {
      if (chosen === undefined || chosen === 0) throw e;
      await setMediaFrame(tabId, undefined, api); // the remembered frame is gone
      return { res: await send(api, tabId, 0, msg) };
    }
  } catch (e) {
    return { err: classify(e) };
  }
}

async function afterFullscreen(tab, res, api) {
  if (res?.ok && tab.windowId != null) {
    try { await api.windows.update(tab.windowId, { state: res.info === 'exit' ? 'normal' : 'fullscreen' }); } catch { /* ignore */ }
  }
  return res;
}

const SETTLE_MS = 600;
// The site ignored synthetic clicks (YouTube Skip ad): click for real through chrome.debugger when the user enabled it,
// then ask the content script whether the skip button is gone.
async function retryTrusted(tab, action, point, api) {
  const c = await trustedClick(point, tab, api);
  if (!c.ok) return c;
  if (action !== 'media.skipAd') return c;
  await new Promise((r) => setTimeout(r, SETTLE_MS));
  try {
    const frameId = (await getMediaFrame(tab.id, api)) ?? 0;
    const s = await api.tabs.sendMessage(tab.id, { pr: 'getState' }, { frameId });
    if (s?.ok && s.state && s.state.canSkipAd === true) return { ok: false, error: 'unsupported', info: 'not_skipped' };
  } catch { /* cannot verify: trust the click */ }
  return c;
}

// tabId (optional): act on that tab instead of picking one (the Point agent stays on the tab its goal started in).
export async function route({ action, args, tabId }, chromeApi = globalThis.chrome) {
  try {
    if (isTabAction(action)) return await routeTabAction({ action, args, tabId }, chromeApi); // T18: SW-only, no content script
    const tab = tabId === undefined ? await pickTarget(action, chromeApi) : await chromeApi.tabs.get(tabId).catch(() => null);
    if (!tab || tab.id == null) return { ok: false, error: 'no_media' };
    if (isRestrictedUrl(tab.url)) return { ok: false, error: 'restricted_page' };
    const strategy = frameStrategy(action);

    // T19: optional trusted input (chrome.debugger) for key.* and YouTube fullscreen; falls back to the content script.
    const trusted = await trustedRoute({ action, args }, tab, chromeApi);
    if (trusted.res) return trusted.res;
    const addInfo = (r) => (trusted.info && r.ok && r.info === undefined ? { ...r, info: trusted.info } : r);

    let r = await deliver(tab, action, args, chromeApi);
    if (r.err === 'no_receiver') { // content script missing: inject if the extension has access, then retry once
      const bad = await ensureInjected(tab.id, chromeApi, tab.url);
      if (bad) return { ok: false, error: bad };
      r = await deliver(tab, action, args, chromeApi);
    }
    if (r.err === 'no_reply' && strategy === 'all') r = await deliverPicked(tab.id, action, args, chromeApi);
    if (r.err) {
      if (r.err === 'no_reply') return { ok: false, error: strategy === 'all' ? 'no_focused_field' : 'unsupported' };
      return { ok: false, error: 'needs_permission' };
    }
    let res = valid(r.res) ? r.res : { ok: false, error: 'unsupported' };

    if (strategy === 'media' && !res.ok && res.error === 'no_media') {
      // The remembered/top frame has no media: look for another frame with some (e.g. an embedded player).
      const tried = (await getMediaFrame(tab.id, chromeApi)) ?? 0;
      const other = await probeFrame(tab.id, tried, chromeApi);
      if (other !== null) {
        try {
          const again = await chromeApi.tabs.sendMessage(tab.id, { pr: 'cmd', action, args }, { frameId: other });
          if (valid(again)) { await setMediaFrame(tab.id, other, chromeApi); res = again; }
        } catch { /* keep no_media */ }
      }
    }
    if (action === 'media.fullscreen') res = await afterFullscreen(tab, res, chromeApi);
    if (!res.ok && res.info === 'click_ignored' && res.point) res = await retryTrusted(tab, action, res.point, chromeApi);
    else if (res.point !== undefined) { res = { ...res }; delete res.point; }
    return addInfo(res);
  } catch {
    return { ok: false, error: 'needs_permission' };
  }
}
