// Offscreen controller driven with fakes: signaling, host (RTCPeerConnection), DC auth and a manual clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createController } from '../../extension/offscreen/controller.js';
import { createDcAuth } from '../../extension/offscreen/dc-auth.js';
import { newSession, signSdp, joinToken } from '../../extension/shared/pairing.js';
import { encode, decode } from '../../extension/shared/protocol.js';
import * as S from '../../extension/background/session-state.js';
import { settle, waitFor } from '../helpers/settle-helper.js';
import { MAX_AGENT_STEPS } from '../../extension/shared/protocol.js';

const config = {
  signalUrl: 'ws://x', iceServers: [],
  timings: { waitWindowMs: 600000, heartbeatMs: 20000, connectTimeoutMs: 20000, iceDisconnectGraceMs: 5000, gatherCapMs: 3000 },
};
const tick = () => new Promise((r) => setImmediate(r));


function harness() {
  const { room, k } = newSession();
  const sent = []; // port messages to the SW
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
  const h = { room, k, sent, advance, signalings: [], hosts: [], auths: [], dcSent: [] };
  h.ctl = createController({
    send: (m) => sent.push(m), setTimer, clearTimer,
    createSignaling: (o) => {
      const s = { o, out: [], closed: false, send(m) { this.out.push(JSON.parse(m)); return true; }, close() { this.closed = true; } };
      h.signalings.push(s); return s;
    },
    createHost: (o) => {
      const host = {
        o, closed: false, isOpen: true, sent: [],
        async offer() { return 'v=0\r\nSDP-OFFER\r\n'; },
        async acceptAnswer() {}, send(s) { this.sent.push(s); return true; },
        async diag() { return { local: { host: 1 }, selected: null }; }, close() { this.closed = true; this.isOpen = false; },
      };
      h.hosts.push(host); return host;
    },
    createDcAuth: (o) => { const a = createDcAuth(o); h.auths.push(a); return a; },
  });
  h.phases = () => sent.filter((m) => m.kind === 'phase').map((m) => m.phase);
  h.init = async () => { h.ctl.onSwMessage({ kind: 'init', room, k, config }); await settle(); };
  h.sig = () => h.signalings.at(-1);
  h.host = () => h.hosts.at(-1);
  h.fromSig = async (m) => { h.sig().o.onMessage(m); await settle(); };
  h.answer = async (sdp = 'v=0\r\nSDP-ANSWER\r\n', key = k) =>
    h.fromSig({ t: 'answer', sdp, mac: await signSdp(key, room, 'phone', 'answer', sdp) });
  // Plays the phone's side of DC auth against the host's auth instance.
  h.phoneAuth = async () => {
    const out = [];
    const phone = createDcAuth({ k, room, role: 'phone', send: (s) => out.push(s), onOk() {}, onFail() {} });
    const hostAuth = h.auths.at(-1);
    const flush = async () => {
      for (let guard = 0; guard < 20; guard++) {
        const hostOut = h.host().sent.splice(0);
        const phoneOut = out.splice(0);
        if (!hostOut.length && !phoneOut.length) return;
        for (const m of hostOut) phone.handle(m);
        for (const m of phoneOut) h.host().o.onMessage(m);
        await phone.idle(); await hostAuth.idle(); await settle();
      }
    };
    phone.start();
    await flush();
  };
  return h;
}

async function toConnected(h) {
  await h.init();
  await h.fromSig({ t: 'peer-joined' });
  await h.answer();
  h.host().o.onState({ kind: 'dc-open' });
  await settle();
  await h.phoneAuth();
}

test('init -> waiting; opens signaling with the join token', async () => {
  const h = harness();
  await h.init();
  assert.deepEqual(h.phases(), ['waiting']);
  assert.equal(h.sig().o.token, await joinToken(h.k, h.room));
  assert.equal(h.sig().o.room, h.room);
});

test('happy path: peer-joined, MAC-signed offer, answer, DC auth, connected, signaling closed', async () => {
  const h = harness();
  await toConnected(h);
  const offer = h.sig().out[0];
  assert.equal(offer.t, 'offer');
  assert.equal(offer.mac, await signSdp(h.k, h.room, 'host', 'offer', offer.sdp));
  assert.deepEqual(h.phases(), ['waiting', 'negotiating', 'connecting', 'authenticating', 'connected']);
  assert.ok(h.signalings[0].closed, 'signaling WS closed after auth');
  assert.equal(h.signalings.length, 1);
  assert.ok(h.sent.some((m) => m.kind === 'diag'));
});

test('tampered answer (wrong key / altered sdp) is rejected and never reaches the peer connection', async () => {
  const h = harness();
  await h.init();
  await h.fromSig({ t: 'peer-joined' });
  let accepted = false;
  h.host().acceptAnswer = async () => { accepted = true; };
  const sdp = 'v=0\r\nSDP-ANSWER\r\n';
  const mac = await signSdp(h.k, h.room, 'phone', 'answer', sdp);
  await h.fromSig({ t: 'answer', sdp: sdp + 'a=evil\r\n', mac });
  assert.equal(accepted, false);
  assert.equal(h.phases().at(-1), 'waiting');
  assert.equal(h.sent.filter((m) => m.kind === 'phase').at(-1).detail, 'bad_mac');
  assert.ok(h.host().closed);
  await h.fromSig({ t: 'peer-joined' }); // a legitimate phone can still pair afterwards
  await h.answer();
  assert.equal(h.phases().at(-1), 'connecting');
});

test('commands are ignored until auth completes, then forwarded to the SW; acks go back', async () => {
  const h = harness();
  await h.init();
  await h.fromSig({ t: 'peer-joined' });
  await h.answer();
  h.host().o.onState({ kind: 'dc-open' });
  h.host().o.onMessage(encode('cmd', { action: 'media.toggle', args: {} }, 'c0'));
  assert.equal(h.sent.some((m) => m.kind === 'cmd'), false);
  await h.phoneAuth();
  assert.equal(h.phases().at(-1), 'connected');
  h.host().o.onMessage(encode('cmd', { action: 'media.seekBy', args: { seconds: 10 } }, 'c1'));
  h.host().o.onMessage(encode('cmd', { action: 'rm -rf', args: {} }, 'c2'));
  const cmds = h.sent.filter((m) => m.kind === 'cmd');
  assert.deepEqual(cmds, [{ kind: 'cmd', id: 'c1', action: 'media.seekBy', args: { seconds: 10 } }]);
  h.ctl.onSwMessage({ kind: 'ack', id: 'c1', ok: true });
  const ack = decode(h.host().sent.at(-1));
  assert.deepEqual([ack.msg.type, ack.msg.id, ack.msg.payload], ['ack', 'c1', { ok: true }]);
  h.ctl.onSwMessage({ kind: 'state', state: { playing: true } });
  assert.equal(decode(h.host().sent.at(-1)).msg.type, 'state');
});

test('rate limit: more than 120 commands per second get rate_limited acks', async () => {
  const h = harness();
  await toConnected(h);
  for (let i = 0; i < 130; i++) h.host().o.onMessage(encode('cmd', { action: 'media.toggle', args: {} }, `r${i}`));
  assert.equal(h.sent.filter((m) => m.kind === 'cmd').length, 120);
  assert.equal(decode(h.host().sent.at(-1)).msg.payload.error, 'rate_limited');
});

test('DC close while connected -> waiting with signaling reopened on the same room', async () => {
  const h = harness();
  await toConnected(h);
  h.host().o.onState({ kind: 'dc-close' });
  await settle();
  assert.equal(h.phases().at(-1), 'waiting');
  assert.equal(h.signalings.length, 2);
  assert.equal(h.sig().o.room, h.room);
  await h.fromSig({ t: 'peer-joined' }); // phone refresh: new offer, no rescan
  assert.equal(h.phases().at(-1), 'negotiating');
  assert.equal(h.sig().out[0].t, 'offer');
});

test('ICE disconnected recovers within 5 s but fails after it', async () => {
  const h = harness();
  await toConnected(h);
  const host = h.host();
  host.o.onState({ kind: 'ice', state: 'disconnected' });
  await h.advance(3000);
  host.o.onState({ kind: 'ice', state: 'connected' });
  await h.advance(10000);
  assert.equal(h.phases().at(-1), 'connected');
  host.o.onState({ kind: 'ice', state: 'disconnected' });
  await h.advance(5001);
  assert.equal(h.phases().at(-1), 'waiting');
});

test('no answer within 20 s -> p2p_failed and the phone is told over signaling', async () => {
  const h = harness();
  await h.init();
  await h.fromSig({ t: 'peer-joined' });
  await h.advance(20001);
  assert.equal(h.phases().at(-1), 'p2p_failed');
  assert.deepEqual(h.sig().out.at(-1), { t: 'p2p-failed', reason: 'timeout' });
  assert.ok(h.host().closed);
});

test('10 minutes without a phone -> dormant, everything torn down', async () => {
  const h = harness();
  await h.init();
  await h.advance(599000);
  assert.equal(h.phases().at(-1), 'waiting');
  await h.advance(2000);
  assert.equal(h.phases().at(-1), 'dormant');
  assert.ok(h.sig().closed);
});

test('dormant report carries the room and the SW state machine accepts it (regression)', async () => {
  const h = harness();
  await h.init();
  await h.advance(601000);
  const rep = h.sent.filter((m) => m.kind === 'phase').at(-1);
  assert.equal(rep.phase, 'dormant');
  assert.equal(rep.room, h.room);
  const rec = { ...S.createRecord(), room: h.room, phase: 'waiting' };
  // exactly what session.js does with the report
  const next = S.applyPhase(rec, rep.phase, rep.detail, Date.now(), rep.room ?? null);
  assert.ok(next);
  assert.equal(next.phase, 'dormant');
});

test('auth failure (wrong key on the phone) drops the channel and returns to waiting', async () => {
  const h = harness();
  await h.init();
  await h.fromSig({ t: 'peer-joined' });
  await h.answer();
  h.host().o.onState({ kind: 'dc-open' });
  await settle();
  const evil = newSession().k;
  const out = [];
  const phone = createDcAuth({ k: evil, room: h.room, role: 'phone', send: (s) => out.push(s), onOk() {}, onFail() {} });
  phone.start();
  for (let i = 0; i < 6; i++) {
    for (const m of h.host().sent.splice(0)) phone.handle(m);
    for (const m of out.splice(0)) h.host()?.o.onMessage(m);
    await settle();
  }
  assert.equal(h.phases().includes('connected'), false);
  assert.equal(h.phases().at(-1), 'waiting');
});

test('init with the same session again (SW restart) keeps the connection; a new session replaces it', async () => {
  const h = harness();
  await toConnected(h);
  const before = h.hosts.length;
  h.ctl.onSwMessage({ kind: 'init', room: h.room, k: h.k, config });
  await settle();
  assert.equal(h.hosts.length, before);
  assert.equal(h.sent.at(-1).phase, 'connected');
  const n = newSession();
  h.ctl.onSwMessage({ kind: 'init', room: n.room, k: n.k, config });
  await settle();
  assert.ok(h.hosts[0].closed);
  assert.equal(h.sig().o.room, n.room);
  assert.equal(h.phases().at(-1), 'waiting');
});

test('heartbeat is sent every 20 s while active and stops after end', async () => {
  const h = harness();
  await h.init();
  await h.advance(60500);
  assert.equal(h.sent.filter((m) => m.kind === 'heartbeat').length, 3);
  h.ctl.onSwMessage({ kind: 'end' });
  await h.advance(60000);
  assert.equal(h.sent.filter((m) => m.kind === 'heartbeat').length, 3);
  assert.equal(h.ctl.phase, 'idle');
});

test('every phase and diag report carries the session room', async () => {
  const h = harness();
  await toConnected(h);
  const reports = h.sent.filter((m) => m.kind === 'phase' || m.kind === 'diag');
  assert.ok(reports.length >= 6);
  for (const m of reports) assert.equal(m.room, h.room, m.kind);
});

test('voice: ignored before auth, forwarded once authed, 11th per minute refused with rate_limited', async () => {
  const h = harness();
  await h.init();
  await h.fromSig({ t: 'peer-joined' });
  await h.answer();
  h.host().o.onState({ kind: 'dc-open' });
  h.host().o.onMessage(encode('voice', { text: 'pause' }, 'v0'));
  assert.equal(h.sent.some((m) => m.kind === 'voice'), false);
  await h.phoneAuth();
  h.host().o.onMessage(encode('voice', { text: '  pause ' }, 'v1'));
  assert.deepEqual(h.sent.filter((m) => m.kind === 'voice'), [{ kind: 'voice', id: 'v1', text: 'pause' }]);
  for (let i = 2; i <= 10; i++) h.host().o.onMessage(encode('voice', { text: 'x' }, `v${i}`));
  assert.equal(h.sent.filter((m) => m.kind === 'voice').length, 10);
  h.host().o.onMessage(encode('voice', { text: 'x' }, 'v11'));
  assert.equal(h.sent.filter((m) => m.kind === 'voice').length, 10);
  const r = decode(h.host().sent.at(-1));
  assert.deepEqual([r.msg.type, r.msg.id, r.msg.payload], ['voice-result', 'v11', { ok: false, error: 'rate_limited' }]);
  const before = h.sent.length;
  h.host().o.onMessage(JSON.stringify({ v: 1, type: 'voice', id: 'bad', payload: { text: '' } }));
  assert.equal(h.sent.length, before); // invalid voice: dropped
});

test('voice-delta / voice-result relay to the phone only when authed; oversize result does not throw', async () => {
  const h = harness();
  await h.init();
  await h.fromSig({ t: 'peer-joined' });
  await h.answer();
  h.host().o.onState({ kind: 'dc-open' });
  const n = h.host().sent.length;
  h.ctl.onSwMessage({ kind: 'voice-delta', id: 'v1', text: 'a', attempt: 1 });
  h.ctl.onSwMessage({ kind: 'voice-result', id: 'v1', ok: true });
  assert.equal(h.host().sent.length, n);
  await h.phoneAuth();
  h.ctl.onSwMessage({ kind: 'voice-delta', id: 'v1', text: 'hel', attempt: 1 });
  let m = decode(h.host().sent.at(-1)).msg;
  assert.deepEqual([m.type, m.id, m.payload], ['voice-delta', 'v1', { text: 'hel', attempt: 1 }]);
  h.ctl.onSwMessage({ kind: 'voice-result', id: 'v1', ok: true, reply: 'done', ran: [{ action: 'media.pause', ok: true }] });
  m = decode(h.host().sent.at(-1)).msg;
  assert.deepEqual(m.payload, { ok: true, reply: 'done', ran: [{ action: 'media.pause', ok: true }] });
  assert.doesNotThrow(() => h.ctl.onSwMessage({ kind: 'voice-result', id: 'v2', ok: false, error: 'timeout', reply: 'é'.repeat(5000) }));
  m = decode(h.host().sent.at(-1)).msg;
  assert.deepEqual([m.id, m.payload], ['v2', { ok: false, error: 'provider_error' }]);
  h.ctl.onSwMessage({ kind: 'voice-result', id: 'v4', ok: true, error: null, reply: null });
  m = decode(h.host().sent.at(-1)).msg;
  assert.deepEqual([m.id, m.payload], ['v4', { ok: true }]);
  h.ctl.onSwMessage({ kind: 'voice-result', id: 'v5', ok: false, error: 'nope' });
  assert.deepEqual(decode(h.host().sent.at(-1)).msg.payload, { ok: false, error: 'provider_error' });
  assert.doesNotThrow(() => h.ctl.onSwMessage({ kind: 'voice-delta', id: 'v3', text: 'é'.repeat(5000), attempt: 1 }));
});

test('voice quota survives reconnects; phone-sent deltas/results are not forwarded; general limiter exhausted does not use voice quota', async () => {
  const h = harness();
  await toConnected(h);
  const voices = () => h.sent.filter((m) => m.kind === 'voice').length;
  h.host().o.onMessage(encode('voice-delta', { text: 'x', attempt: 1 }, 'd1'));
  h.host().o.onMessage(encode('voice-result', { ok: true }, 'd2'));
  assert.equal(h.sent.some((m) => m.kind === 'voice-delta' || m.kind === 'voice-result'), false);
  for (let i = 0; i < 5; i++) h.host().o.onMessage(encode('voice', { text: 'x' }, `a${i}`));
  h.host().o.onState({ kind: 'dc-close' }); // reconnect: new auth, same session
  await settle();
  await h.fromSig({ t: 'peer-joined' });
  await h.answer();
  h.host().o.onState({ kind: 'dc-open' });
  await settle();
  await h.phoneAuth();
  for (let i = 0; i < 5; i++) h.host().o.onMessage(encode('voice', { text: 'x' }, `b${i}`));
  assert.equal(voices(), 10);
  h.host().o.onMessage(encode('voice', { text: 'x' }, 'b5'));
  assert.equal(voices(), 10); // 11th refused although auth restarted
  assert.equal(decode(h.host().sent.at(-1)).msg.payload.error, 'rate_limited');
});

test('general limiter exhausted: voice is refused without using voice quota', async () => {
  const h = harness();
  await toConnected(h);
  for (let i = 0; i < 120; i++) h.host().o.onMessage(encode('ping', {}));
  for (let i = 0; i < 12; i++) h.host().o.onMessage(encode('voice', { text: 'x' }, `g${i}`));
  assert.equal(h.sent.filter((m) => m.kind === 'voice').length, 0);
  assert.equal(decode(h.host().sent.at(-1)).msg.payload.error, 'rate_limited');
  h.host().o.onState({ kind: 'dc-close' });
  await settle();
  await h.fromSig({ t: 'peer-joined' });
  await h.answer();
  h.host().o.onState({ kind: 'dc-open' });
  await settle();
  await h.phoneAuth(); // new general limiter, same voice limiter
  for (let i = 0; i < 10; i++) h.host().o.onMessage(encode('voice', { text: 'x' }, `h${i}`));
  assert.equal(h.sent.filter((m) => m.kind === 'voice').length, 10);
});

const ofKind = (h, ...kinds) => h.sent.filter((m) => kinds.includes(m.kind));
const phoneGot = (h) => decode(h.host().sent.at(-1)).msg;

test('agent: ignored before auth; relayed once authed; oversize and invalid dropped; shares the voice quota', async () => {
  const h = harness();
  await h.init();
  await h.fromSig({ t: 'peer-joined' });
  await h.answer();
  h.host().o.onState({ kind: 'dc-open' });
  h.host().o.onMessage(encode('agent', { text: 'go' }, 'a0'));
  h.ctl.onSwMessage({ kind: 'agent-result', id: 'a0', ok: true, steps: 1 });
  assert.equal(ofKind(h, 'agent').length, 0);
  await h.phoneAuth();
  h.host().o.onMessage(encode('agent', { text: ' buy it ' }, 'a1'));
  h.host().o.onMessage(encode('agent-confirm', { n: 3, ok: true }, 'a1'));
  h.host().o.onMessage(encode('agent-stop', {}, 'a1'));
  assert.deepEqual(ofKind(h, 'agent', 'agent-confirm', 'agent-stop'),
    [{ kind: 'agent', id: 'a1', text: 'buy it' }, { kind: 'agent-confirm', id: 'a1', n: 3, ok: true }, { kind: 'agent-stop', id: 'a1' }]);
  const before = h.sent.length;
  h.host().o.onMessage(JSON.stringify({ v: 1, type: 'agent', id: 'big', payload: { text: 'x'.repeat(5000) } }));
  h.host().o.onMessage(JSON.stringify({ v: 1, type: 'agent', id: 'long', payload: { text: 'x'.repeat(501) } }));
  h.host().o.onMessage(encode('agent-step', { n: 1, kind: 'final', text: 'from phone' }, 'a1'));
  assert.equal(h.sent.length, before);
  for (let i = 0; i < 4; i++) h.host().o.onMessage(encode('agent', { text: 'x' }, `b${i}`));
  for (let i = 0; i < 5; i++) h.host().o.onMessage(encode('voice', { text: 'x' }, `v${i}`));
  h.host().o.onMessage(encode('agent', { text: 'x' }, 'a11'));
  assert.equal(ofKind(h, 'agent', 'voice').length, 10);
  assert.deepEqual([phoneGot(h).type, phoneGot(h).payload], ['agent-result', { ok: false, steps: 0, error: 'rate_limited' }]);
  h.host().o.onMessage(encode('agent-stop', {}, 'a1')); // stop is not under the voice quota
  assert.equal(ofKind(h, 'agent-stop').length, 2);
});

test('agent-step / agent-result: only DataChannel fields, cut text, the step cap, fallback result', async () => {
  const h = harness();
  await toConnected(h);
  const step = (s) => { const n = h.host().sent.length; h.ctl.onSwMessage({ kind: 'agent-step', id: 'a1', step: s }); return h.host().sent.length > n ? phoneGot(h).payload : null; };
  assert.deepEqual(step({ n: 2, kind: 'result', tool: 'type_text', result: { ok: false, error: 'e' }, text: 'é'.repeat(5000) }), { n: 2, kind: 'result', text: 'é'.repeat(300), tool: 'type_text', ok: false });
  assert.deepEqual(step({ n: 3, kind: 'call', tool: 'delete_everything', args: { a: 1 }, text: '{}' }), { n: 3, kind: 'call', text: '{}' });
  const M = MAX_AGENT_STEPS;
  assert.equal(step({ n: M - 1, kind: 'call', text: '' }).n, M - 1);
  assert.equal(step({ n: M, kind: 'result', text: '' }), null);
  assert.equal(step({ n: M + 10, kind: 'confirm', text: '' }), null);
  assert.equal(step({ n: M + 20, kind: 'final', text: 'done' }).n, M);
  assert.equal(step({ n: M + 20, kind: 'error', text: 'timeout' }).n, M);
  assert.equal(step({ kind: 'call', text: '' }), null);
  assert.equal(step(undefined), null);
  const result = (m) => { h.ctl.onSwMessage({ kind: 'agent-result', id: 'a1', ...m }); return phoneGot(h).payload; };
  assert.deepEqual(result({ ok: true, reply: 'ok', steps: M + 30 }), { ok: true, steps: M, reply: 'ok' });
  const fallback = { ok: false, steps: 0, error: 'provider_error' };
  assert.deepEqual(result({ ok: true, reply: 'é'.repeat(5000), steps: 1 }), fallback);
  assert.deepEqual(result({ ok: false, steps: 1, error: 'secret text' }), fallback);
});

test('a cmd with an unknown action is acked unknown_action; other bad messages stay silent', async () => {
  const h = harness();
  await toConnected(h);
  h.host().sent.length = 0;
  const cmd = (o) => h.host().o.onMessage(JSON.stringify({ v: 1, type: 'cmd', id: '7', payload: { action: 'future.thing' }, ...o }));
  for (const o of [{ id: undefined }, { id: 7 }, { id: 'x'.repeat(65) }, { type: 'nope' }, { v: 2 }, { payload: { action: 'nav.back', args: 5 } }]) cmd(o);
  assert.equal(h.host().sent.length, 0);
  cmd({});
  const { msg } = decode(h.host().sent.at(-1));
  assert.deepEqual([msg.type, msg.id, msg.payload], ['ack', '7', { ok: false, error: 'unknown_action' }]);
  assert.ok(!h.sent.some((m) => m.kind === 'cmd'));
});
