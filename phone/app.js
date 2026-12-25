// Phone app shell (PLAN 7). Public API for tab modules (media.js, scroll.js, keyboard.js):
//   sendCmd(action, args) -> Promise<{ok, error?, info?}>   (3 s timeout; never rejects; toasts errors)
//   sendVoice(text, onDelta) -> Promise<{ok, reply?, ran?, error?}>   (45 s timeout; never rejects; no toasts, the Voice tab shows errors)
//   sendAgent(text, {onStep}), agentStop(id), agentConfirm(id, n, ok)  (docs/AGENT.md)
//   onState(fn) -> unsubscribe                              (fn also gets the latest state immediately)
//   registerTab({id, label, icon, mount(el), enter?, leave?}) (mount runs once; enter/leave: user switches tab)
//   onConnection(fn), isConnected()
//   haptic(ms), toast(text, kind)
import { resolveConfig } from './config.js';
import {
  clearPairing, bootPlan, loadDevices, saveRemembered, forgetRemembered, touchRemembered, pickRemembered, phoneLabel,
} from './pairing-store.js';
import { makeDevice, findDeviceByK } from './shared/devices.js';
import { homeRoom } from './shared/pairing.js';
import { HOME_RETRY_BUDGET_MS } from './retry.js';
import { mountRememberBar } from './remember.js';
import { createSession } from './session.js';
import { createPhoneSignaling } from './signaling.js';
import { createPhonePeer } from './rtc.js';
import { createDcAuth } from './dc-auth.js';
import { renderScreen } from './screens.js';
import { createWakeLock } from './wakelock.js';

const $ = (id) => document.getElementById(id);
const stateListeners = new Set();
const tabs = [];
const mounted = new Set();
let lastState = null;
let session = null;
let connected = false;
let activeTab = null;
let pairing = null; // {room,k} of the current session
let rememberBar = null;
let visibilityHooked = false;
// localStorage holds remembered laptops (T17). Unavailable (private mode): behave as if nothing is remembered.
const local = (() => { try { return globalThis.localStorage; } catch { return null; } })()
  ?? { getItem: () => null, setItem: () => { throw new Error('no storage'); }, removeItem: () => {} };

const ERROR_TEXT = {
  restricted_page: "The laptop's current page can't be controlled.",
  needs_permission: 'On the laptop, open the extension popup and click "Enable on this site".',
  no_media: 'No video or audio found on the laptop tab.',
  no_focused_field: 'Click a text field on the laptop first.',
  autoplay_blocked: 'The browser blocked playback. Click the page once on the laptop.',
  unsupported: 'Not supported on this site.',
  main_unavailable: 'The player is not ready yet.',
  rate_limited: 'Too fast. Slow down a little.',
  not_skippable_yet: 'The ad cannot be skipped yet.',
  needs_trusted: 'YouTube ignored the tap. On the laptop: extension popup \u2192 Advanced \u2192 turn on trusted input, then try again.',
  unknown_action: 'This command needs a newer extension — reload it in chrome://extensions',
  timeout: 'The laptop did not answer.',
  not_connected: 'Not connected.',
  disconnected: 'Connection lost.',
};

// Friendly text for a failed ack; not_skippable_yet carries the countdown seconds in info.
export function errorText(ack, action) {
  if (ack?.error === 'not_skippable_yet') return /^\d+$/.test(ack.info ?? '') ? `Ad can be skipped in ${ack.info}s` : ERROR_TEXT.not_skippable_yet;
  if (ack?.error === 'unsupported' && ack.info === 'no_ad') return 'No ad is playing.';
  if (ack?.error === 'unsupported' && ack.info === 'not_skipped') return "The ad did not skip. Try again.";
  if (ack?.error === 'unsupported' && ack.info === 'click_ignored') return 'The site ignored the tap. Use the laptop to click it.';
  if (ack?.error === 'unsupported' && ack.info === 'ad_showing') return "Can't seek during an ad.";
  if (ack?.error === 'unsupported' && (ack.info === 'no_selection' || ack.info === 'stale_id')) return 'Press an arrow to select something first.';
  if (ack?.error === 'unsupported' && ack.info === 'covered') return 'That item is hidden behind a popup or drawer.';
  if (ack?.error === 'unsupported' && ack.info === 'no_items') return 'Nothing clickable found on this page.';
  if (ack?.error === 'unsupported' && ack.info === 'no_history') return `Nothing to go ${action === 'nav.forward' ? 'forward' : 'back'} to.`;
  return ERROR_TEXT[ack?.error] ?? `Failed: ${ack?.error ?? 'unknown error'}`;
}

export function haptic(ms = 10) { // ms may be a vibrate pattern array
  try { navigator.vibrate?.(ms); } catch { /* not supported (iOS) */ }
}

export function toast(text, kind = 'info') {
  const box = $('toasts');
  if (!box) return;
  const t = document.createElement('div');
  t.className = `toast ${kind}`;
  t.textContent = text;
  box.append(t);
  while (box.children.length > 3) box.firstChild.remove();
  setTimeout(() => t.remove(), kind === 'error' ? 4500 : 2500);
}

export function onState(fn) {
  stateListeners.add(fn);
  if (lastState) fn(lastState);
  return () => stateListeners.delete(fn);
}

// onConnection(fn): fn(true|false) whenever the session enters or leaves the connected screen.
const connListeners = new Set();
export function onConnection(fn) { connListeners.add(fn); return () => connListeners.delete(fn); }
export const isConnected = () => connected;

export async function sendCmd(action, args = {}, quiet) { // quiet: one error code not to toast
  if (!session) return { ok: false, error: 'not_connected' };
  const ack = await session.sendCmd(action, args);
  // scroll.by streams many small commands; a rate-limit reply is expected under load and must not spam toasts.
  if (!ack?.ok) { if (ack?.error !== quiet && !(action === 'scroll.by' && ack?.error === 'rate_limited')) toast(errorText(ack, action), 'error'); }
  else if (ack.info === 'trusted_click') haptic([12, 40, 12]);
  return ack;
}

export async function sendVoice(text, onDelta) {
  if (!session) return { ok: false, error: 'disconnected' };
  return session.sendVoice(text, onDelta);
}

// Not async: the returned promise carries .id, which agentStop and agentConfirm need.
export function sendAgent(text, opts) {
  return session ? session.sendAgent(text, opts) : Promise.resolve({ ok: false, error: 'disconnected' });
}
export const agentStop = (id) => session?.agentStop(id) ?? false;
export const agentConfirm = (id, n, ok) => session?.agentConfirm(id, n, ok) ?? false;

export function registerTab(tab) {
  if (tabs.some((t) => t.id === tab.id)) return;
  tabs.push(tab);
  if (connected) renderTabs();
}

function showTab(id) {
  activeTab = id;
  try { sessionStorage.setItem('pr.tab', id); } catch { /* ignore */ }
  for (const t of tabs) {
    const panel = $(`panel-${t.id}`);
    const on = t.id === id;
    panel.hidden = !on;
    $(`tab-${t.id}`).setAttribute('aria-selected', String(on));
    if (on && !mounted.has(t.id)) { mounted.add(t.id); t.mount(panel); }
  }
}

function renderTabs() {
  const bar = $('tabbar');
  const panels = $('panels');
  for (const t of tabs) {
    if ($(`tab-${t.id}`)) continue;
    const b = document.createElement('button');
    b.type = 'button'; b.id = `tab-${t.id}`; b.className = 'tab';
    b.setAttribute('role', 'tab');
    const icon = document.createElement('span'); icon.className = 'tab-icon'; icon.textContent = t.icon ?? '';
    const label = document.createElement('span'); label.textContent = t.label;
    b.append(icon, label);
    b.addEventListener('click', () => {
      haptic(8);
      const from = activeTab;
      showTab(t.id);
      if (from === t.id) return; // enter/leave: only on the user's own switch, never on a reconnect re-render
      tabs.find((x) => x.id === from)?.leave?.();
      t.enter?.();
    });
    bar.append(b);
    const p = document.createElement('section');
    p.id = `panel-${t.id}`; p.className = 'panel'; p.hidden = true;
    p.setAttribute('role', 'tabpanel');
    panels.append(p);
  }
  let saved = null;
  try { saved = sessionStorage.getItem('pr.tab'); } catch { /* ignore */ }
  const want = tabs.some((t) => t.id === activeTab) ? activeTab : tabs.some((t) => t.id === saved) ? saved : tabs[0]?.id;
  if (want) showTab(want);
}

const wake = createWakeLock({
  request: async () => (await navigator.wakeLock?.request('screen')) ?? null,
  wanted: () => connected && document.visibilityState === 'visible',
});
const acquireWakeLock = () => wake.acquire();

const currentDevice = () => (pairing ? findDeviceByK(loadDevices(local), pairing.k) : null);

function mountBar() {
  if (rememberBar) return rememberBar.sync();
  rememberBar = mountRememberBar($('remote'), {
    isRemembered: () => !!currentDevice(),
    label: () => currentDevice()?.label ?? null,
    remember: async () => {
      const r = await session?.remember(phoneLabel(navigator.userAgent));
      if (!r?.ok || !pairing) { toast('Could not remember this laptop. Try again.', 'error'); return false; }
      if (!saveRemembered(local, await makeDevice(pairing.k, r.label ?? 'My laptop', Date.now(), homeRoom))) { toast('This browser cannot save it (private mode?).', 'error'); return false; }
      toast('Remembered. Next time just open this page.');
      return true;
    },
    forget: () => { const d = currentDevice(); if (d) forgetRemembered(local, sessionStorage, d.id); toast('Forgotten on this phone'); },
  });
}

// "Forget this laptop" from a connecting/error screen: wipe k here, stop, and show the next sensible screen.
function forgetCurrentAndRestart() {
  const d = currentDevice();
  if (d) forgetRemembered(local, sessionStorage, d.id);
  clearPairing(sessionStorage);
  const old = session;
  session = null; // its final 'ended' screen is ignored
  old?.end();
  boot();
}

function onScreen(s) {
  const was = connected;
  connected = s.name === 'connected';
  if (was !== connected) connListeners.forEach((fn) => { try { fn(connected); } catch { /* listener bug */ } });
  document.body.dataset.connected = String(connected);
  $('screen').hidden = connected;
  $('remote').hidden = !connected;
  if (connected) {
    renderTabs(); acquireWakeLock(); haptic(15); mountBar();
    const d = currentDevice();
    if (d) touchRemembered(local, d.id);
  }
  else {
    wake.release();
    renderScreen($('screen'), { ...s, remembered: !!currentDevice() }, {
      retry: () => session?.retry(),
      forget: (id) => (id ? (forgetRemembered(local, sessionStorage, id), boot()) : forgetCurrentAndRestart()),
      connect: (id) => { pickRemembered(sessionStorage, id); boot(); },
    });
    if (s.name === 'bad_pairing' || s.name === 'ended') clearPairing(sessionStorage);
  }
}

function boot() {
  if (!globalThis.crypto?.subtle) return onScreen({ name: 'insecure' });
  const config = resolveConfig(location.hostname, location.search);
  const plan = bootPlan(location.hash, sessionStorage, local);
  if (plan.scrub) history.replaceState(null, '', location.pathname + location.search); // the secret leaves the address bar
  pairing = null;
  if (plan.kind === 'invalid') return onScreen({ name: 'bad_pairing', reason: 'bad_link' });
  if (plan.kind === 'choose') return onScreen({ name: 'choose', devices: plan.devices });
  if (plan.kind === 'none') return onScreen({ name: 'no_pairing', reason: 'no_pairing' });
  const remembered = plan.kind === 'device';
  pairing = remembered ? { room: plan.device.id, k: plan.device.k } : plan.pairing;
  const mine = createSession({
    room: pairing.room, k: pairing.k, config,
    retryBudgetMs: remembered ? HOME_RETRY_BUDGET_MS : undefined,
    createSignaling: createPhoneSignaling, createPeer: createPhonePeer, createDcAuth,
    onScreen: (s) => { if (session === mine) onScreen(s); },
    onState: (st) => { lastState = st; stateListeners.forEach((fn) => { try { fn(st); } catch { /* listener bug */ } }); },
  });
  session = mine;
  if (!visibilityHooked) {
    visibilityHooked = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') { acquireWakeLock(); session?.nudge(); }
    });
  }
  session.start();
}

// PWA: offline app shell (phone/sw.js). Failure is harmless; signaling and WebRTC do not depend on it.
function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || !globalThis.isSecureContext || location.hostname === 'localhost') return;
  addEventListener('load', () => { navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(() => {}); });
}

if (typeof document !== 'undefined') { registerServiceWorker(); boot(); }
