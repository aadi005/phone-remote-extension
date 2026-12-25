import test from 'node:test';
import assert from 'node:assert/strict';
import { runAgent, LIMITS } from '../../extension/agent/loop.js';
import { overloaded } from '../../extension/background/voice.js';
import { SYSTEM_PROMPT } from '../../extension/agent/prompt.js';

const say = (text) => ({ text, calls: [] });
const use = (...names) => ({ text: '', calls: names.map((name, i) => ({ id: `${name}${i}`, name, args: {} })), raw: ['raw'] });
// Scripted provider: each entry is a turn or an Error; the last one repeats. seen = the history of every call.
function fake(script, label = 'Gemini') {
  const f = { label, seen: [], signals: [] };
  f.chat = async ({ messages, signal }) => {
    assert.ok(signal instanceof AbortSignal, 'chat without a signal');
    f.seen.push(messages); f.signals.push(signal);
    const t = script[Math.min(f.seen.length - 1, script.length - 1)];
    if (t instanceof Error) throw t;
    return typeof t === 'function' ? t({ signal }) : t;
  };
  return f;
}
// Timers that only fire by hand; the 1.5 s retry wait fires at once.
function clock() {
  const c = { pending: new Map(), waits: [] };
  c.setTimeout = (fn, ms) => { const id = Symbol(); c.waits.push(ms); c.pending.set(id, [fn, ms]); if (ms === LIMITS.retryMs) queueMicrotask(fn); return id; };
  c.clearTimeout = (id) => c.pending.delete(id);
  c.fire = (ms) => { for (const [fn, at] of c.pending.values()) if (at === ms) fn(); };
  return c;
}
function run(providers, o = {}) {
  const steps = [], ran = [];
  const done = runAgent({ providers, system: 's', goal: async () => 'G', tools: [], overloaded, onStep: (s) => steps.push(s),
    validate: (name) => (name === 'bad' ? 'bad call' : null), execute: async (name) => { ran.push(name); return { ok: true, name }; }, timers: clock(), ...o });
  return { steps, ran, done };
}
const results = (provider) => provider.seen.at(-1).filter((m) => m.role === 'tool').map((m) => m.result.error ?? 'ok');

test('final answer in one turn', async () => {
  const p = fake([say(' Done. ')]);
  const r = run([p]);
  assert.deepEqual(await r.done, { ok: true, reply: 'Done.', steps: 1 });
  assert.deepEqual(r.steps, [{ n: 1, kind: 'final', text: 'Done.' }]);
  assert.deepEqual(p.seen, [[{ role: 'user', text: 'G' }]]);
});

test('three-step chain: every call carries the whole history', async () => {
  const p = fake([use('a'), use('b', 'c'), say('ok')]);
  const r = run([p]);
  assert.equal((await r.done).ok, true);
  const turn = (t) => ({ role: 'assistant', text: '', calls: t.calls, raw: t.raw });
  const res = (name, i) => ({ role: 'tool', callId: `${name}${i}`, name, result: { ok: true, name } });
  const h1 = [{ role: 'user', text: 'G' }], h2 = [...h1, turn(use('a')), res('a', 0)];
  assert.deepEqual(p.seen, [h1, h2, [...h2, turn(use('b', 'c')), res('b', 0), res('c', 1)]]);
  assert.deepEqual(r.steps.map((s) => s.kind), ['model', 'call', 'result', 'model', 'call', 'result', 'call', 'result', 'final']);
  assert.deepEqual(r.steps.map((s) => s.n), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('invalid calls go back as results; three in a row end the run', async () => {
  const argsError = { calls: [{ id: 'x', name: 'a', argsError: 'not JSON' }] };
  const p = fake([use('bad'), argsError, use('bad', 'a')]);
  const r = run([p]);
  assert.equal((await r.done).error, 'invalid_output');
  assert.deepEqual(results(p), ['bad call', 'Invalid arguments for a: not JSON.']);
  assert.deepEqual(r.ran, []);
  // a valid call resets the streak; a nameless (malformed) call is not echoed back
  const nameless = { calls: [{ id: 'y', name: '', argsError: 'malformed' }], raw: [] };
  const q = fake([use('bad', 'bad', 'a'), nameless, say('ok')]);
  assert.equal((await run([q]).done).ok, true);
  assert.deepEqual(q.seen[2].map((m) => m.role), ['user', 'assistant', 'tool', 'tool', 'tool', 'assistant', 'user']);
  assert.ok(q.seen[2].every((m) => !m.calls?.some((c) => !c.name)));
  assert.equal((await run([fake([nameless])]).done).error, 'invalid_output');
});

test('limits: 5 calls per turn, 50 per run, 25 LLM calls, 180 s, 30 s per chat', async () => {
  assert.deepEqual([LIMITS.llmCalls, LIMITS.callsPerTurn, LIMITS.toolCalls, LIMITS.runMs, LIMITS.chatMs], [25, 5, 50, 180_000, 30_000]);
  const p = fake([use('a', 'b', 'c', 'd', 'e', 'f'), say('ok')]);
  const r = run([p]);
  await r.done;
  assert.deepEqual(r.ran, ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(results(p), ['ok', 'ok', 'ok', 'ok', 'ok', 'Only 5 tool calls per turn; this one was skipped.']);
  assert.equal(r.steps.filter((s) => s.kind === 'result').at(-1).result.error, results(p).at(-1));
  const q = fake([use('a', 'b', 'c', 'd', 'e')]);
  let executed = 0;
  const s = run([q], { execute: async (name, args, { emit }) => { executed++; emit({ kind: 'confirm' }); return { ok: true }; } });
  const out = await s.done;
  assert.equal(out.error, 'max_steps');
  assert.equal(q.seen.length, 25);
  assert.equal(executed, 50);
  assert.match(results(q).at(-1), /^All 50 tool calls/);
  assert.match(s.steps.filter((x) => x.kind === 'result').at(-1).text, /^All 50 tool calls/);
  assert.equal(s.steps.at(-1).kind, 'error');
});

test('empty reply is invalid; a provider failure posts no provider text', async () => {
  assert.equal((await run([fake([say(' ')])]).done).error, 'invalid_output');
  const r = run([fake([new Error('gemini: HTTP 400 secret detail')])]);
  assert.equal((await r.done).error, 'provider_error');
  assert.doesNotMatch(JSON.stringify(r.steps), /secret/);
});

test('stop: during a chat, during a tool, and before the run', async () => {
  for (const where of ['chat', 'tool']) {
    const stop = new AbortController();
    const hang = () => { queueMicrotask(() => stop.abort()); return new Promise(() => {}); };
    const p = fake([where === 'chat' ? hang : use('a')]);
    const r = run([p], { signal: stop.signal, ...(where === 'tool' && { execute: hang }) });
    assert.equal((await r.done).error, 'stopped', where);
    assert.equal(p.signals[0].aborted, true);
    assert.equal(p.seen.length, 1);
  }
  const p = fake([say('ok')]);
  assert.equal((await run([p], { signal: AbortSignal.abort() }).done).error, 'stopped');
  assert.equal(p.seen.length, 0);
});

test('timeouts: the 180 s run timer, and a 30 s chat abort', async () => {
  const timers = clock();
  const p = fake([() => { queueMicrotask(() => timers.fire(LIMITS.runMs)); return new Promise(() => {}); }]);
  assert.equal((await run([p], { timers }).done).error, 'timeout');
  assert.ok(timers.waits.includes(180_000));
  assert.equal(p.signals[0].aborted, true);
  assert.equal(timers.pending.size, 0);
  const late = Object.assign(new Error('slow'), { name: 'TimeoutError' });
  assert.equal((await run([fake([late])]).done).error, 'timeout');
});

test('overload: retry once, then the other provider for the rest of the run', async () => {
  const busy = new Error('gemini: HTTP 503 high demand');
  const a = fake([busy]), b = fake([use('a'), say('ok')], 'DeepSeek'), timers = clock();
  assert.equal((await run([a, b], { timers }).done).reply, '(via DeepSeek) ok');
  assert.deepEqual([a.seen.length, b.seen.length, timers.waits.filter((ms) => ms === 1500).length], [2, 2, 1]);
  assert.deepEqual(a.seen[1], b.seen[0]);
  const once = fake([busy, say('ok')]);
  assert.equal((await run([once]).done).reply, 'ok');
  const alone = fake([busy]);
  assert.equal((await run([alone]).done).error, 'rate_limited');
  assert.equal(alone.seen.length, 2);
});

test('execute gets the model turn number', async () => {
  const turns = [];
  await run([fake([use('a', 'b'), use('c'), say('ok')])], { execute: async (n, a, { turn }) => { turns.push(turn); return { ok: true }; } }).done;
  assert.deepEqual(turns, [1, 1, 2]);
});

test('the system prompt plans multi-part goals', () => {
  for (const s of [/parts in order/, /result lists the new page's items/, /never list the same page twice/, /"my profile" on GitHub/, /does not exist/, /summary .* of what was done/]) assert.match(SYSTEM_PROMPT, s);
});

test('the final page is appended to the reply; a failing lookup leaves the reply as it is', async () => {
  for (const [where, want] of [[async () => ' (Now on: A — a.test/b)', 'Done. (Now on: A — a.test/b)'], [async () => { throw new Error('gone'); }, 'Done.']]) {
    const steps = [];
    const r = await runAgent({ providers: [fake([say('Done.')])], system: '', goal: () => 'g', tools: [], overloaded, where, onStep: (x) => steps.push(x) });
    assert.deepEqual([r.ok, r.reply, steps.at(-1).text], [true, want, want]);
  }
});
