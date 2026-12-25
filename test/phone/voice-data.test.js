// Phone voice data path: session.sendVoice routing/timeout/disconnect, and voice-logic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSession } from '../../phone/session.js';
import { resolveConfig } from '../../phone/config.js';
import { encode, MAX_VOICE_CHARS, VOICE_ERRORS } from '../../phone/shared/protocol.js';
import { speechSupport, createVoiceState, createReply, errorText, micErrorText, shouldRetryLang } from '../../phone/voice-logic.js';
import { newSession, signSdp } from '../../shared/pairing.js';
import { settle } from '../helpers/settle-helper.js';

// A connected session over a fake peer. Timers are manual.
async function make() {
  const { room, k } = newSession();
  const clock = { now: 0, jobs: [], id: 0 };
  const h = { sent: [], clock, sendOk: true };
  h.advance = (ms) => {
    const end = clock.now + ms;
    for (;;) {
      const j = clock.jobs.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!j) break;
      clock.jobs = clock.jobs.filter((x) => x !== j); clock.now = j.at; j.fn();
    }
    clock.now = end;
  };
  h.session = createSession({
    room, k, config: resolveConfig('localhost'),
    setTimer: (fn, ms) => { const id = ++clock.id; clock.jobs.push({ id, at: clock.now + ms, fn }); return id; },
    clearTimer: (id) => { clock.jobs = clock.jobs.filter((j) => j.id !== id); },
    now: () => clock.now, onScreen() {}, onState() {},
    createDcAuth: ({ onOk }) => ({ start: () => onOk(), handle() {}, cancel() {} }),
    createSignaling: (o) => { h.sigs.push({ o }); setImmediate(() => o.onStatus('open')); return { send: () => true, close() {} }; },
    createPeer: (o) => {
      h.peer = o;
      return { async answer() { return 'v=0\r\n'; }, send: (m) => { if (h.sendThrows) throw new Error('boom'); h.sent.push(JSON.parse(m)); return h.sendOk; }, close() {}, async diag() { return null; } };
    },
  });
  h.recv = (type, payload, id) => h.peer.onMessage(encode(type, payload, id));
  h.sigs = [];
  h.connect = async () => {
    await h.session.start(); await settle();
    h.sigs[0].o.onMessage({ t: 'offer', sdp: 'v=0\r\nHOST\r\n', mac: await signSdp(k, room, 'host', 'offer', 'v=0\r\nHOST\r\n') });
    await settle(); await settle();
    h.peer.onState({ kind: 'dc-open' });
    assert.equal(h.session.phase, 'connected');
  };
  return h;
}

const ready = async () => { const h = await make(); await h.connect(); return h; };
const voiceId = (h) => h.sent.filter((m) => m.type === 'voice').at(-1).id;

test('sendVoice sends trimmed text; deltas reach only the matching id; result resolves once', async () => {
  const h = await ready();
  const got = [];
  const p = h.session.sendVoice('  turn it down  ', (d) => got.push(d));
  const id = voiceId(h);
  assert.deepEqual(h.sent.at(-1).payload, { text: 'turn it down' });
  h.recv('voice-delta', { text: 'ok ', attempt: 1 }, 'other');
  h.recv('voice-delta', { text: 'Sure', attempt: 1 }, id);
  h.recv('voice-delta', { text: '.', attempt: 1 }, id);
  h.recv('voice-result', { ok: true, reply: 'Sure.', ran: [{ action: 'media.vol', ok: true }] }, 'other');
  h.recv('voice-result', { ok: true, reply: 'Sure.' }, id);
  h.recv('voice-result', { ok: false, error: 'busy' }, id); // duplicate: ignored
  h.recv('voice-delta', { text: 'late', attempt: 1 }, id); // late delta: ignored
  assert.deepEqual(await p, { ok: true, reply: 'Sure.' });
  assert.deepEqual(got, [{ text: 'Sure', attempt: 1 }, { text: '.', attempt: 1 }]);
});

test('second request while one is in flight -> busy, nothing sent; free again after the result', async () => {
  const h = await ready();
  const p1 = h.session.sendVoice('one');
  assert.deepEqual(await h.session.sendVoice('two'), { ok: false, error: 'busy' });
  assert.equal(h.sent.filter((m) => m.type === 'voice').length, 1);
  h.recv('voice-result', { ok: true }, voiceId(h));
  await p1;
  const p3 = h.session.sendVoice('three');
  h.recv('voice-result', { ok: true }, voiceId(h));
  assert.equal((await p3).ok, true);
});

test('bad text -> bad_text without sending (empty, blank, non-string, too long); 500 chars is fine', async () => {
  const h = await ready();
  for (const t of ['', '   ', null, 5, 'x'.repeat(MAX_VOICE_CHARS + 1)]) {
    assert.deepEqual(await h.session.sendVoice(t), { ok: false, error: 'bad_text' });
  }
  assert.equal(h.sent.filter((m) => m.type === 'voice').length, 0);
  const p = h.session.sendVoice('x'.repeat(MAX_VOICE_CHARS));
  h.recv('voice-result', { ok: true }, voiceId(h));
  assert.equal((await p).ok, true);
});

test('timeout at 45 s resolves once; a late result and delta are ignored; next request works', async () => {
  const h = await ready();
  const got = [];
  const p = h.session.sendVoice('slow', (d) => got.push(d));
  const id = voiceId(h);
  const live = (ms) => { for (let t = 0; t < ms; t += 1000) { h.advance(1000); h.recv('pong', {}); } }; // pongs keep the link alive
  live(44000);
  h.recv('voice-delta', { text: 'a', attempt: 1 }, id);
  live(1000);
  assert.deepEqual(await p, { ok: false, error: 'timeout' });
  h.recv('voice-delta', { text: 'b', attempt: 1 }, id);
  h.recv('voice-result', { ok: true }, id);
  assert.equal(got.length, 1);
  const p2 = h.session.sendVoice('again');
  h.recv('voice-result', { ok: true }, voiceId(h));
  assert.equal((await p2).ok, true);
});

test('disconnect resolves the request once with "disconnected"; not connected and failed send say so too', async () => {
  const h = await ready();
  const p = h.session.sendVoice('hello');
  h.peer.onState({ kind: 'dc-close' });
  assert.deepEqual(await p, { ok: false, error: 'disconnected' });
  h.advance(60000); // the 45 s timer was cleared: no second resolution, no throw
  assert.deepEqual(await h.session.sendVoice('x'), { ok: false, error: 'disconnected' });
  const h2 = await ready();
  h2.sendOk = false;
  assert.deepEqual(await h2.session.sendVoice('x'), { ok: false, error: 'disconnected' });
  h2.sendOk = true;
  const p2 = h2.session.sendVoice('y'); // the failed send must not leave the slot busy
  h2.recv('voice-result', { ok: true }, voiceId(h2));
  assert.equal((await p2).ok, true);
});

test('a throwing onDelta does not break the link or the result', async () => {
  const h = await ready();
  const p = h.session.sendVoice('x', () => { throw new Error('ui'); });
  h.recv('voice-delta', { text: 'a', attempt: 1 }, voiceId(h));
  h.recv('voice-result', { ok: true }, voiceId(h));
  assert.equal((await p).ok, true);
});

test('state machine: valid path, typed shortcut, restart; invalid transitions are ignored', () => {
  const v = createVoiceState();
  assert.equal(v.state, 'idle');
  for (const s of ['listening', 'sending', 'streaming', 'done', 'idle']) { assert.equal(v.go(s), true); assert.equal(v.state, s); }
  assert.equal(v.go('sending'), true); // typed text skips listening
  assert.equal(v.go('listening'), false); // invalid: ignored, state kept
  assert.equal(v.go('idle'), false);
  assert.equal(v.state, 'sending');
  assert.equal(v.go('error'), true);
  assert.equal(v.go('streaming'), false);
  assert.equal(v.go('sending'), true); // retry from error
  assert.equal(v.go('nonsense'), false);
});

test('reply: attempt 2 discards attempt 1 text once; later attempt-2 deltas append; reset clears', () => {
  const r = createReply();
  r.add({ text: 'Hel', attempt: 1 }); r.add({ text: 'lo', attempt: 1 });
  assert.equal(r.text, 'Hello');
  r.add({ text: 'Hi', attempt: 2 });
  assert.equal(r.text, 'Hi');
  r.add({ text: '!', attempt: 2 });
  assert.equal(r.text, 'Hi!');
  r.add({ text: 5 }); r.add(null); // malformed: ignored
  assert.equal(r.text, 'Hi!');
  r.reset();
  assert.equal(r.text, '');
  r.add({ text: 'x', attempt: 2 });
  assert.equal(r.text, 'x');
});

test('speechSupport takes the object in; prefers the standard name; null without', () => {
  const A = function A() {}; const B = function B() {};
  assert.equal(speechSupport({ SpeechRecognition: A, webkitSpeechRecognition: B }), A);
  assert.equal(speechSupport({ webkitSpeechRecognition: B }), B);
  assert.equal(speechSupport({}), null);
  assert.equal(speechSupport(undefined), null);
});

test('errorText: every VOICE_ERRORS code and the local ones have their own short text; unknown gets a fallback', () => {
  const seen = new Set();
  for (const c of [...VOICE_ERRORS, 'disconnected']) {
    const t = errorText(c);
    assert.ok(t.length > 0 && t.length < 80, c);
    assert.ok(!seen.has(t), `distinct text for ${c}`);
    seen.add(t);
  }
  assert.match(errorText('nope'), /wrong/);
  assert.match(errorText(undefined), /wrong/);
});

test('a throwing peer.send resolves "disconnected" and frees the slot', async () => {
  const h = await ready();
  h.sendThrows = true;
  assert.deepEqual(await h.session.sendVoice('x'), { ok: false, error: 'disconnected' });
  h.sendThrows = false;
  const p = h.session.sendVoice('y');
  h.recv('voice-result', { ok: true }, voiceId(h));
  assert.equal((await p).ok, true);
});

test('a cmd ack carrying the voice id is ignored; the request stays pending', async () => {
  const h = await ready();
  let done = false;
  const p = h.session.sendVoice('x').then((r) => { done = true; return r; });
  h.recv('ack', { ok: true }, voiceId(h));
  await settle();
  assert.equal(done, false);
  h.recv('voice-result', { ok: true, reply: 'r' }, voiceId(h));
  assert.deepEqual(await p, { ok: true, reply: 'r' });
});

test('micErrorText: each mapped code has its own text; unknown codes are shown sanitized', () => {
  const codes = ['not-allowed', 'service-not-allowed', 'no-speech', 'audio-capture', 'network', 'aborted', 'language-not-supported', 'start'];
  const texts = codes.map(micErrorText);
  assert.equal(new Set(texts).size, codes.length);
  for (const t of texts) assert.doesNotMatch(t, /Could not hear you/);
  assert.match(micErrorText('service-not-allowed'), /Dictation/);
  assert.match(micErrorText('not-allowed'), /blocked/);
  assert.equal(micErrorText('weird-code'), 'Could not hear you (weird-code). Try again or type.');
  assert.equal(micErrorText('Bad<script>_1'), 'Could not hear you (badscript). Try again or type.');
  assert.equal(micErrorText('a'.repeat(100)), `Could not hear you (${'a'.repeat(40)}). Try again or type.`);
  for (const bad of [undefined, null, 5, {}, '', '123', '__proto__', 'constructor']) {
    const t = micErrorText(bad);
    assert.match(t, /^Could not hear you/);
    assert.doesNotMatch(t, /[<>_\d]/);
  }
});

test('shouldRetryLang: only language-not-supported, only when not already en-US', () => {
  assert.equal(shouldRetryLang('language-not-supported', 'fr-FR'), true);
  assert.equal(shouldRetryLang('language-not-supported', undefined), true);
  assert.equal(shouldRetryLang('language-not-supported', 'en-US'), false);
  assert.equal(shouldRetryLang('network', 'fr-FR'), false);
  assert.equal(shouldRetryLang(undefined, 'fr-FR'), false);
});

const agentId = (h) => h.sent.filter((m) => m.type === 'agent').at(-1).id;

test('sendAgent: steps reach the matching run, result resolves once, one at a time, voice stays free', async () => {
  const h = await ready();
  const got = [];
  const p = h.session.sendAgent('  buy it  ', { onStep: (s) => { got.push(s); throw new Error('ui bug'); } });
  const id = agentId(h);
  assert.equal(p.id, id);
  assert.deepEqual(h.sent.at(-1).payload, { text: 'buy it' });
  assert.deepEqual(await h.session.sendAgent('two'), { ok: false, error: 'busy' });
  h.session.sendVoice('pause');
  assert.equal(h.sent.at(-1).type, 'voice');
  h.recv('ack', { ok: true }, id); // an ack must not resolve a run
  h.recv('agent-step', { n: 1, kind: 'confirm', text: 'Confirm?' }, 'other');
  h.recv('agent-step', { n: 1, kind: 'confirm', text: 'Confirm?' }, id);
  assert.equal(h.session.agentConfirm(id, 1, 'yes'), true);
  assert.deepEqual([h.sent.at(-1).type, h.sent.at(-1).id, h.sent.at(-1).payload], ['agent-confirm', id, { n: 1, ok: false }]);
  assert.equal(h.session.agentStop(id), true);
  assert.deepEqual([h.sent.at(-1).type, h.sent.at(-1).id], ['agent-stop', id]);
  h.recv('agent-result', { ok: true, reply: 'Done.', steps: 2 }, id);
  h.recv('agent-step', { n: 2, kind: 'final', text: 'late' }, id);
  assert.deepEqual(await p, { ok: true, steps: 2, reply: 'Done.' });
  assert.deepEqual(got, [{ n: 1, kind: 'confirm', text: 'Confirm?' }]);
});

test('sendAgent: bad text, 200 s timeout, failed send and disconnect', async () => {
  const h = await ready();
  for (const t of ['', '  ', null, 'x'.repeat(MAX_VOICE_CHARS + 1)]) assert.deepEqual(await h.session.sendAgent(t), { ok: false, error: 'bad_text' });
  const slow = h.session.sendAgent('go');
  let done = false;
  slow.then(() => { done = true; });
  // the laptop's pings keep the link alive while the run is silent
  for (let i = 0; i < 18; i++) { h.advance(11_000); h.recv('pong', {}); }
  await settle();
  assert.equal(done, false);
  h.advance(2000);
  assert.deepEqual(await slow, { ok: false, error: 'timeout' });
  h.sendOk = false;
  assert.deepEqual(await h.session.sendAgent('go'), { ok: false, error: 'disconnected' });
  assert.equal(h.session.agentStop('1'), false);
  h.sendOk = true;
  const cut = h.session.sendAgent('go');
  h.session.end();
  assert.deepEqual(await cut, { ok: false, error: 'disconnected' });
  assert.deepEqual(await h.session.sendAgent('go'), { ok: false, error: 'disconnected' });
  assert.equal(h.session.agentConfirm('1', 1, true), false);
});
