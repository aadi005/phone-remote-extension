import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGemini, GEMINI_DEFAULT_MODEL } from '../../extension/llm/gemini.js';
import { createOpenRouter, OPENROUTER_DEFAULT_MODEL } from '../../extension/llm/openrouter.js';
import { PRICES } from '../../extension/llm/prices.js';

const KEY = 'test-key';
const schema = { type: 'object', properties: { x: { type: 'string' } } };
const args = (extra = {}) => ({ system: 'sys', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }], schema, ...extra });

const fakeFetch = (chunks, init = {}) => {
  const fn = async (url, opts) => {
    fn.calls.push({ url, opts });
    const enc = new TextEncoder();
    return new Response(new ReadableStream({ start: (c) => (chunks.forEach((x) => c.enqueue(enc.encode(x))), c.close()) }), init);
  };
  fn.calls = [];
  return fn;
};
const drain = async (it) => Array.fromAsync(it);

const gem = (o) => createGemini({ apiKey: KEY, model: 'm', ...o });
const orr = (o) => createOpenRouter({ apiKey: KEY, model: 'm', ...o });
const gchunk = (text, usage, finishReason = 'STOP') =>
  `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason }], ...(usage && { usageMetadata: usage }) })}\r\n\r\n`;

test('gemini: request shape, key only in header', async () => {
  const f = fakeFetch([gchunk('{}')]);
  await drain(gem({ fetchImpl: f }).stream(args()));
  const { url, opts } = f.calls[0];
  assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/m:streamGenerateContent?alt=sse');
  assert.ok(!url.includes(KEY));
  assert.equal(opts.headers['x-goog-api-key'], KEY);
  const b = JSON.parse(opts.body);
  assert.deepEqual(b.systemInstruction, { parts: [{ text: 'sys' }] });
  assert.deepEqual(b.contents.map((c) => c.role), ['user', 'model']);
  assert.deepEqual(b.generationConfig, { responseMimeType: 'application/json', responseJsonSchema: schema });
});

test('gemini: deltas split mid-line, last usage wins, done once', async () => {
  const full = gchunk('{"a"', null, undefined) + gchunk(':1}', { promptTokenCount: 5, candidatesTokenCount: 7, thoughtsTokenCount: 2 });
  const f = fakeFetch([full.slice(0, 30), full.slice(30, 120), full.slice(120)]);
  const ev = await drain(gem({ fetchImpl: f }).stream(args()));
  assert.deepEqual(ev, [
    { type: 'delta', text: '{"a"' },
    { type: 'delta', text: ':1}' },
    { type: 'done', usage: { inputTokens: 5, outputTokens: 9 } },
  ]);
});

test('gemini: usage defaults to 0', async () => {
  const ev = await drain(gem({ fetchImpl: fakeFetch([gchunk('x')]) }).stream(args()));
  assert.deepEqual(ev.at(-1), { type: 'done', usage: { inputTokens: 0, outputTokens: 0 } });
});

test('gemini: HTTP error has status, no key', async () => {
  const f = fakeFetch([`bad key ${KEY}`], { status: 403 });
  await assert.rejects(drain(gem({ fetchImpl: f }).stream(args())), (e) => e.status === 403 && !e.message.includes(KEY) && e.message.includes('403'));
});

test('gemini: in-stream error, empty stream, malformed JSON throw', async () => {
  const err = fakeFetch([`data: ${JSON.stringify({ error: { message: `boom ${KEY}` } })}\n\n`]);
  await assert.rejects(drain(gem({ fetchImpl: err }).stream(args())), (e) => /boom/.test(e.message) && !e.message.includes(KEY));
  await assert.rejects(drain(gem({ fetchImpl: fakeFetch([]) }).stream(args())), /without data/);
  await assert.rejects(drain(gem({ fetchImpl: fakeFetch(['data: {nope\n\n']) }).stream(args())));
});

test('gemini: network error propagates, signal passed to fetch', async () => {
  const ac = new AbortController();
  const f = fakeFetch([gchunk('x')]);
  await drain(gem({ fetchImpl: f }).stream(args({ signal: ac.signal })));
  assert.equal(f.calls[0].opts.signal, ac.signal);
  const down = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(drain(gem({ fetchImpl: down }).stream(args())), /fetch failed/);
});

const ochunk = (o) => `data: ${JSON.stringify(o)}\n\n`;

test('openrouter: request shape', async () => {
  const f = fakeFetch([ochunk({ choices: [{ delta: { content: 'a' } }] }), 'data: [DONE]\n\n']);
  await drain(orr({ fetchImpl: f }).stream(args()));
  const { url, opts } = f.calls[0];
  assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(opts.headers.authorization, `Bearer ${KEY}`);
  const b = JSON.parse(opts.body);
  assert.deepEqual(b.messages.map((m) => m.role), ['system', 'user', 'assistant']);
  assert.equal(b.stream, true);
  assert.equal(b.temperature, 0);
  assert.deepEqual(b.response_format, { type: 'json_schema', json_schema: { name: 'voice_commands', strict: true, schema } });
  assert.deepEqual(b.provider, { require_parameters: true });
});

test('openrouter: deltas, comments, usage chunk, stops at [DONE]', async () => {
  const text = [
    ': OPENROUTER PROCESSING\n\n',
    ochunk({ choices: [{ delta: { content: '{"a"' } }] }),
    ochunk({ choices: [{ delta: { content: ':1}' } }] }),
    ochunk({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 11, completion_tokens: 4 } }),
    'data: [DONE]\n\n',
    ochunk({ choices: [{ delta: { content: 'ignored' } }] }),
  ].join('');
  const f = fakeFetch([text.slice(0, 17), text.slice(17, 90), text.slice(90)]);
  const ev = await drain(orr({ fetchImpl: f }).stream(args()));
  assert.deepEqual(ev, [
    { type: 'delta', text: '{"a"' },
    { type: 'delta', text: ':1}' },
    { type: 'done', usage: { inputTokens: 11, outputTokens: 4 } },
  ]);
});

test('openrouter: HTTP error, in-stream error, empty stream, only [DONE]', async () => {
  const http = fakeFetch([`{"error":"bad ${KEY}"}`], { status: 429 });
  await assert.rejects(drain(orr({ fetchImpl: http }).stream(args())), (e) => e.status === 429 && !e.message.includes(KEY));
  const err = fakeFetch([ochunk({ error: { message: `upstream ${KEY}` }, choices: [{ finish_reason: 'error' }] })]);
  await assert.rejects(drain(orr({ fetchImpl: err }).stream(args())), (e) => /upstream/.test(e.message) && !e.message.includes(KEY));
  await assert.rejects(drain(orr({ fetchImpl: fakeFetch([]) }).stream(args())), /without data/);
  await assert.rejects(drain(orr({ fetchImpl: fakeFetch(['data: [DONE]\n\n']) }).stream(args())), /without data/);
});

test('openrouter: signal passed to fetch', async () => {
  const ac = new AbortController();
  const f = fakeFetch([ochunk({ choices: [{ delta: { content: 'a' } }] }), 'data: [DONE]\n\n']);
  await drain(orr({ fetchImpl: f }).stream(args({ signal: ac.signal })));
  assert.equal(f.calls[0].opts.signal, ac.signal);
});

test('constructors reject bad args', () => {
  for (const make of [createGemini, createOpenRouter]) {
    for (const bad of [{}, { apiKey: '', model: 'm' }, { apiKey: 1, model: 'm' }, { apiKey: 'k' }, { apiKey: 'k', model: '' }, { apiKey: 'k', model: 5 }]) {
      assert.throws(() => make(bad));
    }
    assert.throws(() => make());
  }
});

test('defaults and prices line up', () => {
  assert.ok(PRICES[GEMINI_DEFAULT_MODEL].source.startsWith('https://'));
  assert.ok(PRICES[OPENROUTER_DEFAULT_MODEL]);
});

test('openrouter: usage.cost passes through as costUsd; absent otherwise', async () => {
  const chunks = (usage) => [ochunk({ choices: [{ delta: { content: 'a' } }], usage }), 'data: [DONE]\n\n'];
  const withCost = await drain(orr({ fetchImpl: fakeFetch(chunks({ prompt_tokens: 2, completion_tokens: 3, cost: 0.0001 })) }).stream(args()));
  assert.deepEqual(withCost.at(-1).usage, { inputTokens: 2, outputTokens: 3, costUsd: 0.0001 });
  const without = await drain(orr({ fetchImpl: fakeFetch(chunks({ prompt_tokens: 2, completion_tokens: 3 })) }).stream(args()));
  assert.ok(!('costUsd' in without.at(-1).usage));
});

test('null response body throws a clear error', async () => {
  const nobody = async () => ({ ok: true, status: 200, body: null });
  await assert.rejects(drain(gem({ fetchImpl: nobody }).stream(args())), /empty response body/);
  await assert.rejects(drain(orr({ fetchImpl: nobody }).stream(args())), /empty response body/);
});

test('key straddling the 300-char truncation point is still redacted', async () => {
  const body = 'a'.repeat(297) + KEY + 'tail';
  for (const make of [gem, orr]) {
    await assert.rejects(drain(make({ fetchImpl: fakeFetch([body], { status: 500 }) }).stream(args())), (e) => e.status === 500 && !e.message.includes('tes'));
  }
});

test('stream ending early is an error: no [DONE], bad finishReason', async () => {
  const noDone = fakeFetch([ochunk({ choices: [{ delta: { content: 'a' } }] })]);
  await assert.rejects(drain(orr({ fetchImpl: noDone }).stream(args())), /before \[DONE\]/);
  for (const reason of ['MAX_TOKENS', 'SAFETY']) {
    await assert.rejects(drain(gem({ fetchImpl: fakeFetch([gchunk('x', null, reason)]) }).stream(args())), new RegExp(reason));
  }
  const none = `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'x' }] } }] })}\n\n`;
  await assert.rejects(drain(gem({ fetchImpl: fakeFetch([none]) }).stream(args())), /finishReason none/);
});

test('bad SSE chunk is wrapped; numeric in-stream error code becomes status', async () => {
  await assert.rejects(drain(gem({ fetchImpl: fakeFetch(['data: {nope\n\n']) }).stream(args())), /gemini: bad SSE chunk/);
  await assert.rejects(drain(orr({ fetchImpl: fakeFetch(['data: {nope\n\n']) }).stream(args())), /openrouter: bad SSE chunk/);
  const err = fakeFetch([ochunk({ error: { message: 'rate', code: 429 } })]);
  await assert.rejects(drain(orr({ fetchImpl: err }).stream(args())), (e) => e.status === 429);
  const str = fakeFetch([ochunk({ error: { message: 'x', code: 'weird' } })]);
  await assert.rejects(drain(orr({ fetchImpl: str }).stream(args())), (e) => e.status === undefined);
});

test('aborting mid-read rejects', async () => {
  for (const make of [gem, orr]) {
    const ac = new AbortController();
    const f = async (url, opts) =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(': hi\n\n'));
            opts.signal.addEventListener('abort', () => c.error(opts.signal.reason));
          },
        }),
      );
    const it = make({ fetchImpl: f }).stream(args({ signal: ac.signal }));
    const p = drain(it);
    setTimeout(() => ac.abort(new Error('aborted')), 10);
    await assert.rejects(p, /aborted/);
  }
});
