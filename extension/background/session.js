// Session lifecycle in the service worker (PLAN 2.2-2.4). Everything is derived from chrome.storage.session so a
// restarted SW can pick up where it left off. Public API: start/end/resume/newQr/status (+ recover, port handlers).
import * as host from './offscreen-host.js';
import { route } from './router.js';
import { handleVoice } from './voice.js';
import { handleAgent, stopAgent, stopAllAgents } from './agent.js'; // static: its tabs.onRemoved listener registers at SW top level
import { connectPanel } from './panel.js';
import { resolveConfig, isUnpacked } from '../config.js';
import * as S from './session-state.js';
import { clampState } from '../shared/protocol.js';
import { homeRoom } from '../shared/pairing.js';
import { makeDevice, verifyDevice, parseDevices, upsertDevice, removeDevice, touchDevice, findDevice, cleanLabel } from '../shared/devices.js';

const KEY = 'session';
let offscreenPort = null;
const popupPorts = new Set();
let queue = Promise.resolve(); // serialises read-modify-write on the record
let confirming = null; // {id, n, resolve}: the agent run and confirm step waiting for the phone's yes/no
// The loop already posted the confirm step; agent.js treats no answer within 30 s as no.
const askPhone = (question, { id, n, signal }) => new Promise((resolve) => {
  const mine = (confirming = { id, n, resolve });
  signal.addEventListener('abort', () => { if (confirming === mine) confirming = null; }, { once: true });
});

// From the phone or the side panel: the first answer for the waiting step wins.
function answerConfirm(m) {
  if (confirming && confirming.id === m.id && confirming.n === m.n) { confirming.resolve(m.ok === true); confirming = null; }
}

const store = () => chrome.storage.session;

async function getConfig() {
  const { devOverrides } = await chrome.storage.local.get('devOverrides');
  return resolveConfig(devOverrides, isUnpacked(chrome.runtime.getManifest()));
}
const DEVICES_KEY = 'devices';
// Remembered pairings (contain k): chrome.storage.local only, never sent to a popup. Entries whose id is not homeRoom(k) are dropped.
export async function loadDevices() {
  const list = parseDevices((await chrome.storage.local.get(DEVICES_KEY))[DEVICES_KEY]);
  const ok = [];
  for (const d of list) if (await verifyDevice(d, homeRoom)) ok.push(d);
  return ok;
}
async function saveDevices(list) { await chrome.storage.local.set({ [DEVICES_KEY]: list }); }
let devQueue = Promise.resolve();
function mutateDevices(fn) {
  const run = devQueue.then(async () => { const next = await fn(await loadDevices()); if (next) await saveDevices(next); return next; });
  devQueue = run.catch(() => {});
  return run;
}
function hostLabel() {
  const p = globalThis.navigator?.userAgentData?.platform;
  return cleanLabel(p ? `${p} laptop` : 'Laptop', 'Laptop');
}

async function load() { return (await store().get(KEY))[KEY] ?? null; }
async function save(rec) { if (rec) await store().set({ [KEY]: rec }); else await store().remove(KEY); }

// fn(rec) -> {rec?: newRecord|null, ...rest}. Runs serialised; saves and broadcasts when rec changed.
function mutate(fn) {
  const run = queue.then(async () => {
    const cur = await load();
    const out = (await fn(cur)) ?? {};
    if ('rec' in out && out.rec !== cur) { await save(out.rec); await broadcast(out.rec); }
    return out;
  });
  queue = run.catch(() => {});
  return run;
}

export async function status(rec) {
  const r = rec === undefined ? await load() : rec;
  return S.toStatus(r, await getConfig(), await loadDevices());
}
async function broadcast(rec) {
  if (!popupPorts.size) return;
  const msg = { kind: 'status', status: await status(rec) };
  for (const p of popupPorts) { try { p.postMessage(msg); } catch { popupPorts.delete(p); } }
}

async function sendInit(rec) {
  if (offscreenPort) offscreenPort.postMessage(S.initMessage(rec, await getConfig()));
}

// Handlers: each returns {ok, status?, error?}. They never throw across the message boundary.
// deviceId (optional): listen on that remembered device's home room instead of showing a fresh QR.
export async function start(deviceId) {
  const dev = typeof deviceId === 'string' ? findDevice(await loadDevices(), deviceId) : null;
  if (typeof deviceId === 'string' && !dev) return { ok: false, error: 'unknown_device' };
  const { rec } = await mutate((cur) => (cur ? { rec: cur } : { rec: dev ? S.createHomeRecord(dev) : S.createRecord() }));
  if (rec.phase === 'dormant') return resume();
  await host.ensure();
  return { ok: true, status: await status(rec) };
}

export async function resume() {
  const { rec } = await mutate((cur) => ({ rec: S.resume(cur) ?? cur }));
  if (!rec) return { ok: false, error: 'no_session' };
  await host.ensure();
  await sendInit(rec); // a freshly created document asks for init itself via hello
  return { ok: true, status: await status(rec) };
}

export async function newQr() {
  const { rec } = await mutate((cur) => (cur ? { rec: S.regenerate() } : { rec: null }));
  if (!rec) return { ok: false, error: 'no_session' };
  stopAllAgents(); // the phone that asked is cut off
  await host.ensure();
  await sendInit(rec); // if the doc is still starting, its hello triggers the init instead
  return { ok: true, status: await status(rec) };
}

// Forget a remembered phone: wipes k from chrome.storage.local; an active session on that home room is ended.
export async function forgetDevice(id) {
  if (typeof id !== 'string') return { ok: false, error: 'bad_request' };
  await mutateDevices((list) => removeDevice(list, id));
  const cur = await load();
  if (cur?.deviceId === id) return end();
  await broadcast(cur);
  return { ok: true, status: await status(cur) };
}

// The phone asked (over the authenticated DataChannel) to be remembered: store the CURRENT session's k.
async function rememberCurrent(port, label) {
  const rec = await load();
  if (!rec || rec.phase !== 'connected') return;
  const dev = await makeDevice(rec.k, label, Date.now(), homeRoom);
  await mutateDevices((list) => upsertDevice(list, dev));
  try { port.postMessage({ kind: 'remembered', label: hostLabel() }); } catch { /* offscreen gone */ }
  await broadcast(await load());
}

export async function end() {
  stopAllAgents(); // no more page actions for an ended session
  try { offscreenPort?.postMessage({ kind: 'end' }); } catch { /* port already gone */ }
  await mutate(() => ({ rec: null }));
  await host.close();
  return { ok: true, status: await status(null) };
}

export async function setDevOverrides(o) {
  if (!isUnpacked(chrome.runtime.getManifest())) return { ok: false, error: 'not_allowed' };
  const clean = {};
  for (const f of ['env', 'signalUrl', 'phoneOrigin']) if (typeof o?.[f] === 'string') clean[f] = o[f];
  await chrome.storage.local.set({ devOverrides: clean });
  return { ok: true, status: await status() };
}

// SW (re)start: bring the offscreen document back if a session should be running.
export async function recover() {
  const rec = await load();
  if (rec && S.isActive(rec.phase)) await host.ensure(); // its hello gets an init
}

// ---- port handlers (registered synchronously in sw.js) ----
export function onPort(port) {
  // Each port is only for its own extension page, never a content script or another page.
  const from = (p) => port.sender?.id === chrome.runtime.id && port.sender.url === chrome.runtime.getURL(p);
  if (port.name === 'popup' && from('popup/popup.html')) {
    popupPorts.add(port);
    port.onDisconnect.addListener(() => popupPorts.delete(port));
    status().then((s) => port.postMessage({ kind: 'status', status: s })).catch(() => {});
  } else if (port.name === 'offscreen' && from(host.OFFSCREEN_URL)) {
    offscreenPort = port;
    port.onDisconnect.addListener(() => { if (offscreenPort === port) offscreenPort = null; });
    port.onMessage.addListener((m) => { handleOffscreen(port, m).catch(() => {}); });
  } else if (port.name === 'agent-panel' && from('sidepanel/sidepanel.html')) {
    connectPanel(port);
    port.onMessage.addListener((m) => { if (m?.kind === 'agent-confirm') answerConfirm(m); });
  } else port.disconnect();
}

async function handleOffscreen(port, m) {
  if (!m || typeof m !== 'object') return;
  switch (m.kind) {
    case 'hello': {
      const rec = await load();
      if (rec && S.isActive(rec.phase)) await sendInit(rec);
      else { port.postMessage({ kind: 'end' }); await host.close(); } // orphaned document
      return;
    }
    case 'phase': {
      if (m.phase !== 'connected') stopAllAgents(); // nobody left to answer or to read the result
      const { rec } = await mutate((cur) => ({ rec: S.applyPhase(cur, m.phase, m.detail, Date.now(), m.room ?? null) ?? cur }));
      if (rec?.phase === 'dormant') await host.close();
      if (rec?.phase === 'connected' && rec.deviceId) await mutateDevices((list) => touchDevice(list, rec.deviceId));
      return;
    }
    case 'remember':
      await rememberCurrent(port, m.label);
      return;
    case 'diag':
      await mutate((cur) => ({ rec: S.applyDiag(cur, { local: m.local ?? null, selected: m.selected ?? null }, Date.now(), m.room ?? null) ?? cur }));
      return;
    case 'cmd': {
      const res = await route({ action: m.action, args: m.args });
      try { port.postMessage({ kind: 'ack', id: m.id, ok: res.ok, error: res.error, info: res.info }); } catch { /* offscreen gone */ }
      return;
    }
    case 'voice': // handleVoice never throws
      await handleVoice(port, { id: m.id, text: m.text });
      return;
    case 'agent': // handleAgent never throws
      await handleAgent(port, { id: m.id, text: m.text }, { confirm: askPhone });
      return;
    case 'agent-stop':
      stopAgent(m.id);
      return;
    case 'agent-confirm':
      answerConfirm(m);
      return;
    default: // 'heartbeat': receiving it already reset the SW idle timer
  }
}

// Content script state -> phone (PLAN 2.3). Returns nothing; best effort.
export function pushState(state) {
  try { offscreenPort?.postMessage({ kind: 'state', state: clampState(state) }); } catch { /* ignore */ }
}
