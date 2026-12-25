// Popup controller. Talks to the service worker via runtime messages and a "popup" port (see background/session.js).
import { viewFor, errorView, diagRows, isUnpackedManifest, accessView, devicesView } from './view.js';
import { accessState, ALL_SITES } from '../background/permissions.js';
import { initTrustedToggle } from './trusted.js';

const $ = (id) => document.getElementById(id);
const BUTTONS = { start: 'startSession', end: 'endSession', resume: 'resumeSession', newQr: 'newQr' };
let current = null;
let drawnUrl = null;

function drawQr(url) {
  if (url === drawnUrl) return;
  drawnUrl = url;
  const canvas = $('qr');
  const ctx = canvas.getContext('2d');
  const qr = globalThis.qrcode(0, 'M'); // type 0 = smallest version that fits
  qr.addData(url, 'Byte');
  qr.make();
  const count = qr.getModuleCount();
  const quiet = 2; // modules of white border
  const size = 240 * (window.devicePixelRatio || 1);
  canvas.width = canvas.height = size;
  const cell = Math.floor(size / (count + quiet * 2));
  const off = Math.floor((size - cell * count) / 2);
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = '#000';
  for (let r = 0; r < count; r++) for (let c = 0; c < count; c++) if (qr.isDark(r, c)) ctx.fillRect(off + c * cell, off + r * cell, cell, cell);
}

function render(status, view = viewFor(status)) {
  current = status;
  $('dot').dataset.tone = view.tone;
  $('title').textContent = view.title;
  $('text').textContent = view.text;
  $('note').textContent = view.note;
  $('note').hidden = !view.note;
  const tips = $('tips');
  tips.replaceChildren(...view.tips.map((t) => Object.assign(document.createElement('li'), { textContent: t })));
  tips.hidden = !view.tips.length;

  const showQr = view.showQr && !!status?.url;
  $('qrBox').hidden = !showQr;
  $('notice').hidden = !showQr && !(status && status.url && status.phase === 'connected');
  if (showQr) { drawQr(status.url); $('linkText').value = status.url; } else { drawnUrl = null; $('linkText').value = ''; }

  for (const id of Object.keys(BUTTONS)) $(id).hidden = !view.buttons.includes(id);
  $('start').textContent = view.startLabel ?? 'Start';
  renderDevices(status);

  const rows = diagRows(status?.diag);
  $('diag').hidden = !rows.length;
  $('diagRows').replaceChildren(...rows.flatMap(([k, v]) => [
    Object.assign(document.createElement('dt'), { textContent: k }),
    Object.assign(document.createElement('dd'), { textContent: v }),
  ]));

  if (!$('dev').hidden) {
    $('env').value = status?.env ?? 'prod';
    $('devInfo').textContent = status?.signalUrl ? `${status.signalUrl}  |  ${status.phoneOrigin}` : '';
  }
}

function renderDevices(status) {
  const rows = devicesView(status);
  $('devices').hidden = !rows.length;
  $('deviceList').replaceChildren(...rows.map((d) => {
    const li = document.createElement('li');
    const name = document.createElement('div');
    name.className = 'device-name';
    name.textContent = d.name;
    const sub = document.createElement('div');
    sub.className = 'note';
    sub.textContent = d.detail;
    const info = document.createElement('div');
    info.append(name, sub);
    li.append(info);
    if (d.canStart) {
      const go = document.createElement('button');
      go.type = 'button'; go.textContent = 'Start'; go.className = d.primary ? 'primary' : '';
      go.setAttribute('aria-label', `Start and wait for ${d.name}`);
      go.addEventListener('click', () => send({ type: 'startSession', deviceId: d.id }));
      li.append(go);
    }
    const del = document.createElement('button');
    del.type = 'button'; del.textContent = 'Forget'; del.className = 'danger';
    del.setAttribute('aria-label', `Forget ${d.name}`);
    del.addEventListener('click', () => send({ type: 'forgetDevice', id: d.id }));
    li.append(del);
    return li;
  }));
}

async function send(msg) {
  try {
    const res = await chrome.runtime.sendMessage(msg);
    if (res?.ok === false) render(current, errorView(res.error));
    else if (res?.status) render(res.status);
    return res;
  } catch (e) {
    render(current, errorView(String(e?.message ?? e)));
    return null;
  }
}

for (const [id, type] of Object.entries(BUTTONS)) $(id).addEventListener('click', () => send({ type }));

$('toggleLink').addEventListener('click', () => {
  const show = $('linkText').hidden;
  $('linkText').hidden = !show;
  $('toggleLink').textContent = show ? 'Hide link' : 'Show link';
  $('toggleLink').setAttribute('aria-expanded', String(show));
});
$('copy').addEventListener('click', async () => {
  if (!current?.url) return;
  try { await navigator.clipboard.writeText(current.url); $('copy').textContent = 'Copied'; } catch { $('copy').textContent = 'Copy failed'; }
  setTimeout(() => { $('copy').textContent = 'Copy link'; }, 1500);
});

// Dev overrides exist only in unpacked builds (no update_url in the manifest).
initTrustedToggle($); // dev build only (hidden when the manifest lacks debugger); opt-in, off by default
if (isUnpackedManifest(chrome.runtime.getManifest())) {
  $('dev').hidden = false;
  $('env').addEventListener('change', async () => {
    const res = await send({ type: 'setDevOverrides', overrides: { env: $('env').value } });
    if (res?.ok) $('devInfo').textContent = `${res.status.signalUrl}  |  ${res.status.phoneOrigin}. End and Start to apply.`;
  });
}

// ---- Access section: current tab's permission state. permissions.request() must run directly in the click handler. ----
let activeTab = null;
let access = null;

async function refreshAccess() {
  try {
    [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true }); // url readable via activeTab
    const { origins = [] } = await chrome.permissions.getAll();
    access = accessState({ url: activeTab?.url, granted: origins, required: chrome.runtime.getManifest().host_permissions });
  } catch { activeTab = null; access = { state: 'unknown', host: '' }; }
  const v = accessView(access);
  $('access').hidden = false;
  $('accessText').textContent = v.text;
  $('enableSite').hidden = !v.buttons.includes('enableSite');
  $('enableAll').hidden = !v.buttons.includes('enableAll');
  $('removeAccess').hidden = !v.buttons.includes('remove');
  $('enableSite').textContent = v.labels.enableSite ?? '';
  $('enableAll').textContent = v.labels.enableAll ?? '';
  $('accessHint').textContent = v.hint;
  $('accessHint').hidden = !v.hint;
}
const setAccessNote = (t) => { $('accessNote').textContent = t; $('accessNote').hidden = !t; };

async function grant(origins) {
  setAccessNote('');
  let ok = false;
  try { ok = await chrome.permissions.request({ origins }); } catch (e) { setAccessNote(`Could not request access (${String(e?.message ?? e)}).`); }
  if (ok) {
    const res = await chrome.runtime.sendMessage({ type: 'permissionsChanged', tabId: activeTab?.id }).catch(() => null);
    if (res && res.injected && !res.injected.ok) setAccessNote('Enabled. Reload this tab if the phone still says it is not enabled.');
  } else if (!$('accessNote').textContent) setAccessNote('Access was not granted.');
  await refreshAccess();
}
$('enableSite').addEventListener('click', () => { if (access?.pattern) grant([access.pattern]); });
$('enableAll').addEventListener('click', () => grant(ALL_SITES));
$('removeAccess').addEventListener('click', async () => {
  setAccessNote('');
  const origins = access?.state === 'all' ? ALL_SITES : access?.pattern ? [access.pattern] : [];
  try { await chrome.permissions.remove({ origins }); } catch (e) { setAccessNote(`Could not remove access (${String(e?.message ?? e)}).`); }
  await chrome.runtime.sendMessage({ type: 'permissionsChanged', tabId: activeTab?.id, inject: false }).catch(() => null);
  if (!$('accessNote').textContent) setAccessNote('Removed. Reload the tab to stop the remote from running in it.');
  await refreshAccess();
});
refreshAccess();
$('voiceSettings').addEventListener('click', () => { chrome.runtime.openOptionsPage(); });

// sidePanel.open() must run straight from the click (user gesture), so the window id is fetched up front.
let windowId;
chrome.windows.getCurrent().then((w) => { windowId = w.id; }).catch(() => {});
$('agentPanel').addEventListener('click', () => {
  const failed = () => { $('agentPanel').textContent = 'Could not open the panel'; };
  // Window id not fetched yet: the active tab's id, if refreshAccess has it, opens the same panel.
  const target = windowId === undefined ? { tabId: activeTab?.id } : { windowId };
  try { chrome.sidePanel.open(target).then(() => window.close(), failed); } catch { failed(); }
});

// The SW can be stopped while the popup is open: reconnect the 'popup' port and ask for the status again.
let reconnects = 0;
function connectPort() {
  const port = chrome.runtime.connect({ name: 'popup' });
  port.onMessage.addListener((m) => { reconnects = 0; if (m?.kind === 'status') render(m.status); });
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    if (++reconnects > 20) return; // the extension itself is gone (reloaded): nothing to reconnect to
    setTimeout(() => { try { connectPort(); send({ type: 'getStatus' }); } catch { /* context invalidated */ } }, 500);
  });
}
connectPort();
send({ type: 'getStatus' });
