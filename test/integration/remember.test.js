// T17 remembered devices: pure records, protocol messages, popup/phone views, SW flow and a reconnect on the home room.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  makeDevice, verifyDevice, parseDevices, serializeDevices, upsertDevice, removeDevice, touchDevice, pickDevice,
  publicDevices, cleanLabel, MAX_DEVICES,
} from '../../shared/devices.js';
import { newSession, homeRoom, ROOM_RE } from '../../shared/pairing.js';
import { encode, decode } from '../../shared/protocol.js';
import { createRecord, createHomeRecord, toStatus } from '../../extension/background/session-state.js';
import { viewFor, devicesView, lastUsedText, errorView } from '../../extension/popup/view.js';
import {
  bootPlan, saveRemembered, loadDevices, forgetRemembered, touchRemembered, isRemembered, pickRemembered, phoneLabel,
  loadPairing, STORE_KEY, DEVICES_KEY, DEVICE_PICK_KEY,
} from '../../phone/pairing-store.js';
import { budgetExhausted, HOME_RETRY_BUDGET_MS, RETRY_BUDGET_MS } from '../../phone/retry.js';

const mem = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m }; };
const dev = (label, now) => makeDevice(newSession().k, label, now, homeRoom);
const CFG = { phoneOrigin: 'https://p.example', env: 'prod', signalUrl: 'wss://s' };

test('device record: id is homeRoom(k), verify rejects mismatches', async () => {
  const { k } = newSession();
  const d = await makeDevice(k, '  My\u0000  phone ', 5, homeRoom);
  assert.equal(d.id, await homeRoom(k));
  assert.match(d.id, ROOM_RE);
  assert.equal(d.label, 'My phone');
  assert.deepEqual([d.createdAt, d.lastUsed], [5, 5]);
  assert.equal(await verifyDevice(d, homeRoom), true);
  assert.equal(await verifyDevice({ ...d, id: newSession().room }, homeRoom), false);
  assert.equal(await verifyDevice({ ...d, k: newSession().k }, homeRoom), false);
  assert.equal(await verifyDevice(null, homeRoom), false);
});

test('serialisation round trip; corrupt and malformed entries are dropped; most recent first; capped', async () => {
  const a = await dev('A', 1); const b = await dev('B', 9);
  const list = parseDevices(serializeDevices([a, b, { ...a }, { id: 'x', k: 'y' }, null, 7]));
  assert.deepEqual(list.map((d) => d.label), ['B', 'A']);
  assert.deepEqual(parseDevices('not json'), []);
  assert.deepEqual(parseDevices('{"a":1}'), []);
  const many = [];
  for (let i = 0; i < MAX_DEVICES + 3; i++) many.push(await dev(`D${i}`, i));
  const capped = parseDevices(many);
  assert.equal(capped.length, MAX_DEVICES);
  assert.equal(capped[0].label, `D${MAX_DEVICES + 2}`); // oldest dropped
});

test('upsert keeps createdAt, remove, touch, pick', async () => {
  const a = await dev('A', 1); const b = await dev('B', 2);
  let l = upsertDevice(upsertDevice([], a), b);
  assert.equal(pickDevice(l).label, 'B');
  l = upsertDevice(l, { ...a, label: 'A2', createdAt: 100, lastUsed: 50 });
  assert.equal(l.length, 2);
  const a2 = l.find((d) => d.id === a.id);
  assert.deepEqual([a2.label, a2.createdAt, a2.lastUsed], ['A2', 1, 50]);
  assert.equal(pickDevice(l).id, a.id); // most recently used
  assert.equal(pickDevice(l, b.id).id, b.id); // explicit preference
  assert.equal(pickDevice(l, 'nope').id, a.id);
  l = touchDevice(l, b.id, 99);
  assert.equal(l[0].id, b.id);
  assert.deepEqual(removeDevice(l, b.id).map((d) => d.id), [a.id]);
  assert.equal(pickDevice([]), null);
});

test('publicDevices never carries k; labels are cleaned', async () => {
  const d = await dev('Pixel', 3);
  const [p] = publicDevices([d]);
  assert.deepEqual(Object.keys(p).sort(), ['createdAt', 'id', 'label', 'lastUsed']);
  assert.equal(JSON.stringify(p).includes(d.k), false);
  assert.equal(cleanLabel('x'.repeat(100)).length, 40);
  assert.equal(cleanLabel(42, 'fb'), 'fb');
  assert.equal(cleanLabel('‮evil', 'fb'), 'evil');
});

test('protocol: remember / remembered validate and normalise', () => {
  assert.deepEqual(decode(encode('remember', { label: 'iPhone' })).msg.payload, { label: 'iPhone' });
  assert.deepEqual(decode(encode('remember', {})).msg.payload, {});
  assert.deepEqual(decode(encode('remembered', { label: 'Mac laptop', junk: 1 })).msg.payload, { label: 'Mac laptop' });
  assert.equal(decode(JSON.stringify({ v: 1, type: 'remember', payload: { label: 5 } })).error, 'bad_payload');
  assert.equal(decode(JSON.stringify({ v: 1, type: 'remember', payload: { label: 'x'.repeat(101) } })).error, 'bad_payload');
  assert.equal(decode(JSON.stringify({ v: 1, type: 'remember', payload: [] })).error, 'bad_payload');
});

test('home session record: room = homeRoom(k); status has no url/k but lists devices without k', async () => {
  const d = await dev('Pixel', 3);
  const rec = createHomeRecord(d, 10);
  assert.equal(rec.room, d.id);
  assert.equal(rec.k, d.k);
  const st = toStatus(rec, CFG, [d]);
  assert.equal(st.url, null);
  assert.equal(st.home, true);
  assert.equal(st.deviceLabel, 'Pixel');
  assert.equal(JSON.stringify(st).includes(d.k), false);
  const idle = toStatus(null, CFG, [d]);
  assert.equal(idle.phase, 'idle');
  assert.equal(idle.devices.length, 1);
  assert.equal(JSON.stringify(idle).includes(d.k), false);
  const qr = toStatus(createRecord(), CFG, [d]);
  assert.match(qr.url, /#r=.*&k=/);
  assert.equal(qr.home, false);
});

test('popup views: home waiting has no QR; idle lists remembered phones, most recent first, forget always, start only idle', async () => {
  const a = await dev('Old', 1000); const b = await dev('New', 5000);
  const home = viewFor(toStatus(createHomeRecord(a), CFG, [a]));
  assert.equal(home.showQr, false);
  assert.match(home.text, /Old/);
  assert.ok(home.buttons.includes('newQr') && home.buttons.includes('end'));
  const idleStatus = toStatus(null, CFG, [a, b]);
  const v = viewFor(idleStatus);
  assert.deepEqual(v.buttons, ['start']);
  assert.equal(v.startLabel, 'Start with a new QR');
  assert.equal(viewFor({ phase: 'idle' }).startLabel, 'Start');
  const rows = devicesView(idleStatus, 5000 + 120000);
  assert.deepEqual(rows.map((r) => r.name), ['New', 'Old']);
  assert.equal(rows[0].primary, true);
  assert.equal(rows[0].detail, 'used 2 min ago');
  assert.ok(rows.every((r) => r.canStart));
  const busy = devicesView({ phase: 'waiting', devices: idleStatus.devices });
  assert.ok(busy.length === 2 && busy.every((r) => !r.canStart));
  assert.deepEqual(devicesView({ phase: 'idle' }), []);
  assert.equal(lastUsedText(0, 3 * 3600000), 'used 3 h ago');
  assert.match(errorView('unknown_device').text, /gone/);
});

test('phone boot plan: fragment > tab pairing > remembered (only one / picked / chooser)', async () => {
  const session = mem(); const local = mem();
  assert.deepEqual(bootPlan('', session, local), { kind: 'none' });
  const a = await dev('A', 1); const b = await dev('B', 2);
  assert.ok(saveRemembered(local, a));
  let p = bootPlan('', session, local);
  assert.equal(p.kind, 'device'); assert.equal(p.device.id, a.id);
  saveRemembered(local, b);
  p = bootPlan('', session, local);
  assert.equal(p.kind, 'choose'); assert.equal(p.devices.length, 2);
  pickRemembered(session, a.id);
  p = bootPlan('', session, local);
  assert.equal(p.kind, 'device'); assert.equal(p.device.id, a.id);
  // a fresh QR wins and drops the pick; the remembered list is untouched
  const qr = newSession();
  p = bootPlan(`#r=${qr.room}&k=${qr.k}`, session, local);
  assert.equal(p.kind, 'pairing'); assert.equal(p.scrub, true); assert.equal(p.pairing.room, qr.room);
  assert.equal(session.getItem(DEVICE_PICK_KEY), null);
  assert.equal(loadDevices(local).length, 2);
  // QR pairing in this tab survives a refresh and still beats remembered devices
  p = bootPlan('', session, local);
  assert.equal(p.kind, 'pairing'); assert.equal(p.pairing.k, qr.k);
  assert.equal(bootPlan('#r=bad&k=bad', session, local).kind, 'invalid');
});

test('phone: nothing reaches localStorage unless opted in; session pairing stays in sessionStorage', () => {
  const session = mem(); const local = mem();
  const qr = newSession();
  loadPairing(`#r=${qr.room}&k=${qr.k}`, session);
  assert.ok(session.m.has(STORE_KEY));
  assert.equal(local.m.size, 0);
  assert.equal(isRemembered(local, qr.k), false);
});

test('phone forget wipes k from localStorage and the pick; touch updates lastUsed; storage failure is reported', async () => {
  const session = mem(); const local = mem();
  const a = await dev('A', 1); const b = await dev('B', 2);
  saveRemembered(local, a); saveRemembered(local, b);
  pickRemembered(session, a.id);
  touchRemembered(local, a.id, 77);
  assert.equal(loadDevices(local)[0].id, a.id);
  assert.equal(isRemembered(local, a.k), true);
  forgetRemembered(local, session, a.id);
  assert.equal(local.m.get(DEVICES_KEY).includes(a.k), false);
  assert.equal(session.getItem(DEVICE_PICK_KEY), null);
  forgetRemembered(local, session, b.id);
  assert.equal(local.m.has(DEVICES_KEY), false);
  const broken = { getItem: () => null, setItem: () => { throw new Error('quota'); }, removeItem: () => {} };
  assert.equal(saveRemembered(broken, a), null);
  assert.equal(phoneLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 17)'), 'iPhone');
  assert.equal(phoneLabel('Linux; Android 14; Pixel Mobile'), 'Android phone');
  assert.equal(phoneLabel(''), 'Phone');
});

test('remembered laptops use a shorter host-absent budget than QR sessions', () => {
  assert.ok(HOME_RETRY_BUDGET_MS < RETRY_BUDGET_MS);
  assert.equal(budgetExhausted(0, HOME_RETRY_BUDGET_MS - 1, HOME_RETRY_BUDGET_MS), false);
  assert.equal(budgetExhausted(0, HOME_RETRY_BUDGET_MS, HOME_RETRY_BUDGET_MS), true);
  assert.equal(budgetExhausted(0, HOME_RETRY_BUDGET_MS), false); // default budget unchanged
});

// ---- service worker with a fake chrome ----
function fakeChrome() {
  const sess = {}; const local = {};
  const c = {
    docs: 0,
    storage: {
      session: { get: async (k) => ({ [k]: sess[k] }), set: async (o) => Object.assign(sess, o), remove: async (k) => { delete sess[k]; } },
      local: { get: async (k) => ({ [k]: local[k] }), set: async (o) => Object.assign(local, o) },
    },
    runtime: { id: 'abc', getManifest: () => ({ name: 'x' }), getURL: (p) => p, getContexts: async () => (c.docs ? [{}] : []) },
    offscreen: { createDocument: async () => { c.docs = 1; }, closeDocument: async () => { c.docs = 0; } },
    _sess: sess, _local: local,
  };
  return c;
}
const fakePort = (name) => {
  const p = { name, sender: { id: 'abc', url: 'offscreen/offscreen.html' }, sent: [], msgL: [], onMessage: { addListener: (f) => p.msgL.push(f) }, onDisconnect: { addListener() {} }, postMessage: (m) => p.sent.push(m) };
  p.emit = async (m) => { p.msgL.forEach((f) => f(m)); for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
  return p;
};
globalThis.chrome = fakeChrome();
const session = await import('../../extension/background/session.js');

test('SW: remember only after connected; stores k in storage.local; status stays k-free; confirms on the port', async () => {
  const off = fakePort('offscreen'); session.onPort(off);
  await session.start();
  await off.emit({ kind: 'remember', label: 'Pixel' }); // not connected yet: ignored
  assert.equal(chrome._local.devices, undefined);
  const k = chrome._sess.session.k;
  await off.emit({ kind: 'phase', phase: 'connected', room: chrome._sess.session.room });
  await off.emit({ kind: 'remember', label: 'Pixel 8' });
  const stored = chrome._local.devices;
  assert.equal(stored.length, 1);
  assert.equal(stored[0].k, k);
  assert.equal(stored[0].id, await homeRoom(k));
  assert.equal(stored[0].label, 'Pixel 8');
  assert.equal(off.sent.at(-1).kind, 'remembered');
  const st = await session.status();
  assert.deepEqual(st.devices.map((d) => d.label), ['Pixel 8']);
  assert.equal(JSON.stringify(st.devices).includes(k), false); // (the live QR url of this session legitimately holds k)
  await off.emit({ kind: 'remember', label: 'Pixel 8 again' }); // idempotent
  assert.equal(chrome._local.devices.length, 1);
});

test('SW: after end (or a Chrome restart) Start with a device listens on its home room; New QR leaves devices alone', async () => {
  const id = chrome._local.devices[0].id;
  const k = chrome._local.devices[0].k;
  await session.end();
  delete chrome._sess.session; // Chrome restart clears storage.session
  assert.equal((await session.start('does-not-exist')).error, 'unknown_device');
  const r = await session.start(id);
  assert.equal(r.status.phase, 'waiting');
  assert.equal(r.status.room, id);
  assert.equal(r.status.url, null);
  assert.equal(chrome._sess.session.k, k);
  assert.equal(chrome._sess.session.room, id);
  const off = fakePort('offscreen'); session.onPort(off);
  await off.emit({ kind: 'hello' });
  const init = off.sent.find((m) => m.kind === 'init');
  assert.deepEqual([init.room, init.k], [id, k]);
  // phone connects: lastUsed is bumped
  chrome._local.devices[0].lastUsed = 1;
  await off.emit({ kind: 'phase', phase: 'connected', room: chrome._sess.session.room });
  assert.ok(chrome._local.devices[0].lastUsed > 1);
  // New QR: fresh random pairing, remembered list untouched
  const q = await session.newQr();
  assert.notEqual(q.status.room, id);
  assert.match(q.status.url, /k=/);
  assert.equal(chrome._local.devices.length, 1);
});

test('SW: forgetting wipes k from storage.local and ends an active session on that home room', async () => {
  const id = chrome._local.devices[0].id;
  await session.end();
  await session.start(id);
  assert.equal(chrome._sess.session.deviceId, id);
  const r = await session.forgetDevice(id);
  assert.equal(r.status.phase, 'idle');
  assert.deepEqual(r.status.devices, []);
  assert.deepEqual(chrome._local.devices, []);
  assert.equal(chrome._sess.session, undefined);
  assert.equal((await session.forgetDevice(42)).ok, false);
});

test('SW: a tampered store entry (id is not homeRoom(k)) is ignored', async () => {
  const good = await dev('G', 1);
  chrome._local.devices = [{ ...good, id: newSession().room }];
  assert.deepEqual(await session.loadDevices(), []);
});
