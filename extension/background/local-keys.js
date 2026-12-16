// Local builds only: scripts/local-keys.js may put local-keys.json ({geminiKey?, openrouterKey?}) next to the manifest.
// On startup its keys fill EMPTY voice settings; a key the user saved is never overwritten. Values are never logged.
import { cleanVoiceSettings, PROVIDERS } from '../options/settings.js';

const NAMES = ['geminiKey', 'openrouterKey'];
const has = (v) => typeof v === 'string' && v.trim() !== '';

// fetchFn(url) and storage (chrome.storage.local shape) are injected for tests. Returns true if storage changed.
export async function seedLocalKeys({ fetchFn, url, storage }) {
  let file;
  try {
    const res = await fetchFn(url);
    if (!res.ok) return false; // normal for store builds: no file
    file = await res.json();
  } catch { return false; }
  if (!file || typeof file !== 'object' || Array.isArray(file)) return false;

  const found = {};
  for (const n of NAMES) {
    // same key rules as the options page; an invalid key is ignored, the others still count
    if (has(file[n]) && cleanVoiceSettings({ provider: PROVIDERS[0], [n]: file[n] }).ok) found[n] = file[n].trim();
  }
  if (!Object.keys(found).length) return false;

  const hashes = {};
  for (const [n, v] of Object.entries(found)) hashes[n] = await sha256(v);

  // Re-read right before writing; if voice/marker changed meanwhile (options page Save), decide again on fresh data.
  for (let attempt = 0; attempt < 3; attempt++) {
    const snap = await storage.get(['voice', 'voiceSeeded']);
    const plan = await decide(snap, found, hashes);
    if (!plan) return false;
    const again = await storage.get(['voice', 'voiceSeeded']);
    if (JSON.stringify(again) !== JSON.stringify(snap)) continue;
    await storage.set(plan);
    return true;
  }
  return false;
}

// Per key: empty and never seeded -> fill; still the key we seeded and the file rotated -> replace;
// empty but seeded before (user pressed Clear) or the user's own key -> leave alone. Marker holds hashes only.
async function decide(snap, found, hashes) {
  const cur = snap.voice && typeof snap.voice === 'object' && !Array.isArray(snap.voice) ? snap.voice : {};
  const marks = snap.voiceSeeded && typeof snap.voiceSeeded === 'object' && !Array.isArray(snap.voiceSeeded) ? snap.voiceSeeded : {};
  const next = { ...cur }, nextMarks = { ...marks };
  let changed = false;
  for (const [n, v] of Object.entries(found)) {
    const m = typeof marks[n] === 'string' ? marks[n] : '';
    const fill = has(cur[n]) ? m !== '' && m !== hashes[n] && (await sha256(cur[n].trim())) === m : m === '';
    if (!fill) continue;
    next[n] = v; nextMarks[n] = hashes[n]; changed = true;
  }
  if (!changed) return null;
  if (!PROVIDERS.includes(next.provider)) next.provider = has(next.geminiKey) ? 'gemini' : 'openrouter';
  if (!cleanVoiceSettings(next).ok) return null; // never write settings the options page would reject
  return { voice: next, voiceSeeded: nextMarks };
}

async function sha256(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
