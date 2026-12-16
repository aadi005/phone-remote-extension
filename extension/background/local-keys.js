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

  const saved = (await storage.get('voice')).voice;
  const cur = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  const next = { ...cur };
  let changed = false;
  for (const [n, v] of Object.entries(found)) if (!has(cur[n])) { next[n] = v; changed = true; }
  if (!changed) return false;
  if (!PROVIDERS.includes(next.provider)) next.provider = has(next.geminiKey) ? 'gemini' : 'openrouter';
  if (!cleanVoiceSettings(next).ok) return false; // never write settings the options page would reject
  await storage.set({ voice: next });
  return true;
}
