// Interop: the phone's code against the extension's committed code (dc-auth, SDP MAC, and the whole
// offscreen controller driving the phone session over fake signaling and a fake DataChannel).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDcAuth as extAuth } from '../../extension/offscreen/dc-auth.js';
import { createDcAuth as webAuth } from '../../phone/dc-auth.js';
import { wrapOffer, checkAnswer } from '../../extension/offscreen/sdp-mac.js';
import { checkOffer, wrapAnswer } from '../../phone/sdp-mac.js';
import { createController } from '../../extension/offscreen/controller.js';
import { createSession } from '../../phone/session.js';
import { resolveConfig } from '../../phone/config.js';
import { newSession, homeRoom } from '../../shared/pairing.js';
import { validateServerMsg } from '../../shared/signal.js';
import { encode } from '../../shared/protocol.js';
import { settle, waitFor } from '../helpers/settle-helper.js';

const tick = () => new Promise((r) => setImmediate(r));


// ---- dc-auth over a fake ordered channel ----
function authPair(hostImpl, phoneImpl, kHost, kPhone, room) {
  const res = { host: null, phone: null };
  const q = [];
  let host, phone;
  const mk = (impl, role, key, other) => impl({
    k: key, room, role,
    send: (s) => q.push(() => other().handle(s)),
    onOk: () => { res[role] = 'ok'; }, onFail: (r) => { res[role] = r; },
  });
  host = mk(hostImpl, 'host', kHost, () => phone);
  phone = mk(phoneImpl, 'phone', kPhone, () => host);
  const run = async () => { while (q.length) { q.shift()(); await host.idle(); await phone.idle(); } };
  return { host, phone, res, run };
}

test('dc-auth interop: extension host <-> web phone authenticate', async () => {
  const { room, k } = newSession();
  const p = authPair(extAuth, webAuth, k, k, room);
  p.host.start(); p.phone.start();
  await p.run();
  assert.deepEqual(p.res, { host: 'ok', phone: 'ok' });
});

test('dc-auth interop: web as host and extension as phone also works (symmetric wire format)', async () => {
  const { room, k } = newSession();
  const p = authPair(webAuth, extAuth, k, k, room);
  p.host.start(); p.phone.start();
  await p.run();
  assert.deepEqual(p.res, { host: 'ok', phone: 'ok' });
});

test('dc-auth interop: different k fails on both sides', async () => {
  const { room, k } = newSession();
  const bad = authPair(extAuth, webAuth, k, newSession().k, room);
  bad.host.start(); bad.phone.start();
  await bad.run();
  assert.equal(bad.res.host, 'bad_proof');
  assert.equal(bad.res.phone, 'bad_proof');
});

// ---- SDP MAC ----
test('sdp interop: host offer -> phone checks; phone answer -> host checks', async () => {
  const { room, k } = newSession();
  const offerSdp = 'v=0\r\na=fingerprint:sha-256 AA:BB\r\na=candidate:1 1 udp 1 10.0.0.2 5000 typ host\r\n';
  const offerMsg = validateServerMsg(await wrapOffer(k, room, offerSdp));
  assert.ok(offerMsg.ok);
  assert.deepEqual(await checkOffer(k, room, offerMsg.msg), { ok: true, sdp: offerSdp });

  const answerSdp = 'v=0\r\na=fingerprint:sha-256 CC:DD\r\n';
  const answerMsg = validateServerMsg(await wrapAnswer(k, room, answerSdp));
  assert.ok(answerMsg.ok);
  assert.deepEqual(await checkAnswer(k, room, answerMsg.msg), { ok: true, sdp: answerSdp });
});

test('sdp interop: tampered SDP, other room, other key and replayed role are rejected both ways', async () => {
  const { room, k } = newSession();
  const other = newSession();
  const o = JSON.parse(await wrapOffer(k, room, 'v=0\r\nA\r\n'));
  assert.equal((await checkOffer(k, room, { ...o, sdp: 'v=0\r\nB\r\n' })).error, 'bad_mac');
  assert.equal((await checkOffer(k, other.room, o)).error, 'bad_mac');
  assert.equal((await checkOffer(other.k, room, o)).error, 'bad_mac');
  const a = JSON.parse(await wrapAnswer(k, room, 'v=0\r\nA\r\n'));
  assert.equal((await checkAnswer(k, room, { ...a, sdp: 'v=0\r\nB\r\n' })).error, 'bad_mac');
  // the host's offer MAC must not be accepted as an answer (role/type are bound into the MAC)
  assert.equal((await checkAnswer(k, room, { t: 'answer', sdp: o.sdp, mac: o.mac })).error, 'bad_mac');
  assert.equal((await checkOffer(k, room, { t: 'offer', sdp: a.sdp, mac: a.mac })).error, 'bad_mac');
});

// ---- whole flow: real offscreen controller <-> real phone session ----
// pair: optional {room,k} (e.g. a remembered device's home room) instead of a fresh random pairing.
function world(phoneK, pair) {
  const { room, k } = pair ?? newSession();
  const clock = { now: 0, jobs: [], id: 0 };
  const setTimer = (fn, ms) => { const id = ++clock.id; clock.jobs.push({ id, at: clock.now + ms, fn }); return id; };
  const clearTimer = (id) => { clock.jobs = clock.jobs.filter((j) => j.id !== id); };
  const advance = async (ms) => {
    const end = clock.now + ms;
    for (;;) {
      const j = clock.jobs.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!j) break;
      clock.jobs = clock.jobs.filter((x) => x !== j); clock.now = j.at; j.fn(); await settle();
    }
    clock.now = end;
  };
  const w = { room, k, screens: [], states: [], portOut: [], hostSig: null, hostObj: null, phonePeer: null, phoneSigs: [], hostSigClosed: false };
  const toPhone = (m) => { const v = validateServerMsg(typeof m === 'string' ? m : JSON.stringify(m)); if (v.ok) setImmediate(() => w.phoneSigs.at(-1)?.o.onMessage(v.msg)); };

  const ctl = createController({
    send: (m) => w.portOut.push(m), setTimer, clearTimer,
    createSignaling: (o) => {
      w.hostSig = { o, send: (m) => { toPhone(m); return true; }, close() { w.hostSigClosed = true; } };
      return w.hostSig;
    },
    createHost: (o) => {
      w.hostObj = {
        isOpen: false, closed: false,
        async offer() { return 'v=0\r\na=fingerprint:sha-256 HOST\r\n'; },
        async acceptAnswer() { // the link comes up once the answer is applied
          w.hostObj.isOpen = true;
          setImmediate(() => { o.onState({ kind: 'dc-open' }); w.phonePeer?.o.onState({ kind: 'dc-open' }); });
        },
        send(s) { setImmediate(() => w.phonePeer?.o.onMessage(s)); return true; },
        async diag() { return { local: null, selected: null }; },
        close() { this.isOpen = false; },
      };
      w.hostObj.o = o;
      return w.hostObj;
    },
    createDcAuth: extAuth,
  });
  w.ctl = ctl;

  const session = createSession({
    room, k: phoneK ?? k, config: resolveConfig('localhost'),
    setTimer, clearTimer, now: () => clock.now,
    onScreen: (s) => w.screens.push(s), onState: (s) => w.states.push(s),
    createDcAuth: webAuth,
    createSignaling: (o) => {
      const s = {
        o, closed: false,
        send(m) { setImmediate(() => w.hostSig?.o.onMessage(JSON.parse(m))); return true; },
        close() { this.closed = true; },
      };
      w.phoneSigs.push(s);
      setImmediate(() => { o.onStatus('open'); w.hostSig?.o.onMessage({ t: 'peer-joined' }); });
      return s;
    },
    createPeer: (o) => {
      w.phonePeer = {
        o, closed: false,
        async answer() { return 'v=0\r\na=fingerprint:sha-256 PHONE\r\n'; },
        send(s) { setImmediate(() => w.hostObj?.o.onMessage(s)); return true; },
        async diag() { return { iceState: 'new', local: null, selected: null }; },
        close() { this.closed = true; },
      };
      return w.phonePeer;
    },
  });
  w.session = session;
  w.advance = advance;
  w.last = () => w.screens.at(-1);
  return w;
}

test('full flow: controller and phone session connect, exchange cmd/ack/state, close signaling', async () => {
  const w = world();
  w.ctl.onSwMessage({ kind: 'init', room: w.room, k: w.k, config: { signalUrl: 'ws://x', iceServers: [], timings: { waitWindowMs: 600000, heartbeatMs: 20000, connectTimeoutMs: 20000, iceDisconnectGraceMs: 5000, gatherCapMs: 3000 } } });
  await settle();
  await w.session.start();
  await settle();
  await waitFor(() => w.ctl.phase === 'connected' && w.last()?.name === 'connected', 'phone + host connected');
  assert.equal(w.ctl.phase, 'connected');
  assert.equal(w.last().name, 'connected');
  assert.deepEqual(w.screens.map((s) => s.step ?? s.name).filter((x, i, a) => a.indexOf(x) === i),
    ['contacting', 'direct', 'authenticating', 'connected']);

  // command round trip
  const p = w.session.sendCmd('media.toggle', {});
  await settle();
  const cmd = w.portOut.find((m) => m.kind === 'cmd');
  assert.equal(cmd.action, 'media.toggle');
  w.ctl.onSwMessage({ kind: 'ack', id: cmd.id, ok: true, info: 'x' });
  assert.deepEqual(await p, { ok: true, info: 'x' });

  // error ack
  const p2 = w.session.sendCmd('media.play', {});
  await settle();
  const cmd2 = w.portOut.filter((m) => m.kind === 'cmd').at(-1);
  w.ctl.onSwMessage({ kind: 'ack', id: cmd2.id, ok: false, error: 'no_media' });
  assert.deepEqual(await p2, { ok: false, error: 'no_media' });

  // state push
  w.ctl.onSwMessage({ kind: 'state', state: { tabTitle: 'T', hasMedia: true, playing: true } });
  await settle();
  assert.equal(w.states.at(-1).tabTitle, 'T');

  // signaling closed on both sides (phone after a short delay)
  assert.ok(w.hostSigClosed);
  await w.advance(2000);
  assert.ok(w.phoneSigs.at(-1).closed);

  // unacked command times out after 3 s
  const p3 = w.session.sendCmd('media.pause', {});
  await settle();
  await w.advance(3000);
  assert.deepEqual(await p3, { ok: false, error: 'timeout' });
});

test('full flow: phone with the wrong k never connects and shows "scan a new QR"', async () => {
  const w = world(newSession().k);
  w.ctl.onSwMessage({ kind: 'init', room: w.room, k: w.k, config: { signalUrl: 'ws://x', iceServers: [], timings: { waitWindowMs: 600000, heartbeatMs: 20000, connectTimeoutMs: 20000, iceDisconnectGraceMs: 5000, gatherCapMs: 3000 } } });
  await settle();
  await w.session.start();
  await settle();
  await waitFor(() => w.last()?.name === 'bad_pairing', 'bad_pairing screen');
  assert.equal(w.last().name, 'bad_pairing');
  assert.notEqual(w.ctl.phase, 'connected');
});

// ---- T17: remembered device, reconnect on homeRoom(k) without a QR ----
const TIMINGS = { waitWindowMs: 600000, heartbeatMs: 20000, connectTimeoutMs: 20000, iceDisconnectGraceMs: 5000, gatherCapMs: 3000 };

test('remembered device: remember handshake, then a later session on homeRoom(k) authenticates with no QR', async () => {
  // 1. first pairing by QR (random room), phone asks to be remembered over the authenticated channel
  const first = world();
  first.ctl.onSwMessage({ kind: 'init', room: first.room, k: first.k, config: { signalUrl: 'ws://x', iceServers: [], timings: TIMINGS } });
  await settle();
  await first.session.start();
  await settle();
  await waitFor(() => first.ctl.phase === 'connected', 'first pairing connected');
  assert.equal(first.ctl.phase, 'connected');
  const asked = first.session.remember('iPhone');
  await settle();
  const req = first.portOut.find((m) => m.kind === 'remember');
  assert.equal(req.label, 'iPhone'); // SW would now store k and answer
  first.ctl.onSwMessage({ kind: 'remembered', label: 'Mac laptop' });
  assert.deepEqual(await asked, { ok: true, label: 'Mac laptop' });

  // 2. later (Chrome restarted): both sides only hold k; the rendezvous room is derived from it
  const home = await homeRoom(first.k);
  assert.notEqual(home, first.room);
  const again = world(undefined, { room: home, k: first.k });
  again.ctl.onSwMessage({ kind: 'init', room: home, k: first.k, config: { signalUrl: 'ws://x', iceServers: [], timings: TIMINGS } });
  await settle();
  await again.session.start();
  await settle();
  await waitFor(() => again.ctl.phase === 'connected' && again.last()?.name === 'connected', 'home-room session connected');
  assert.equal(again.ctl.phase, 'connected');
  assert.equal(again.last().name, 'connected');
  const p = again.session.sendCmd('media.play', {});
  await settle();
  const cmd = again.portOut.find((m) => m.kind === 'cmd');
  again.ctl.onSwMessage({ kind: 'ack', id: cmd.id, ok: true });
  assert.deepEqual(await p, { ok: true });
});

test('remembered device: a phone holding a different k on the same home room is rejected', async () => {
  const k = newSession().k;
  const home = await homeRoom(k);
  const w = world(newSession().k, { room: home, k });
  w.ctl.onSwMessage({ kind: 'init', room: home, k, config: { signalUrl: 'ws://x', iceServers: [], timings: TIMINGS } });
  await settle();
  await w.session.start();
  await settle();
  await waitFor(() => w.last()?.name === 'bad_pairing', 'bad_pairing screen');
  assert.equal(w.last().name, 'bad_pairing');
  assert.notEqual(w.ctl.phase, 'connected');
});

test('remember request is ignored before auth and only forwarded once authenticated', async () => {
  const w = world();
  w.ctl.onSwMessage({ kind: 'init', room: w.room, k: w.k, config: { signalUrl: 'ws://x', iceServers: [], timings: TIMINGS } });
  await settle();
  w.ctl.onSwMessage({ kind: 'remembered', label: 'x' }); // no channel: must not throw
  await w.session.start();
  await settle();
  assert.equal(w.portOut.filter((m) => m.kind === 'remember').length, 0);
});
