// Target selection (PLAN 6.1). Pure helpers first (unit-tested), chrome.* wrappers last.

const RESTRICTED = /^(chrome|chrome-extension|chrome-error|chrome-untrusted|edge|about|devtools|view-source):/i;
const STORE = /^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore|generativelanguage\.googleapis\.com|openrouter\.ai)(\/|$)/i;
// The last two are the voice API hosts: required for the SW fetch, never a remote-control target.
// A tab.url that is undefined means "no host permission to read it" (no `tabs` permission), so it is NOT restricted by
// itself; router.js classifies those from the scripting error instead.
export const isRestrictedUrl = (url) => typeof url === 'string' && (url === '' || RESTRICTED.test(url) || STORE.test(url));

// executeScript failure text for pages extensions can never script (chrome://, Web Store, other extensions).
export const isRestrictedError = (e) =>
  /chrome:\/\/|chrome-extension:|extensions gallery|cannot be scripted|chrome-error|devtools|view-source/i.test(String(e?.message ?? e));

export const originPattern = (url) => {
  try { const u = new URL(url); return /^https?:$/.test(u.protocol) ? `${u.protocol}//${u.host}/*` : null; } catch { return null; }
};

// How a command reaches the frames of the target tab.
//   'media' -> the frame that last reported media (else 0, else probe)   'all' -> broadcast, first reply wins
//   'top'   -> frame 0 only
export const frameStrategy = (action) => (action.startsWith('media.') ? 'media' : action.startsWith('key.') ? 'all' : 'top');

// media: audible tab in the last-focused window > any audible tab > the active tab of the last-focused window.
export const chooseTab = ({ audibleFocused = [], audibleAny = [], active = [] }) =>
  audibleFocused[0] ?? audibleAny[0] ?? active[0] ?? null;

export async function pickTarget(action, chromeApi = globalThis.chrome) {
  if (action.startsWith('media.')) {
    const [audibleFocused, audibleAny, active] = await Promise.all([
      chromeApi.tabs.query({ audible: true, lastFocusedWindow: true }),
      chromeApi.tabs.query({ audible: true }),
      chromeApi.tabs.query({ active: true, lastFocusedWindow: true }),
    ]);
    return chooseTab({ audibleFocused, audibleAny, active });
  }
  const [tab] = await chromeApi.tabs.query({ active: true, lastFocusedWindow: true });
  return tab ?? null;
}

// ---- per-tab media frame bookkeeping (pure) ----
// entry = the frameId currently chosen for the tab (or undefined); entryAmbient = that frame only has a muted loop.
// Returns the new entry, whether it is ambient, and whether the state message should be forwarded to the phone.
// An ambient frame (muted loop) never steals the entry from a non-ambient one, and yields to any non-ambient frame that
// reports media, playing or paused.
export function applyMediaState(entry, frameId, state, entryAmbient = false) {
  if (state && state.hasMedia) {
    const ambient = state.ambient === true;
    if (entry === undefined || entry === frameId) return { entry: frameId, ambient, forward: true };
    if (entryAmbient && !ambient) return { entry: frameId, ambient, forward: true };
    if (state.playing && !ambient) return { entry: frameId, ambient, forward: true };
    return { entry, ambient: entryAmbient, forward: false };
  }
  if (entry === frameId) return { entry: undefined, ambient: false, forward: true };
  if (entry === undefined && frameId === 0) return { entry, ambient: false, forward: true };
  return { entry, ambient: entryAmbient, forward: false };
}

// Highest-scoring frame from executeScript results [{frameId, result}] (result = PR.media.bestScore() | null).
export function bestFrame(results, exclude) {
  let best = null;
  for (const r of results ?? []) {
    if (typeof r?.result !== 'number' || r.frameId === exclude) continue;
    if (!best || r.result > best.result) best = r;
  }
  return best ? best.frameId : null;
}

// Frame to type into when the Chrome window is not OS-focused and several frames hold a stale editable focus.
// results = executeScript results [{frameId, result: PR.keyboard.focusInfo()}]: the editable frame that was focused last.
export function pickKeyFrame(results) {
  let best = null;
  for (const r of results ?? []) {
    const v = r?.result;
    if (!v || v.editable !== true || typeof v.at !== 'number') continue;
    if (!best || v.at > best.at) best = { frameId: r.frameId, at: v.at };
  }
  return best ? best.frameId : null;
}
