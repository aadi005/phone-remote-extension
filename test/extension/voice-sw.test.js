// handleVoice with a fake chrome (storage + port), fake provider and fake router. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleVoice } from '../../extension/background/voice.js';

const PLANTED = 'zzplantedvaluezz1';
const chromeWith = (voice) => ({ storage: { local: { get: async () => (voice ? { voice } : {}) } } });
const settings = (o = {}) => ({ provider: 'gemini', geminiKey: PLANTED, openrouterKey: '', ...o });
const mkPort = () => { const msgs = []; return { msgs, postMessage: (m) => msgs.push(structuredClone(m)) }; };
const reply = (r, commands = []) => JSON.stringify({ reply: r, commands });
// provider whose attempts stream the given raw strings (each split into 5-char chunks)
const fakeProvider = (attempts) => () => {
  let n = 0;
  return { async *stream() { const raw = attempts[Math.min(n++, attempts.length - 1)]; for (let i = 0; i < raw.length; i += 5) yield { type: 'delta', text: raw.slice(i, i + 5) }; yield { type: 'done' }; } };
};
const run = (port, deps, text = 'pause it') => handleVoice(port, { id: 'v1', text }, { chromeApi: chromeWith(settings()), ...deps });
const last = (port) => port.msgs.at(-1);

test('no_key: missing, wrong provider key, or invalid settings', async () => {
  for (const voice of [undefined, settings({ geminiKey: '' }), settings({ provider: 'openrouter' }), { provider: 'nope' }]) {
    const port = mkPort();
    await handleVoice(port, { id: 'v1', text: 'hi' }, { chromeApi: chromeWith(voice), makeProvider: () => assert.fail('no provider') });
    assert.deepEqual(port.msgs, [{ kind: 'voice-result', ok: false, reply: '', ran: [], error: 'no_key', id: 'v1' }]);
  }
});

test('deltas carry only reply text; result lists commands run in order', async () => {
  const port = mkPort(); const calls = [];
  const raw = reply('Going back, then quieter.', [{ action: 'media.seekBy', args: { seconds: -30 } }, { action: 'media.pause', args: {} }]);
  await run(port, { makeProvider: fakeProvider([raw]), route: async (c) => { calls.push(c.action); return { ok: true }; } });
  const deltas = port.msgs.filter((m) => m.kind === 'voice-delta');
  assert.equal(deltas.map((d) => d.text).join(''), 'Going back, then quieter.');
  assert.ok(deltas.every((d) => d.attempt === 1 && d.id === 'v1' && d.text));
  assert.deepEqual(calls, ['media.seekBy', 'media.pause']);
  assert.deepEqual(last(port), { kind: 'voice-result', id: 'v1', ok: true, reply: 'Going back, then quieter.', ran: [{ action: 'media.seekBy', ok: true }, { action: 'media.pause', ok: true }] });
});

test('stops at first failing command', async () => {
  const port = mkPort(); const calls = [];
  const raw = reply('ok', [{ action: 'media.play', args: {} }, { action: 'media.pause', args: {} }, { action: 'media.muteToggle', args: {} }]);
  await run(port, { makeProvider: fakeProvider([raw]), route: async (c) => { calls.push(c.action); return c.action === 'media.pause' ? { ok: false, error: 'no_media' } : { ok: true }; } });
  assert.deepEqual(calls, ['media.play', 'media.pause']);
  const r = last(port);
  assert.equal(r.ok, false);
  assert.deepEqual(r.ran, [{ action: 'media.play', ok: true }, { action: 'media.pause', ok: false, error: 'no_media' }]);
});

test('invalid twice: nothing routed, invalid_output; extractor resets on attempt 2', async () => {
  const port = mkPort(); let routed = 0;
  const bad1 = '{"reply":"first try","commands":"x"}'; const bad2 = '{"reply":"second try","commands":"x"}';
  await run(port, { makeProvider: fakeProvider([bad1, bad2]), route: async () => { routed++; return { ok: true }; } });
  assert.equal(routed, 0);
  const d = port.msgs.filter((m) => m.kind === 'voice-delta');
  assert.equal(d.filter((x) => x.attempt === 1).map((x) => x.text).join(''), 'first try');
  assert.equal(d.filter((x) => x.attempt === 2).map((x) => x.text).join(''), 'second try');
  assert.equal(last(port).error, 'invalid_output');
  assert.equal(last(port).ok, false);
});

test('bad text maps to bad_text', async () => {
  const port = mkPort();
  await run(port, { makeProvider: fakeProvider([reply('x')]) }, '   ');
  assert.equal(last(port).error, 'bad_text');
});

test('provider error text and the key never appear in posted messages', async () => {
  const port = mkPort();
  const makeProvider = () => ({ async *stream() { yield { type: 'delta', text: '{"reply":"par' }; throw new Error(`HTTP 401 key=${PLANTED} said: pause it`); } });
  await run(port, { makeProvider });
  const all = JSON.stringify(port.msgs);
  assert.ok(!all.includes(PLANTED) && !all.includes('HTTP 401') && !all.includes('pause it'));
  assert.equal(last(port).error, 'provider_error');
});

test('timeout aborts the provider and reports timeout', async () => {
  const port = mkPort();
  const makeProvider = () => ({ async *stream({ signal }) { await new Promise((_, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')))); yield { type: 'done' }; } });
  await run(port, { makeProvider, timeoutMs: 10 });
  assert.equal(last(port).error, 'timeout');
});

test('busy: second request refused while first runs; busy cleared after success and errors', async () => {
  const port = mkPort(); let release;
  const gate = new Promise((r) => { release = r; });
  const slow = () => ({ async *stream() { await gate; yield { type: 'delta', text: reply('done') }; } });
  const first = run(port, { makeProvider: slow });
  await new Promise((r) => setTimeout(r, 5));
  const port2 = mkPort();
  await run(port2, { makeProvider: slow });
  assert.deepEqual(port2.msgs, [{ kind: 'voice-result', ok: false, reply: '', ran: [], error: 'busy', id: 'v1' }]);
  release(); await first;
  assert.equal(last(port).ok, true);
  // after a thrown provider and a thrown route, still usable
  await run(mkPort(), { makeProvider: () => { throw new Error('boom'); } });
  const p3 = mkPort();
  await run(p3, { makeProvider: fakeProvider([reply('a', [{ action: 'media.play', args: {} }])]), route: async () => { throw new Error('route boom'); } });
  assert.equal(last(p3).error, 'provider_error');
  const p4 = mkPort();
  await run(p4, { makeProvider: fakeProvider([reply('fine')]) });
  assert.equal(last(p4).ok, true);
});

test('model override and provider choice reach the factory; port failure does not throw', async () => {
  let args;
  const port = { postMessage: () => { throw new Error('port closed'); } };
  await handleVoice(port, { id: 'v1', text: 'hi' }, { chromeApi: chromeWith(settings({ model: 'my/model' })), makeProvider: (a) => { args = a; return fakeProvider([reply('x')])(); } });
  assert.deepEqual(args, { apiKey: PLANTED, model: 'my/model' });
});

test('manifest hosts: provider hosts are required, not optional', async () => {
  const { readFileSync } = await import('node:fs');
  const m = JSON.parse(readFileSync(new URL('../../extension/manifest.json', import.meta.url), 'utf8'));
  for (const h of ['https://generativelanguage.googleapis.com/*', 'https://openrouter.ai/*']) {
    assert.ok(m.host_permissions.includes(h), h);
    for (const cs of m.content_scripts) assert.ok(!cs.matches.includes(h), 'no content script on provider host');
  }
});

test('command error text is forwarded only when it is a protocol error', async () => {
  for (const [err, want] of [['no_media', { error: 'no_media' }], ['leaked prompt text', {}], [undefined, {}]]) {
    const port = mkPort();
    await run(port, { makeProvider: fakeProvider([reply('x', [{ action: 'media.play', args: {} }])]), route: async () => ({ ok: false, error: err }) });
    assert.deepEqual(last(port).ran, [{ action: 'media.play', ok: false, ...want }]);
  }
});

test('last error is saved to session storage with the key removed', async () => {
  const saved = [];
  const chromeApi = { storage: { local: chromeWith(settings()).storage.local, session: { set: async (o) => { saved.push(o); } } } };
  const port = mkPort();
  const runVoice = async () => ({ ok: false, errorKind: 'provider', error: `gemini: HTTP 400 bad key ${PLANTED} here`, commands: [] });
  await handleVoice(port, { id: 'v1', text: 'pause' }, { chromeApi, runVoice, makeProvider: () => ({}) });
  assert.equal(last(port).error, 'provider_error');
  assert.equal(saved.length, 1);
  const v = saved[0].voiceLastError;
  assert.equal(v.error, 'provider_error');
  assert.match(v.detail, /^gemini: HTTP 400 bad key \[redacted\] here$/);
  assert.ok(!JSON.stringify(saved).includes(PLANTED));
});

test('an exception is saved with the key removed, and handleVoice still resolves', async () => {
  const saved = [];
  const chromeApi = { storage: { local: chromeWith(settings()).storage.local, session: { set: () => { saved.push(1); throw new Error('sync throw'); } } } };
  const port = mkPort();
  const runVoice = async () => { throw new Error(`boom ${PLANTED}`); };
  await handleVoice(port, { id: 'v1', text: 'pause' }, { chromeApi, runVoice, makeProvider: () => ({}) });
  assert.equal(last(port).error, 'provider_error');
  assert.equal(saved.length, 1);
  const ok = []; const c2 = { storage: { local: chromeWith(settings()).storage.local, session: { set: async (o) => { ok.push(o); } } } };
  await handleVoice(mkPort(), { id: 'v2', text: 'pause' }, { chromeApi: c2, runVoice, makeProvider: () => ({}) });
  assert.match(ok[0].voiceLastError.detail, /^exception: Error: boom \[redacted\]$/);
});

test('the provider always gets a model: saved one, else the default', async () => {
  const { GEMINI_DEFAULT_MODEL } = await import('../../extension/llm/gemini.js');
  const { OPENROUTER_DEFAULT_MODEL } = await import('../../extension/llm/openrouter.js');
  const { createGemini } = await import('../../extension/llm/gemini.js');
  const seen = [];
  const runVoice = async () => ({ ok: true, reply: 'ok', commands: [] });
  for (const [voice, want] of [
    [settings(), GEMINI_DEFAULT_MODEL],
    [settings({ provider: 'openrouter', openrouterKey: PLANTED }), OPENROUTER_DEFAULT_MODEL],
    [settings({ model: 'gemini-3.1-flash-lite' }), 'gemini-3.1-flash-lite'],
  ]) {
    await handleVoice(mkPort(), { id: 'v1', text: 'pause' }, { chromeApi: chromeWith(voice), runVoice, makeProvider: (o) => { seen.push(o.model); return createGemini(o); } });
    assert.equal(seen.at(-1), want);
  }
});
