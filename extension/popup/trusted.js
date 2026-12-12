// "Advanced: trusted input" toggle (T19): Google Docs typing + YouTube Skip ad. Dev/unpacked build only: Chrome does not
// allow `debugger` as an optional permission, so it is required there and stripped from the Store build. Off by default.
import { STORAGE_KEY } from '../background/trusted-input.js';

export const hasDebugger = (api = chrome) => (api.runtime?.getManifest?.().permissions || []).includes('debugger');

export async function initTrustedToggle($, api = chrome) {
  if (!hasDebugger(api)) { $('trusted').hidden = true; return; }
  $('trusted').hidden = false;
  const box = $('trustedToggle');
  const note = (t) => { $('trustedNote').textContent = t; $('trustedNote').hidden = !t; };
  const refresh = async () => { box.checked = (await api.storage.local.get(STORAGE_KEY))?.[STORAGE_KEY] === true; };
  box.addEventListener('change', async () => {
    note('');
    await api.storage.local.set({ [STORAGE_KEY]: box.checked }); // off: the SW detaches on its storage listener / idle timer
    if (box.checked) note('On. Chrome shows the debugging bar while it types or clicks for you.');
  });
  api.storage.onChanged.addListener((ch, area) => { if (area === 'local' && ch[STORAGE_KEY]) refresh().catch(() => {}); });
  await refresh().catch(() => {});
}
