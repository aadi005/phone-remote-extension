// Per-site / all-sites permission helpers (PLAN 8.1, T16). Pure helpers first (unit-tested), chrome.* wrappers last.
// chrome.permissions.request must run in the popup on a click (user gesture); the SW only syncs and injects afterwards.
import { CONTENT_FILES } from './router.js';

export const SCRIPT_ID = 'pr-granted';
export const ALL_SITES = ['https://*/*', 'http://*/*'];
// Same list as manifest content_scripts[0].matches: those frames already get the scripts statically.
export const STATIC_MATCHES = [
  '*://*.youtube.com/*', '*://*.youtube-nocookie.com/*', '*://*.netflix.com/*', '*://*.primevideo.com/*', '*://www.amazon.com/gp/video/*', '*://open.spotify.com/*',
];

const RESTRICTED_SCHEME = /^(chrome|chrome-extension|chrome-error|chrome-untrusted|chrome-search|edge|about|devtools|view-source|file|data|blob|javascript|ftp|ws|wss):/i;
const STORE = /^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore|generativelanguage\.googleapis\.com|openrouter\.ai)(\/|$)/i;
// The last two are the voice API hosts: required for the SW fetch, never a remote-control target.

// 'restricted' when no extension can ever run there; 'unknown' when the URL is not readable; else 'ok'.
export function classifyUrl(url) {
  if (typeof url !== 'string' || url === '') return url === '' ? 'restricted' : 'unknown';
  if (RESTRICTED_SCHEME.test(url) || STORE.test(url)) return 'restricted';
  let u;
  try { u = new URL(url); } catch { return 'restricted'; }
  return u.protocol === 'https:' || u.protocol === 'http:' ? 'ok' : 'restricted';
}
export const isRestricted = (url) => classifyUrl(url) === 'restricted';

// https://host/* or http://host/* (ports are not part of match patterns); null for anything not grantable.
export function originPatternFor(url) {
  if (classifyUrl(url) !== 'ok') return null;
  const u = new URL(url);
  return u.hostname ? `${u.protocol}//${u.hostname}/*` : null;
}
export const hostOf = (url) => { try { return new URL(url).hostname; } catch { return ''; } };

// Does a match pattern (scheme://host/path with * wildcards) cover this URL? Enough for our patterns.
export function patternCovers(pattern, url) {
  const m = /^(\*|https?):\/\/(\*|\*\.[^/*]+|[^/*]+)\/(.*)$/.exec(pattern);
  let u;
  try { u = new URL(url); } catch { return false; }
  if (!m || !/^https?:$/.test(u.protocol)) return false;
  if (m[1] !== '*' && `${m[1]}:` !== u.protocol) return false;
  const h = u.hostname;
  if (m[2] !== '*') {
    if (m[2].startsWith('*.')) { const base = m[2].slice(2); if (h !== base && !h.endsWith(`.${base}`)) return false; }
    else if (h !== m[2]) return false;
  }
  const re = new RegExp(`^${m[3].split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  return re.test(u.pathname.slice(1) + u.search);
}
export const coveredBy = (patterns, url) => (patterns ?? []).some((p) => patternCovers(p, url));

export const hasAllSites = (origins) => ALL_SITES.every((p) => (origins ?? []).includes(p)) ||
  (origins ?? []).includes('<all_urls>') || (origins ?? []).includes('*://*/*');

// Optional origins currently granted = all granted origins minus the manifest's required host patterns.
export function optionalGranted(grantedOrigins, requiredHosts) {
  const req = new Set(requiredHosts ?? []);
  return [...new Set(grantedOrigins ?? [])].filter((o) => !req.has(o));
}
// Match list for the dynamically registered script (sorted, stable).
export const registeredMatches = (grantedOrigins, requiredHosts) => optionalGranted(grantedOrigins, requiredHosts).sort();

// Popup access state for the active tab. input: {url, granted: origins from getAll, required: manifest host_permissions}
// -> {state: 'restricted'|'unknown'|'builtin'|'all'|'granted'|'needed', host, pattern}
export function accessState({ url, granted, required }) {
  const kind = classifyUrl(url);
  if (kind !== 'ok') return { state: kind, host: '', pattern: null };
  const host = hostOf(url);
  const pattern = originPatternFor(url);
  if (coveredBy(required, url)) return { state: 'builtin', host, pattern };
  if (hasAllSites(granted)) return { state: 'all', host, pattern };
  if (coveredBy(optionalGranted(granted, required), url)) return { state: 'granted', host, pattern };
  return { state: 'needed', host, pattern };
}

// ---- chrome.* wrappers ----
export async function hasAccess(tab, api = globalThis.chrome) {
  const pattern = tab && originPatternFor(tab.url);
  if (!pattern) return false;
  try { return await api.permissions.contains({ origins: [pattern] }); } catch { return false; }
}

// Make the one dynamic content script match exactly the granted optional origins. Idempotent.
export async function syncRegisteredScripts(api = globalThis.chrome) {
  const [{ origins = [] }, manifest] = [await api.permissions.getAll(), api.runtime.getManifest()];
  const matches = registeredMatches(origins, manifest.host_permissions);
  const existing = (await api.scripting.getRegisteredContentScripts({ ids: [SCRIPT_ID] })).length > 0;
  if (!matches.length) {
    if (existing) await api.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] });
    return { matches, action: existing ? 'unregistered' : 'none' };
  }
  const script = {
    id: SCRIPT_ID, matches, excludeMatches: STATIC_MATCHES, js: CONTENT_FILES, allFrames: true,
    runAt: 'document_idle', persistAcrossSessions: true,
  };
  if (existing) await api.scripting.updateContentScripts([script]);
  else await api.scripting.registerContentScripts([script]);
  return { matches, action: existing ? 'updated' : 'registered' };
}

// Inject into all frames of a tab now (registered scripts only apply to future navigations). Never throws.
export async function injectTab(tabId, api = globalThis.chrome) {
  try {
    await api.scripting.executeScript({ target: { tabId, allFrames: true }, files: CONTENT_FILES });
    return { ok: true };
  } catch (e) { return { ok: false, error: String(e?.message ?? e) }; }
}

// After a grant (inject) or a removal (no inject): re-sync registered scripts and inject into the given (or the active) tab if we now have access.
export async function afterPermissionChange(tabId, { inject = true } = {}, api = globalThis.chrome) {
  const sync = await syncRegisteredScripts(api).catch((e) => ({ error: String(e?.message ?? e) }));
  if (!inject) return { ok: true, sync, injected: null }; // removal: activeTab must not re-inject
  let id = Number.isInteger(tabId) ? tabId : null;
  let tab = null;
  try {
    tab = id !== null ? await api.tabs.get(id) : (await api.tabs.query({ active: true, lastFocusedWindow: true }))[0];
    id = tab?.id ?? null;
  } catch { /* no tab */ }
  // tab.url may be unreadable without activeTab/host access; try the injection anyway, it fails cleanly.
  const injected = id !== null && !isRestricted(tab?.url) ? await injectTab(id, api) : { ok: false, error: 'no_tab' };
  return { ok: true, sync, injected };
}
