import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROTOCOL_VERSION, MAX_MSG_BYTES, ACTIONS, RATE_STEPS, ERRORS, encode, decode, validateCmd,
  nextRate, clampState, createRateLimiter, VOICE_ERRORS,
} from '../../shared/protocol.js';

const NONCE = 'n'.repeat(22);
const MAC = 'm'.repeat(43);
const cmd = (action, args) => decode(JSON.stringify({ v: 1, type: 'cmd', id: '1', payload: { action, args } }));

test('exports and constants', () => {
  assert.equal(PROTOCOL_VERSION, 1);
  assert.equal(MAX_MSG_BYTES, 4096);
  assert.deepEqual([...RATE_STEPS], [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3]);
  assert.equal(ERRORS.length, 11);
  assert.equal(Object.keys(ACTIONS).length, 35);
});

test('encode/decode round trips for every type', () => {
  const cases = [
    ['auth', { nonce: NONCE }], ['proof', { mac: MAC }], ['auth-ok', {}],
    ['cmd', { action: 'media.seekBy', args: { seconds: 10 } }, 'c1'],
    ['ack', { ok: false, error: 'no_media' }, 'c1'], ['ack', { ok: true, info: 'fallback' }, 'c2'],
    ['state', { tabTitle: 't', hasMedia: true, currentTime: 63.2 }], ['ping', {}], ['pong', {}], ['bye', { reason: 'end' }],
  ];
  for (const [type, payload, id] of cases) {
    const d = decode(encode(type, payload, id));
    assert.equal(d.ok, true, type);
    assert.equal(d.msg.type, type);
    assert.equal(d.msg.v, 1);
    assert.deepEqual(d.msg.payload, payload);
    assert.equal(d.msg.id, id);
  }
});

test('encode rejects unknown type and oversize', () => {
  assert.throws(() => encode('nope', {}), TypeError);
  assert.throws(() => encode('state', { title: 'x'.repeat(MAX_MSG_BYTES) }), RangeError);
  assert.equal(JSON.parse(encode('ping')).payload instanceof Object, true);
});

test('decode rejects oversize, garbage, wrong version, unknown type', () => {
  assert.equal(decode('x'.repeat(MAX_MSG_BYTES + 1)).error, 'too_large');
  assert.equal(decode('"' + '€'.repeat(2000) + '"').error, 'too_large');
  assert.equal(decode('{nope').error, 'bad_json');
  assert.equal(decode(undefined).error, 'bad_json');
  assert.equal(decode(new ArrayBuffer(4)).error, 'bad_json');
  assert.equal(decode('[]').error, 'bad_envelope');
  assert.equal(decode('{"v":2,"type":"ping"}').error, 'bad_envelope');
  assert.equal(decode('{"v":1}').error, 'bad_envelope');
  assert.equal(decode('{"v":1,"type":"ping","id":5}').error, 'bad_envelope');
  assert.equal(decode('{"v":1,"type":"ping","id":""}').error, 'bad_envelope');
  assert.equal(decode('{"v":1,"type":"rm-rf","payload":{}}').error, 'unknown_type');
  assert.equal(decode('{"v":1,"type":"ping","payload":[]}').error, 'bad_payload');
  assert.equal(decode('{"v":1,"type":"ping","payload":"x"}').error, 'bad_payload');
});

test('decode validates per-type payloads', () => {
  const d = (type, payload, id) => decode(JSON.stringify({ v: 1, type, id, payload }));
  assert.equal(d('auth', { nonce: 'short' }).error, 'bad_payload');
  assert.equal(d('auth', {}).error, 'bad_payload');
  assert.equal(d('proof', { mac: 'x' }).error, 'bad_payload');
  assert.equal(d('ack', { ok: true }).error, 'bad_envelope'.replace('envelope', 'payload')); // no id
  assert.equal(d('ack', { ok: 'yes' }, '1').error, 'bad_payload');
  assert.equal(d('ack', { ok: false, error: 'made_up' }, '1').error, 'bad_payload');
  assert.equal(d('bye', { reason: 5 }).error, 'bad_payload');
  assert.equal(d('cmd', { action: 'media.play' }).error, 'bad_envelope'); // cmd needs id
});

test('unknown actions are rejected (allowlist)', () => {
  for (const a of ['eval', 'tab.close', 'zoom.max', 'media.__proto__', 'constructor', 'toString', 'hasOwnProperty', '', 5, null]) {
    assert.equal(cmd(a, {}).error, 'unknown_action', String(a));
  }
});

test('no-arg actions accept missing args and strip extras', () => {
  for (const a of ['media.toggle', 'media.play', 'media.pause', 'media.muteToggle', 'media.skipAd', 'media.next', 'media.prev', 'media.fullscreen', 'scroll.stop']) {
    const r = cmd(a, undefined);
    assert.equal(r.ok, true, a);
    assert.deepEqual(r.msg.payload.args, {});
    assert.deepEqual(cmd(a, { junk: 1 }).msg.payload.args, {});
  }
  assert.equal(cmd('media.play', [1]).error, 'bad_args');
  assert.equal(cmd('media.play', 'x').error, 'bad_args');
});

test('argument ranges', () => {
  const good = (a, args) => assert.equal(cmd(a, args).ok, true, a + JSON.stringify(args));
  const bad = (a, args) => assert.equal(cmd(a, args).error, 'bad_args', a + JSON.stringify(args));
  good('media.seekBy', { seconds: 10 }); good('media.seekBy', { seconds: -3600 }); good('media.seekBy', { seconds: 3600 });
  bad('media.seekBy', { seconds: 3601 }); bad('media.seekBy', { seconds: -3601 }); bad('media.seekBy', { seconds: '10' }); bad('media.seekBy', {});
  good('media.seekTo', { seconds: 0 }); bad('media.seekTo', { seconds: -1 });
  good('media.volumeSet', { value: 0 }); good('media.volumeSet', { value: 1 }); bad('media.volumeSet', { value: 1.01 }); bad('media.volumeSet', { value: -0.1 });
  good('media.volumeBy', { delta: -1 }); bad('media.volumeBy', { delta: 2 });
  good('media.rateBy', { dir: 1 }); good('media.rateBy', { dir: -1 }); bad('media.rateBy', { dir: 0 }); bad('media.rateBy', { dir: '1' });
  good('media.rateSet', { rate: 1.5 }); bad('media.rateSet', { rate: 0 }); bad('media.rateSet', { rate: 17 });
  good('scroll.page', { to: 'top' }); bad('scroll.page', { to: 'left' });
  good('key.text', { text: 'a' }); good('key.text', { text: 'x'.repeat(1000) }); bad('key.text', { text: '' }); bad('key.text', { text: 'x'.repeat(1001) }); bad('key.text', { text: 5 });
  good('key.special', { key: 'Enter' }); good('key.special', { key: 'ShiftTab', count: 50 });
  bad('key.special', { key: 'F5' }); bad('key.special', { key: 'Enter', count: 0 }); bad('key.special', { key: 'Enter', count: 51 }); bad('key.special', { key: 'Enter', count: 1.5 });
  assert.deepEqual(cmd('key.special', { key: 'Tab' }).msg.payload.args, { key: 'Tab', count: 1 });
  for (const v of [NaN, Infinity, null]) { bad('media.seekBy', { seconds: v }); bad('scroll.by', { dx: v, dy: 0 }); }
});

test('scroll values are clamped, not rejected', () => {
  assert.deepEqual(cmd('scroll.by', { dx: 5000, dy: -9000, g: 3 }).msg.payload.args, { dx: 2000, dy: -2000, g: 3 });
  assert.deepEqual(cmd('scroll.by', { dx: 1, dy: 2 }).msg.payload.args, { dx: 1, dy: 2 });
  assert.deepEqual(cmd('scroll.fling', { vx: 1e9, vy: -50, g: 0 }).msg.payload.args, { vx: 20000, vy: -50, g: 0 });
  assert.equal(cmd('scroll.by', { dx: 1, dy: 2, g: -1 }).error, 'bad_args');
  assert.equal(cmd('scroll.by', { dx: 1, dy: 2, g: 'a' }).error, 'bad_args');
  assert.equal(cmd('scroll.by', { dx: 1 }).error, 'bad_args');
});

test('validateCmd direct', () => {
  assert.deepEqual(validateCmd({ type: 'cmd', payload: { action: 'media.play' } }), { ok: true, action: 'media.play', args: {} });
  assert.equal(validateCmd(null).ok, false);
  assert.equal(validateCmd({ type: 'ping', payload: {} }).ok, false);
  assert.equal(validateCmd({ type: 'cmd', payload: { action: 'x' } }).error, 'unknown_action');
});

test('nextRate', () => {
  assert.equal(nextRate(1, 1), 1.25);
  assert.equal(nextRate(1, -1), 0.75);
  assert.equal(nextRate(3, 1), 3);
  assert.equal(nextRate(0.25, -1), 0.25);
  assert.equal(nextRate(1.1, 1), 1.25);
  assert.equal(nextRate(1.1, -1), 1);
  assert.equal(nextRate(2, 1), 2.5);
  assert.equal(nextRate(10, 1), 3);
  assert.equal(nextRate(0.01, -1), 0.25);
  assert.equal(nextRate(NaN, 1), 1.25);
  assert.equal(nextRate(1, 0), 1);
  let r = 0.25;
  for (let i = 0; i < 20; i++) r = nextRate(r, 1);
  assert.equal(r, 3);
});

test('clampState keeps encoded state within limit', () => {
  const s = clampState({ title: 'x'.repeat(5000), artist: 'a', playing: true });
  assert.equal(s.title.length, 200);
  assert.equal(s.playing, true);
  encode('state', s);
});

test('rate limiter', () => {
  let t = 0;
  const rl = createRateLimiter(120, 1000, () => t);
  for (let i = 0; i < 120; i++) assert.equal(rl.allow(), true);
  assert.equal(rl.allow(), false);
  t = 1000;
  assert.equal(rl.allow(), true);
});

test('tab.* and zoom.* validators (T18)', () => {
  for (const a of ['tab.list', 'tab.next', 'tab.prev', 'zoom.in', 'zoom.out', 'zoom.reset'])
    assert.deepEqual(validateCmd({ type: 'cmd', payload: { action: a, args: { junk: 1 } } }), { ok: true, action: a, args: {} });
  const v = (action, args) => validateCmd({ type: 'cmd', payload: { action, args } });
  assert.deepEqual(v('tab.activate', { id: 12, x: 1 }), { ok: true, action: 'tab.activate', args: { id: 12 } });
  for (const bad of [{}, { id: -1 }, { id: 1.5 }, { id: '3' }, { id: NaN }]) assert.equal(v('tab.activate', bad).error, 'bad_args');
  assert.deepEqual(v('zoom.set', { factor: 1.5 }).args, { factor: 1.5 });
  assert.equal(v('zoom.set', { factor: 0.25 }).ok, true);
  assert.equal(v('zoom.set', { factor: 5 }).ok, true);
  for (const bad of [{}, { factor: 0.2 }, { factor: 5.1 }, { factor: '1' }, { factor: Infinity }]) assert.equal(v('zoom.set', bad).error, 'bad_args');
  assert.equal(v('tab.close', { id: 1 }).error, 'unknown_action');
});

const dv = (type, payload, id = 'v1') => decode(JSON.stringify({ v: 1, type, id, payload }));

test('voice: text trimmed, 1..500 chars, id required', () => {
  assert.deepEqual(dv('voice', { text: '  pause it  ', extra: 1 }).msg.payload, { text: 'pause it' });
  assert.equal(dv('voice', { text: 'x'.repeat(500) }).ok, true);
  for (const p of [{ text: 'x'.repeat(501) }, { text: '   ' }, { text: '' }, { text: 5 }, {}]) assert.equal(dv('voice', p).error, 'bad_payload');
  assert.equal(decode(JSON.stringify({ v: 1, type: 'voice', payload: { text: 'a' } })).error, 'bad_payload');
});

test('voice-delta: text <= 400, attempt 1|2', () => {
  assert.deepEqual(dv('voice-delta', { text: 'hi', attempt: 2, x: 1 }).msg.payload, { text: 'hi', attempt: 2 });
  assert.equal(dv('voice-delta', { text: 'x'.repeat(400), attempt: 1 }).ok, true);
  for (const p of [{ text: 'x'.repeat(401), attempt: 1 }, { text: 'a', attempt: 3 }, { text: 'a' }, { attempt: 1 }]) assert.equal(dv('voice-delta', p).error, 'bad_payload');
});

test('voice-result: reply <= 200, error in VOICE_ERRORS, ran <= 5 of known actions', () => {
  const ran = [{ action: 'media.pause', ok: true }, { action: 'media.seekBy', ok: false, error: 'no_media', x: 1 }];
  assert.deepEqual(dv('voice-result', { ok: false, reply: 'r', error: 'timeout', ran }).msg.payload,
    { ok: false, reply: 'r', error: 'timeout', ran: [ran[0], { action: 'media.seekBy', ok: false, error: 'no_media' }] });
  assert.equal(dv('voice-result', { ok: true, reply: 'x'.repeat(200), ran: Array(5).fill(ran[0]) }).ok, true);
  assert.equal(VOICE_ERRORS.length, 7);
  const bad = [{}, { ok: 1 }, { ok: true, reply: 'x'.repeat(201) }, { ok: false, error: 'nope' }, { ok: true, ran: Array(6).fill(ran[0]) },
    { ok: true, ran: 'x' }, { ok: true, ran: [{ action: 'rm', ok: true }] }, { ok: true, ran: [{ action: 'toString', ok: true }] },
    { ok: true, ran: [{ action: 'media.play', ok: 'y' }] }, { ok: true, ran: [{ action: 'media.play', ok: true, error: 'bad' }] }, { ok: true, ran: [null] }];
  for (const p of bad) assert.equal(dv('voice-result', p).error, 'bad_payload', JSON.stringify(p));
});

test('worst-case voice-result fits MAX_MSG_BYTES', () => {
  const ran = Array(5).fill({ action: 'media.rateSet', ok: false, error: 'not_skippable_yet' });
  assert.doesNotThrow(() => encode('voice-result', { ok: false, reply: '\u0001'.repeat(200), ran, error: 'invalid_output' }, 'i'.repeat(64)));
  assert.doesNotThrow(() => encode('voice-delta', { text: '\u0001'.repeat(400), attempt: 2 }, 'i'.repeat(64)));
});

test('point D-pad actions: args validated, extras stripped', () => {
  for (const a of ['point.show', 'point.click', 'point.clear']) assert.deepEqual(cmd(a, { id: 'c1' }).msg.payload, { action: a, args: {} });
  for (const dir of ['up', 'down', 'left', 'right']) assert.deepEqual(cmd('point.move', { dir, x: 1 }).msg.payload.args, { dir });
  for (const args of [{}, { dir: 'UP' }, { dir: 1 }, { dir: null }, { dir: ['up'] }, { dir: 'toString' }]) {
    assert.deepEqual(cmd('point.move', args), { ok: false, error: 'bad_args' }, JSON.stringify(args));
  }
});

test('agent-only point actions are rejected from the phone', () => {
  for (const a of ['point.scan', 'point.select', 'point.type', 'point.locate', 'point.state']) {
    assert.deepEqual(cmd(a, { id: 'c1', text: 'x' }), { ok: false, error: 'unknown_action' }, a);
  }
});

test('agent messages: limits, enums, ids and extras (docs/AGENT.md 3.1)', async () => {
  const P = await import('../../shared/protocol.js');
  const M = P.MAX_AGENT_STEPS;
  const { TOOLS } = await import('../../extension/agent/tools.js');
  assert.deepEqual([...P.AGENT_TOOLS].sort(), TOOLS.map((t) => t.name).sort());
  const dec = (type, payload, id = 'r1') => P.decode(P.encode(type, payload, id));
  const step = (o) => dec('agent-step', { n: 1, kind: 'call', text: '', ...o });
  const res = (o) => dec('agent-result', { ok: true, steps: 0, ...o });
  assert.deepEqual(dec('agent', { text: '  go  ', x: 1 }).msg.payload, { text: 'go' });
  assert.equal(dec('agent', { text: 'x'.repeat(500) }).ok, true);
  assert.deepEqual(dec('agent-stop', { x: 1 }).msg.payload, {});
  assert.deepEqual(dec('agent-confirm', { n: M, ok: false, x: 1 }).msg.payload, { n: M, ok: false });
  assert.deepEqual(step({ n: M, text: 'x'.repeat(300), tool: 'type_text', ok: true, args: {} }).msg.payload, { n: M, kind: 'call', text: 'x'.repeat(300), tool: 'type_text', ok: true });
  for (const kind of P.AGENT_STEP_KINDS) assert.equal(step({ kind }).ok, true);
  assert.deepEqual(res({ steps: M, reply: 'x'.repeat(300), x: 1 }).msg.payload, { ok: true, steps: M, reply: 'x'.repeat(300) });
  for (const error of P.AGENT_ERRORS) assert.equal(res({ ok: false, error }).ok, true);
  const bad = [
    dec('agent', { text: '   ' }), dec('agent', { text: 'x'.repeat(501) }), dec('agent', { text: 5 }),
    ...[{ n: 1, ok: 'yes' }, { ok: true }, { n: 0, ok: true }, { n: M + 1, ok: true }, { n: 1.5, ok: true }, { n: '1', ok: true }].map((p) => dec('agent-confirm', p)),
    step({ n: 0 }), step({ n: M + 1 }), step({ n: 1.5 }), step({ kind: 'nope' }),
    step({ text: 'x'.repeat(301) }), step({ text: undefined }), step({ tool: 'rm_rf' }), step({ ok: 1 }),
    res({ ok: 'y' }), res({ steps: M + 1 }), res({ steps: -1 }), res({ steps: undefined }), res({ reply: 'x'.repeat(301) }), res({ error: 'nope' }),
  ];
  for (const [i, d] of bad.entries()) assert.equal(d.ok, false, `case ${i}`);
  for (const type of ['agent', 'agent-stop', 'agent-confirm', 'agent-step', 'agent-result']) {
    assert.equal(P.decode(P.encode(type, { text: 'a', ok: true, n: 1, kind: 'final', steps: 1 })).ok, false, `${type} without id`);
  }
});

test('nav.* take no args; unknown_action is an ack error', () => {
  for (const action of ['nav.back', 'nav.forward', 'nav.reload']) {
    assert.deepEqual(decode(encode('cmd', { action, args: { x: 1 } }, '1')).msg.payload, { action, args: {} });
  }
  assert.equal(decode(encode('ack', { ok: false, error: 'unknown_action' }, '1')).ok, true);
});
