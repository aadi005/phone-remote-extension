// handleVoice with a fake chrome (storage + port), fake provider and fake router. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleVoice } from '../../extension/background/voice.js';
import { createGemini } from '../../extension/llm/gemini.js';
import { createOpenRouter } from '../../extension/llm/openrouter.js';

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
  const port = mkPort();
  await run(port, { makeProvider: fakeProvider([reply('x', [{ action: 'nav.back', args: {} }])]), route: async () => ({ ok: false, error: 'unsupported', info: 'no_history' }) });
  assert.deepEqual(last(port).ran, [{ action: 'nav.back', ok: false, error: 'unsupported', info: 'no_history' }]);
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

// ---- overload retry and fallback ----
const OTHER = 'zzotherkeyvaluezz2';
const both = (o = {}) => chromeWith(settings({ openrouterKey: OTHER, ...o }));
const bad = (msg) => ({ async *stream() { throw new Error(msg); } });
const good = (raw) => ({ async *stream() { yield { type: 'delta', text: raw }; yield { type: 'done' }; } });
// scripted providers per key; each stream() call takes the next entry; records calls as "key|model"
const scripted = (byKey) => { const calls = []; const n = {}; return { calls, makeProvider: ({ apiKey, model }) => { calls.push(`${apiKey}|${model}`); const list = byKey[apiKey]; const i = n[apiKey] = (n[apiKey] ?? -1) + 1; return list[Math.min(i, list.length - 1)]; } }; };
const fast = { retryDelayMs: 1 };
const saved = () => { const w = []; return { w, chromeApi: { storage: { local: { get: async () => ({ voice: settings({ openrouterKey: OTHER }) }) }, session: { set: async (o) => w.push(o), remove: async () => w.push('removed') } } } }; };

test('503 then success on retry: same provider, no prefix', async () => {
  const port = mkPort(); const s = scripted({ [PLANTED]: [bad('gemini: HTTP 503 high demand'), good(reply('Paused.'))] });
  await run(port, { chromeApi: both(), ...s, ...fast });
  assert.equal(s.calls.length, 2); assert.ok(s.calls.every((c) => c.startsWith(PLANTED)));
  assert.equal(last(port).reply, 'Paused.'); assert.equal(last(port).ok, true);
});

test('503 twice: fallback with the other key and its default model, reply prefixed, noted', async () => {
  const port = mkPort(); const s = scripted({ [PLANTED]: [bad('gemini: HTTP 503 x')], [OTHER]: [good(reply('Paused.'))] });
  const { w, chromeApi } = saved();
  await run(port, { chromeApi, ...s, ...fast });
  assert.deepEqual(s.calls, [`${PLANTED}|gemini-3.5-flash-lite`, `${PLANTED}|gemini-3.5-flash-lite`, `${OTHER}|deepseek/deepseek-v4.1-flash-1017`]);
  assert.equal(last(port).reply, '(via DeepSeek) Paused.');
  assert.equal(w[0].voiceLastError.error, 'fallback');
  assert.match(w[0].voiceLastError.detail, /gemini overloaded.*answered by openrouter/);
  assert.ok(!JSON.stringify([port.msgs, w]).includes(PLANTED) && !JSON.stringify([port.msgs, w]).includes(OTHER));
});

test('fallback prefix keeps the reply within 200 chars; saved model is not sent to the fallback', async () => {
  const port = mkPort(); const s = scripted({ [PLANTED]: [bad('HTTP 429')], [OTHER]: [good(reply('x'.repeat(200)))] });
  await run(port, { chromeApi: both({ model: 'my-gemini' }), ...s, ...fast });
  assert.equal(s.calls[0], `${PLANTED}|my-gemini`); assert.ok(s.calls[2].startsWith(`${OTHER}|deepseek`));
  assert.equal(last(port).reply.length, 200); assert.ok(last(port).reply.startsWith('(via DeepSeek) x'));
});

test('real clients: model in the request to the fallback, in-stream "high demand" counts', async () => {
  const urls = []; let orBody;
  const sse = (...p) => new Response(p.map((x) => `data: ${x}\n\n`).join(''));
  const fetchImpl = async (url, init) => {
    urls.push(url);
    if (url.includes('openrouter')) { orBody = JSON.parse(init.body); return sse(JSON.stringify({ choices: [{ delta: { content: reply('Hi.') } }] }), '[DONE]'); }
    return sse(JSON.stringify({ error: { message: 'This model is currently experiencing high demand', status: 'UNAVAILABLE' } }));
  };
  const port = mkPort();
  await run(port, { chromeApi: both(), makeProvider: (o, n) => (n === 'gemini' ? createGemini : createOpenRouter)({ ...o, fetchImpl }), ...fast });
  assert.equal(urls.filter((u) => u.includes('gemini-3.5-flash-lite')).length, 2);
  assert.equal(orBody.model, 'deepseek/deepseek-v4.1-flash-1017');
  assert.equal(last(port).reply, '(via DeepSeek) Hi.');
});

test('no retry for auth errors, invalid output, or other errors', async () => {
  for (const msg of ['gemini: HTTP 401 bad key', 'gemini: HTTP 403 forbidden', 'gemini: stream ended without data']) {
    const port = mkPort(); const s = scripted({ [PLANTED]: [bad(msg)], [OTHER]: [good(reply('no'))] });
    await run(port, { chromeApi: both(), ...s, ...fast });
    assert.equal(s.calls.length, 1, msg); assert.equal(last(port).error, 'provider_error');
  }
  const port = mkPort(); const s = scripted({ [PLANTED]: [good('not json')], [OTHER]: [good(reply('no'))] });
  await run(port, { chromeApi: both(), ...s, ...fast });
  assert.equal(s.calls.length, 1); assert.equal(last(port).error, 'invalid_output');
});

test('no other key: provider_error after one retry', async () => {
  const port = mkPort(); const s = scripted({ [PLANTED]: [bad('HTTP 503')] });
  await run(port, { ...s, ...fast });
  assert.equal(s.calls.length, 2); assert.equal(last(port).error, 'provider_error');
});

test('abort during the retry wait reports timeout and stops', async () => {
  const port = mkPort(); const s = scripted({ [PLANTED]: [bad('HTTP 503')], [OTHER]: [good(reply('no'))] });
  await run(port, { chromeApi: both(), ...s, timeoutMs: 20, retryDelayMs: 5000 });
  assert.equal(s.calls.length, 1); assert.equal(last(port).error, 'timeout');
});

test('deltas from a failed attempt are followed by attempt-2 deltas that reset the display', async () => {
  const port = mkPort();
  const partial = { async *stream() { yield { type: 'delta', text: '{"reply":"Half' }; throw new Error('gemini: high demand'); } };
  const s = scripted({ [PLANTED]: [partial, good(reply('Whole.'))] });
  await run(port, { chromeApi: both(), ...s, ...fast });
  const d = port.msgs.filter((m) => m.kind === 'voice-delta');
  assert.deepEqual(d.map((x) => [x.attempt, x.text]), [[1, 'Half'], [2, 'Whole.']]);
});

test('invalid output then 503 in one run: no retry, no fallback (cap 3 calls)', async () => {
  const port = mkPort(); let n = 0;
  const p = { async *stream() { if (n++ === 0) { yield { type: 'delta', text: 'not json' }; yield { type: 'done' }; } else throw new Error('HTTP 503'); } };
  const s = scripted({ [PLANTED]: [p], [OTHER]: [good(reply('no'))] });
  await run(port, { chromeApi: both(), ...s, ...fast });
  assert.equal(s.calls.length, 1); assert.equal(n, 2); assert.equal(last(port).error, 'provider_error');
});

test('status words are case-sensitive: a 404 "model unavailable" is final', async () => {
  const port = mkPort(); const s = scripted({ [PLANTED]: [bad('gemini: HTTP 404 model unavailable')], [OTHER]: [good(reply('no'))] });
  await run(port, { chromeApi: both(), ...s, ...fast });
  assert.equal(s.calls.length, 1);
  const p2 = mkPort(); const s2 = scripted({ [PLANTED]: [bad('gemini: {"status":"RESOURCE_EXHAUSTED"}')], [OTHER]: [good(reply('ok'))] });
  await run(p2, { chromeApi: both(), ...s2, ...fast });
  assert.equal(s2.calls.length, 3);
});

test('openrouter primary falls back to Gemini with its default model and (via Gemini)', async () => {
  const port = mkPort(); const s = scripted({ [OTHER]: [bad('openrouter: HTTP 429')], [PLANTED]: [good(reply('Done.'))] });
  await run(port, { chromeApi: both({ provider: 'openrouter', model: 'my-or' }), ...s, ...fast });
  assert.deepEqual(s.calls, [`${OTHER}|my-or`, `${OTHER}|my-or`, `${PLANTED}|gemini-3.5-flash-lite`]);
  assert.equal(last(port).reply, '(via Gemini) Done.');
});

test('fallback also overloaded: provider_error after exactly 3 calls', async () => {
  const port = mkPort(); const s = scripted({ [PLANTED]: [bad('HTTP 503')], [OTHER]: [bad('openrouter: HTTP 429')] });
  const { w, chromeApi } = saved();
  await run(port, { chromeApi, ...s, ...fast });
  assert.equal(s.calls.length, 3); assert.equal(last(port).error, 'provider_error'); assert.equal(w.at(-1).voiceLastError.error, 'provider_error');
});

test('timeout during the fallback try reports timeout', async () => {
  const port = mkPort();
  const slow = { async *stream({ signal }) { await new Promise((r) => signal.addEventListener('abort', r)); throw new Error('aborted'); } };
  const s = scripted({ [PLANTED]: [bad('HTTP 503')], [OTHER]: [slow] });
  await run(port, { chromeApi: both(), ...s, timeoutMs: 60, retryDelayMs: 1 });
  assert.equal(s.calls.length, 3); assert.equal(last(port).error, 'timeout');
});

test('once attempt-2 text is posted, the fallback try is not streamed', async () => {
  const port = mkPort();
  const part = (t) => ({ async *stream() { yield { type: 'delta', text: t }; throw new Error('HTTP 503'); } });
  const s = scripted({ [PLANTED]: [part('{"reply":"One'), part('{"reply":"Two')], [OTHER]: [good(reply('Three'))] });
  await run(port, { chromeApi: both(), ...s, ...fast });
  assert.deepEqual(port.msgs.filter((m) => m.kind === 'voice-delta').map((x) => [x.attempt, x.text]), [[1, 'One'], [2, 'Two']]);
  assert.equal(last(port).reply, '(via DeepSeek) Three');
});
// ---- tab context ----
import { voiceTabs, MAX_VOICE_TABS } from '../../extension/background/voice.js';
const tab = (id, o = {}) => ({ id, index: id, title: `T${id}`, url: `https://s${id}.example.com/path/x?q=secret#h`, ...o });
const act = (id) => reply('Switching.', [{ action: 'tab.activate', args: { id } }]);
const chromeTabs = (tabs) => ({ storage: chromeWith(settings()).storage, tabs: { query: async () => tabs } });

test('voiceTabs: hostname only, 80-char titles, restricted skipped, active first, capped', () => {
  const l = voiceTabs([tab(1), tab(2, { active: true, title: 'x'.repeat(200) }), tab(3, { url: 'chrome://settings' }), tab(4, { url: undefined }), tab(5, { title: 'a\n b' }), tab(6, { incognito: true })]);
  assert.deepEqual(l.map((t) => t.id), [2, 1, 5]);
  assert.equal(l[0].title.length, 80);
  assert.deepEqual(l[1], { id: 1, title: 'T1', site: 's1.example.com' });
  assert.equal(l[2].title, 'a b');
  assert.ok(!JSON.stringify(l).includes('secret') && !JSON.stringify(l).includes('/path'));
  assert.equal(voiceTabs(Array.from({ length: 50 }, (_, i) => tab(i))).length, MAX_VOICE_TABS);
});

test('handleVoice passes tabs and runs tab.activate through the router', async () => {
  const port = mkPort(); const calls = []; const seen = [];
  await handleVoice(port, { id: 'v1', text: 'open tab two' }, {
    chromeApi: chromeTabs([tab(1, { active: true }), tab(2), tab(3, { url: 'about:blank' })]),
    makeProvider: fakeProvider([act(2)]),
    runVoice: (a) => { seen.push(a.tabs); return import('../../extension/llm/run.js').then((m) => m.runVoice(a)); },
    route: async (c) => { calls.push(c); return { ok: true }; },
  });
  assert.deepEqual(seen[0].map((t) => t.id), [1, 2]);
  assert.deepEqual(calls, [{ action: 'tab.activate', args: { id: 2 } }]);
  assert.equal(last(port).ok, true);
});

test('handleVoice: id outside the tab list never reaches the router; fallback provider gets the tabs too', async () => {
  const port = mkPort(); const calls = []; const seen = [];
  await handleVoice(port, { id: 'v1', text: 'x' }, {
    chromeApi: { ...chromeTabs([tab(1)]), storage: chromeWith(settings({ openrouterKey: 'zzplantedvaluezz2' })).storage },
    retryDelayMs: 0,
    makeProvider: (o, n) => (n === 'gemini' ? { async *stream() { throw new Error('HTTP 503 high demand'); } } : fakeProvider([act(77), act(77)])()),
    runVoice: (a) => { seen.push(a.tabs.length); return import('../../extension/llm/run.js').then((m) => m.runVoice(a)); },
    route: async (c) => { calls.push(c); return { ok: true }; },
  });
  assert.deepEqual(seen, [1, 1, 1]);
  assert.deepEqual(calls, []);
  assert.equal(last(port).error, 'invalid_output');
});

test('handleVoice: tabs.query failure means no tab context, not a crash', async () => {
  const port = mkPort();
  await handleVoice(port, { id: 'v1', text: 'x' }, { chromeApi: { storage: chromeWith(settings()).storage, tabs: { query: async () => { throw new Error('x'); } } }, makeProvider: fakeProvider([reply('Hi.')]), route: async () => ({ ok: true }) });
  assert.equal(last(port).ok, true);
});
