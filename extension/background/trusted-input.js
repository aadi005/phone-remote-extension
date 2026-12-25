// Optional trusted-input mode (PLAN 12 T19; dev/unpacked builds only: `debugger` is a required permission there, since
// Chrome does not allow it as optional, and the Store package strips it). Synthetic DOM key events are untrusted, so canvas editors such as Google Docs ignore them.
// With chrome.debugger the browser itself injects the input: Input.insertText for key.text, Input.dispatchKeyEvent for
// key.special (and an 'f' key for true fullscreen on YouTube). Chrome shows its "started debugging this browser" infobar
// while attached, so we attach lazily, detach after 30 s idle, on tab change/close and when the session ends.
// The mode flag lives in chrome.storage.local {trustedInput:true}; the popup toggle sets it.
import { isRestrictedUrl } from './targets.js';

export const STORAGE_KEY = 'trustedInput';
export const IDLE_MS = 30_000;
export const PROTOCOL = '1.3';

// ---- pure helpers (unit-tested) ----
// key -> {key, code, vk, text?, modifiers?}. Modifiers bitmask: Shift = 8.
export const KEY_DEFS = Object.freeze({
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  ShiftTab: { key: 'Tab', code: 'Tab', vk: 9, modifiers: 8 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  f: { key: 'f', code: 'KeyF', vk: 70, text: 'f' },
});

// The two Input.dispatchKeyEvent params objects (down, up) for a key name, or null.
export function keyEvents(name) {
  const d = Object.hasOwn(KEY_DEFS, name) ? KEY_DEFS[name] : null;
  if (!d) return null;
  const base = { key: d.key, code: d.code, windowsVirtualKeyCode: d.vk, nativeVirtualKeyCode: d.vk, modifiers: d.modifiers ?? 0 };
  const down = { type: 'keyDown', ...base, ...(d.text ? { text: d.text, unmodifiedText: d.text } : {}) };
  return [down, { type: 'keyUp', ...base }];
}

export const isYouTubeWatch = (url) => {
  try { const u = new URL(url); return /(^|\.)youtube\.com$/.test(u.hostname) && u.pathname !== '/'; } catch { return false; }
};
const WEBSTORE = /^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)(\/|$)/i;
// Never attach to browser-internal pages, the Web Store, other extensions, or pages whose URL we cannot read.
export const canAttach = (url) => typeof url === 'string' && url !== '' && !isRestrictedUrl(url) && !WEBSTORE.test(url) && /^https?:/i.test(url);

// ---- state ----
const attached = new Map(); // tabId -> idle timer
const selfDetach = new Set(); // tabIds we are detaching ourselves (their onDetach is not a user action)
let notice = null; // reported on the next key ack after the user cancelled debugging
let timers = { set: (f, ms) => setTimeout(f, ms), clear: (t) => clearTimeout(t) };
const attaching = new Map(); // tabId -> in-flight attach promise (concurrent commands share one attach)
export function _resetForTests(t) { attached.clear(); attaching.clear(); selfDetach.clear(); notice = null; timers = t ?? { set: (f, ms) => setTimeout(f, ms), clear: (x) => clearTimeout(x) }; }
export const _attachedIds = () => [...attached.keys()];

const dbg = (api) => api?.debugger;

export async function isEnabled(api = globalThis.chrome) {
  try {
    if (!dbg(api)) return false;
    const v = (await api.storage.local.get(STORAGE_KEY))?.[STORAGE_KEY];
    if (v !== true) return false;
    return !!(await api.permissions.contains({ permissions: ['debugger'] }));
  } catch { return false; }
}

export async function setEnabled(on, api = globalThis.chrome) {
  await api.storage.local.set({ [STORAGE_KEY]: !!on });
  if (!on) await detachAll(api);
}

async function detach(tabId, api) {
  const inflight = attaching.get(tabId);
  if (inflight) await inflight.catch(() => {});
  const t = attached.get(tabId);
  if (t !== undefined) timers.clear(t);
  attached.delete(tabId);
  selfDetach.add(tabId);
  try { await dbg(api).detach({ tabId }); } catch { /* already gone */ }
  selfDetach.delete(tabId);
}
// Also covers attaches still in flight: detach() waits for them to settle, then detaches whatever they attached.
export async function detachAll(api = globalThis.chrome) {
  await Promise.all([...new Set([...attached.keys(), ...attaching.keys()])].map((id) => detach(id, api)));
}

function touch(tabId, api) {
  const old = attached.get(tabId);
  if (old !== undefined) timers.clear(old);
  attached.set(tabId, timers.set(() => { detach(tabId, api).catch(() => {}); }, IDLE_MS));
}

function ensureAttached(tabId, api) {
  if (attached.has(tabId)) { touch(tabId, api); return Promise.resolve(true); }
  let p = attaching.get(tabId);
  if (!p) {
    p = attachOnce(tabId, api).finally(() => { attaching.delete(tabId); });
    attaching.set(tabId, p);
  }
  return p;
}

async function attachOnce(tabId, api) {
  const d = dbg(api);
  try {
    await d.attach({ tabId }, PROTOCOL);
  } catch (e) {
    // A previous SW life may have left our own attachment behind: take it over once.
    if (!/already attached/i.test(String(e?.message ?? e))) return false;
    try { await d.detach({ tabId }); await d.attach({ tabId }, PROTOCOL); } catch { return false; }
  }
  touch(tabId, api);
  return true;
}

const send = (api, tabId, method, params) => dbg(api).sendCommand({ tabId }, method, params);

// Runs the trusted input for an action on a tab. Throws when the debugger fails.
async function perform(tabId, action, args, api) {
  if (action === 'key.text') { await send(api, tabId, 'Input.insertText', { text: args.text }); return; }
  const name = action === 'media.fullscreen' ? 'f' : args.key;
  const evs = keyEvents(name);
  if (!evs) throw new Error('unsupported key');
  const n = action === 'key.special' ? (args.count ?? 1) : 1;
  for (let i = 0; i < n; i++) for (const ev of evs) await send(api, tabId, 'Input.dispatchKeyEvent', ev);
}

const withNotice = (res) => { if (notice && res.ok) { res = { ...res, info: res.info ?? notice }; notice = null; } return res; };

// Router hook. -> {res} when handled; {info?} when the normal content-script path must be used (info is added to its ack).
export async function trustedRoute({ action, args }, tab, api = globalThis.chrome) {
  try {
    const isKey = action === 'key.text' || action === 'key.special';
    if (!isKey && !(action === 'media.fullscreen' && isYouTubeWatch(tab?.url))) return {};
    if (notice && !(await isEnabled(api))) { const info = notice; notice = null; return { info }; }
    if (!(await isEnabled(api))) return {};
    if (!tab || tab.id == null || !canAttach(tab.url)) return {};
    if (!(await ensureAttached(tab.id, api))) return { info: 'fallback' };
    try {
      await perform(tab.id, action, args ?? {}, api);
    } catch {
      await detach(tab.id, api);
      return { info: 'fallback' };
    }
    return { res: withNotice({ ok: true, info: 'trusted' }) };
  } catch { return { info: 'fallback' }; }
}

// A real left click at a viewport point (CSS px, top frame) of the tab, via CDP. Used when a site ignores synthetic clicks
// (YouTube Skip ad). -> {ok:true} | {ok:false, error:'needs_trusted', info:'skip'} when the mode is off / not attachable
// | {ok:false, error:'unsupported', info:'click_ignored'} when the debugger fails.
export async function trustedClick(point, tab, api = globalThis.chrome) {
  const off = { ok: false, error: 'needs_trusted', info: 'skip' };
  try {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return { ok: false, error: 'unsupported', info: 'click_ignored' };
    if (!dbg(api)) return { ok: false, error: 'unsupported', info: 'click_ignored' }; // Store build: no trusted input to offer
    if (!(await isEnabled(api))) return off;
    if (!tab || tab.id == null || !canAttach(tab.url)) return off;
    if (!(await ensureAttached(tab.id, api))) return off;
    const { x, y } = point;
    try {
      await send(api, tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
      await send(api, tab.id, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
      await send(api, tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
    } catch {
      await detach(tab.id, api);
      return { ok: false, error: 'unsupported', info: 'click_ignored' };
    }
    touch(tab.id, api);
    return { ok: true, info: 'trusted_click' };
  } catch { return off; }
}

// Attaches ahead of trustedClick, for a caller that must read coordinates with the infobar already up. -> attached?
export const prepareClick = async (tab, api = globalThis.chrome) => tab?.id != null && canAttach(tab.url) && ensureAttached(tab.id, api);

// ---- lifecycle listeners (registered once when router.js is imported at SW top level) ----
let wired = null;
export function wire(api = globalThis.chrome) {
  if (wired === api || !dbg(api)?.onDetach) return;
  wired = api;
  dbg(api).onDetach.addListener((source, reason) => {
    const id = source?.tabId;
    if (id == null || selfDetach.has(id)) return;
    const t = attached.get(id);
    if (t !== undefined) timers.clear(t);
    const was = attached.delete(id);
    if (was && reason === 'canceled_by_user') { // the user clicked Cancel on Chrome's debugging infobar
      notice = 'trusted_off';
      api.storage.local.set({ [STORAGE_KEY]: false }).catch(() => {});
    }
  });
  api.tabs?.onActivated?.addListener(({ tabId }) => {
    for (const id of [...attached.keys()]) if (id !== tabId) detach(id, api).catch(() => {});
  });
  api.tabs?.onRemoved?.addListener((tabId) => { detach(tabId, api).catch(() => {}); });
  // Session ended (record removed or dormant): do not leave the infobar up.
  api.storage?.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes[STORAGE_KEY] && changes[STORAGE_KEY].newValue !== true) { detachAll(api).catch(() => {}); return; }
    if (area !== 'session' || !changes.session) return;
    const rec = changes.session.newValue;
    if (!rec || rec.phase === 'dormant' || rec.phase === 'idle') detachAll(api).catch(() => {});
  });
}
