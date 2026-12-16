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

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  // A blank key field keeps the stored key; Clear is the only way to remove one.
  const ok = await persist({
    provider: $('provider').value,
    geminiKey: $('geminiKey').value.trim() || saved.geminiKey,
    openrouterKey: $('openrouterKey').value.trim() || saved.openrouterKey,
    model: $('model').value,
  });
  if (ok) show('Saved.');
});
for (const [btn, k] of [['clearGemini', 'geminiKey'], ['clearOpenrouter', 'openrouterKey']]) {
  $(btn).addEventListener('click', async () => { if (await persist({ ...saved, [k]: '' })) show('Key cleared.'); });
}

const { voice } = await chrome.storage.local.get('voice');
const r = cleanVoiceSettings(voice);
if (r.ok) saved = r.value;
render();
