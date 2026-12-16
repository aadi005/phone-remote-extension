import { cleanVoiceSettings } from './settings.js';

const $ = (id) => document.getElementById(id);
let saved = { provider: 'gemini', geminiKey: '', openrouterKey: '' }; // keys stay here, never in the DOM

function show(msg) { $('msg').textContent = msg; }
function render() {
  $('provider').value = saved.provider;
  $('model').value = saved.model ?? '';
  for (const [k, id] of [['geminiKey', 'geminiState'], ['openrouterKey', 'openrouterState']]) {
    $(k).value = '';
    $(id).textContent = saved[k] ? 'Key saved' : 'No key';
  }
}

async function persist(next) {
  const r = cleanVoiceSettings(next);
  if (!r.ok) { show(r.error); return false; }
  try { await chrome.storage.local.set({ voice: r.value }); } catch { show('Could not save.'); return false; }
  saved = r.value;
  render();
  return true;
}

// A blank key field keeps the stored key; Clear is the only way to remove one.
function formValues() {
  return {
    provider: $('provider').value,
    geminiKey: $('geminiKey').value.trim() || saved.geminiKey,
    openrouterKey: $('openrouterKey').value.trim() || saved.openrouterKey,
    model: $('model').value,
  };
}

function adopt(voice) {
  const r = cleanVoiceSettings(voice);
  if (r.ok) saved = r.value;
  else if (voice && typeof voice === 'object') {
    // Stored value fails validation: keep its keys (Save then errors instead of overwriting them).
    const str = (v) => (typeof v === 'string' ? v : '');
    saved = { provider: voice.provider === 'openrouter' ? 'openrouter' : 'gemini', geminiKey: str(voice.geminiKey), openrouterKey: str(voice.openrouterKey) };
  }
}

// Load first, listeners after: a Save can never run against unloaded state.
try {
  adopt((await chrome.storage.local.get('voice')).voice);
  render();
  // Keys seeded from local-keys.json after this page opened: show them so a Save cannot wipe them.
  chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && c.voice) { adopt(c.voice.newValue); render(); } });
  $('save').disabled = false;
  $('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const ok = await persist(formValues());
    if (ok) show('Saved.');
  });
  for (const [btn, k] of [['clearGemini', 'geminiKey'], ['clearOpenrouter', 'openrouterKey']]) {
    $(btn).addEventListener('click', async () => { if (await persist({ ...formValues(), [k]: '' })) show('Key cleared.'); });
  }
} catch { show('Could not load settings; saving is disabled.'); for (const el of $('form').elements) el.disabled = true; }

// Last voice failure reason (set by background/voice.js in session storage; key already removed).
function showLastError(v) {
  $('lastError').textContent = v && typeof v.detail === 'string'
    ? `Last voice error (${new Date(v.at).toLocaleTimeString()}): ${v.error} — ${v.detail}` : '';
}
chrome.storage.session.get('voiceLastError').then((r) => showLastError(r.voiceLastError), () => {});
chrome.storage.onChanged.addListener((c, area) => { if (area === 'session' && c.voiceLastError) showLastError(c.voiceLastError.newValue); });
