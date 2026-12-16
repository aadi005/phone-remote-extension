import test from 'node:test';
import assert from 'node:assert/strict';
import { runVoice } from '../../extension/llm/run.js';
import { SYSTEM_PROMPT, EXAMPLES, retryMessages } from '../../extension/llm/prompt.js';
import { VOICE_ACTIONS, MAX_RAW_CHARS, validateVoiceReply } from '../../extension/llm/schema.js';

const GOOD = '{"reply":"Paused.","commands":[{"action":"media.pause","args":{}}]}';
// attempts: array of arrays of chunks, or an Error to throw.
function fake(attempts, usage = { inputTokens: 10, outputTokens: 5 }) {
  const calls = [];
  return {
    calls,
    async *stream(req) {
      calls.push(req);
      const a = attempts[calls.length - 1];
      if (a instanceof Error) throw a;
      for (const t of a) yield { type: 'delta', text: t };
      yield { type: 'done', usage };
    },
  };
}
const clock = (...ts) => () => ts.shift();

test('valid first try streams deltas and sums usage', async () => {
  const p = fake([[GOOD.slice(0, 20), GOOD.slice(20)]]);
  const seen = [];
  const r = await runVoice({ text: '  pause  ', provider: p, onDelta: (t, a) => seen.push([t, a]) });
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 1);
  assert.deepEqual(r.commands, [{ action: 'media.pause', args: {} }]);
  assert.deepEqual(seen, [[GOOD.slice(0, 20), 1], [GOOD.slice(20), 1]]);
  assert.deepEqual(r.raw, [GOOD]);
  assert.deepEqual(r.usage, { inputTokens: 10, outputTokens: 5 });
  assert.equal(p.calls[0].messages[0].content, 'pause');
  assert.equal(p.calls[0].schema.type, 'object');
  assert.ok(p.calls[0].system.length > 100);
  assert.equal(r.error, undefined);
  assert.equal(r.errorKind, undefined);
});

test('retry path: invalid then valid', async () => {
  const p = fake([['{"reply":"x"}'], [GOOD]]);
  const seen = [];
  const r = await runVoice({ text: 'pause', provider: p, onDelta: (t, a) => seen.push(a) });
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 2);
  assert.deepEqual(seen, [1, 2]);
  assert.deepEqual(r.usage, { inputTokens: 20, outputTokens: 10 });
  assert.equal(r.raw.length, 2);
  const m = p.calls[1].messages;
  assert.deepEqual(m.map((x) => x.role), ['user', 'assistant', 'user']);
  assert.equal(m[1].content, '{"reply":"x"}');
  assert.match(m[2].content, /"commands" must be an array/);
});

test('invalid twice: ok false, exactly two provider calls', async () => {
  const p = fake([['nope'], ['{"reply":1,"commands":[]}']]);
  const r = await runVoice({ text: 'pause', provider: p });
  assert.equal(r.ok, false);
  assert.equal(r.attempts, 2);
  assert.equal(p.calls.length, 2);
  assert.equal(r.errorKind, 'invalid');
  assert.match(r.error, /"reply" must be a string/);
  assert.deepEqual(r.commands, []);
});

test('provider throw is not retried and keys are redacted', async () => {
  const e = new Error('HTTP 403 for https://x/y?key=' + 'AIza' + 'FAKEFAKEFAKE1234 and Bearer ' + 'sk-' + 'fakefake12345678');
  e.status = 403;
  const p = fake([e, [GOOD]]);
  const r = await runVoice({ text: 'pause', provider: p });
  assert.equal(r.ok, false);
  assert.equal(r.attempts, 1);
  assert.equal(p.calls.length, 1);
  assert.equal(r.errorKind, 'provider');
  assert.match(r.error, /HTTP 403/);
  assert.doesNotMatch(r.error, /FAKEFAKE|fakefake/);
});

test('bad input never calls the provider', async () => {
  for (const text of [undefined, null, 5, '', '   ', 'a'.repeat(501)]) {
    const p = fake([[GOOD]]);
    const r = await runVoice({ text, provider: p });
    assert.equal(r.ok, false, String(text));
    assert.equal(r.errorKind, 'input');
    assert.match(r.error, /1\.\.500/);
    assert.equal(r.attempts, 0);
    assert.equal(p.calls.length, 0);
  }
  assert.equal((await runVoice({ text: 'a'.repeat(500), provider: fake([[GOOD]]) })).ok, true);
});

test('missing provider is an error result', async () => {
  const m = await runVoice({ text: 'hi' });
  assert.match(m.error, /provider/);
  assert.equal(m.errorKind, 'provider');
  assert.match((await runVoice({ text: 'hi', provider: {} })).error, /provider/);
  assert.equal((await runVoice()).ok, false);
});

test('timings use the injected clock', async () => {
  // t0=100, first delta at 130, finish at 180
  const r = await runVoice({ text: 'pause', provider: fake([[GOOD]]), now: clock(100, 130, 180) });
  assert.deepEqual(r.timings, { firstTokenMs: 30, totalMs: 80 });
});

test('no deltas: firstTokenMs stays null', async () => {
  const r = await runVoice({ text: 'pause', provider: fake([[], []]), now: clock(0, 10, 20) });
  assert.equal(r.ok, false);
  assert.equal(r.timings.firstTokenMs, null);
});

test('signal is passed to the provider', async () => {
  const ac = new AbortController();
  const p = fake([[GOOD]]);
  await runVoice({ text: 'pause', provider: p, signal: ac.signal });
  assert.equal(p.calls[0].signal, ac.signal);
});

test('prompt mentions every voice action', () => {
  for (const a of VOICE_ACTIONS) assert.ok(SYSTEM_PROMPT.includes(a), a);
});

test('retryMessages appends bad output and error without mutating', () => {
  const m = [{ role: 'user', content: 'pause' }];
  const r = retryMessages(m, '{bad', 'not valid JSON');
  assert.equal(m.length, 1);
  assert.deepEqual(r.slice(0, 2), [m[0], { role: 'assistant', content: '{bad' }]);
  assert.equal(r[2].role, 'user');
  assert.match(r[2].content, /not valid JSON/);
  assert.match(r[2].content, /JSON only/);
});

test('every prompt example validates and uses the all-args null shape', () => {
  for (const e of EXAMPLES) {
    const v = validateVoiceReply(e.output, [407]);
    assert.equal(v.ok, true, e.input);
    for (const c of JSON.parse(e.output).commands) assert.equal(Object.keys(c.args).length, 11);
  }
  assert.match(SYSTEM_PROMPT, /null/);
});

test('stream is cut off past MAX_RAW_CHARS and retried once', async () => {
  let pulled = 0;
  const calls = [];
  const p = {
    async *stream(req) {
      calls.push(req);
      if (calls.length === 2) { yield { type: 'delta', text: GOOD }; yield { type: 'done', usage: {} }; return; }
      for (let i = 0; i < 100; i++) { pulled++; yield { type: 'delta', text: 'x'.repeat(1000) }; }
    },
  };
  const r = await runVoice({ text: 'pause', provider: p });
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 2);
  assert.ok(pulled <= Math.ceil(MAX_RAW_CHARS / 1000) + 1, `pulled ${pulled}`);
  assert.match(calls[1].messages[2].content, /output too long/);
});

test('costUsd is summed only when finite', async () => {
  const p = fake([['nope'], [GOOD]], { inputTokens: 1, outputTokens: 1, costUsd: 0.25 });
  assert.equal((await runVoice({ text: 'pause', provider: p })).usage.costUsd, 0.5);
  const q = fake([[GOOD]], { inputTokens: 1, outputTokens: 1, costUsd: 'x' });
  assert.equal('costUsd' in (await runVoice({ text: 'pause', provider: q })).usage, false);
});

test('aborted signal skips the retry', async () => {
  const ac = new AbortController();
  const p = fake([['nope'], [GOOD]]);
  p.stream = (orig => async function* (req) { ac.abort(); yield* orig(req); })(p.stream.bind(p));
  const r = await runVoice({ text: 'pause', provider: p, signal: ac.signal });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'aborted');
  assert.equal(r.errorKind, 'aborted');
  assert.equal(r.attempts, 1);
});

test('throwing onDelta returns an error result', async () => {
  const r = await runVoice({ text: 'pause', provider: fake([[GOOD]]), onDelta: () => { throw new Error('boom'); } });
  assert.deepEqual([r.ok, r.error, r.errorKind], [false, 'boom', 'provider']);
});

const TABS = [{ id: 11, title: 'Home - YouTube', site: 'www.youtube.com' }, { id: 12, title: 'Inbox', site: 'mail.google.com' }];
const ACT = (id) => `{"reply":"Switching.","commands":[{"action":"tab.activate","args":{"id":${id}}}]}`;

test('tabs are listed in the user message; none means the plain text', async () => {
  const p = fake([[GOOD], [GOOD]]);
  await runVoice({ text: 'open youtube', provider: p, tabs: TABS });
  assert.equal(p.calls[0].messages[0].content, 'open youtube\n\nOpen tabs:\n[11] "Home - YouTube" · www.youtube.com\n[12] "Inbox" · mail.google.com');
  await runVoice({ text: 'pause', provider: p });
  assert.equal(p.calls[1].messages[0].content, 'pause');
});

test('tab.activate with a listed id passes; unlisted id is retried with the error, then fixed', async () => {
  const p = fake([[ACT(99)], [ACT(12)]]);
  const r = await runVoice({ text: 'email', provider: p, tabs: TABS });
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 2);
  assert.deepEqual(r.commands, [{ action: 'tab.activate', args: { id: 12 } }]);
  assert.match(p.calls[1].messages.at(-1).content, /id 99 is not in the open tabs list/);
});

test('tab.activate without tabs is invalid after the retry', async () => {
  const r = await runVoice({ text: 'email', provider: fake([[ACT(12)], [ACT(12)]]) });
  assert.equal(r.ok, false);
  assert.equal(r.errorKind, 'invalid');
});

test('prompt documents tab.activate and the no-match rule', () => {
  assert.match(SYSTEM_PROMPT, /tab\.activate: id/);
  assert.match(SYSTEM_PROMPT, /no tab matches/);
});

test('real Gemini client: request carries hostname-only tabs and an id arg in the schema', async () => {
  const { createGemini } = await import('../../extension/llm/gemini.js');
  let body;
  const fetchImpl = async (url, init) => {
    body = init.body;
    return new Response(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: GOOD }] }, finishReason: 'STOP' }] })}\n\n`, { status: 200 });
  };
  const r = await runVoice({ text: 'open mail', tabs: TABS, provider: createGemini({ apiKey: 'fakefakefakefake1', model: 'm', fetchImpl }) });
  assert.equal(r.ok, true);
  assert.ok(body.includes('Open tabs:') && body.includes('mail.google.com'));
  assert.ok(!body.includes('https://') && !body.includes('/mail/u/'));
  assert.ok(JSON.parse(body).generationConfig.responseJsonSchema.properties.commands.items.properties.args.properties.id);
});
