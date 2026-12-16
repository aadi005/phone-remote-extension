import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkArgs, parseChunk, postSSE, redact } from '../../extension/llm/http.js';

const KEY = 'test-key';
const run = (res) => Array.fromAsync(postSSE('p', 'http://x', { signal: 1 }, KEY, async () => res));

test('checkArgs rejects empty or non-string apiKey and model', () => {
  checkArgs('p', 'k', 'm');
  for (const [k, m] of [['', 'm'], [1, 'm'], [undefined, 'm'], ['k', ''], ['k', 5], ['k']]) assert.throws(() => checkArgs('p', k, m), /p: /);
});

test('redact replaces every occurrence of the key', () => {
  assert.equal(redact(`a ${KEY} b ${KEY}`, KEY), 'a [redacted] b [redacted]');
});

test('parseChunk parses JSON and wraps failures', () => {
  assert.deepEqual(parseChunk('p', '{"a":1}'), { a: 1 });
  assert.throws(() => parseChunk('p', '{nope'), /p: bad SSE chunk/);
});

test('postSSE passes init through and yields payloads', async () => {
  let seen;
  const fetchImpl = async (url, init) => ((seen = { url, init }), new Response('data: a\n\ndata: b\n\n'));
  assert.deepEqual(await Array.fromAsync(postSSE('p', 'http://x', { signal: 7 }, KEY, fetchImpl)), ['a', 'b']);
  assert.equal(seen.init.method, 'POST');
  assert.equal(seen.init.signal, 7);
});

test('postSSE HTTP error: status, key redacted even when straddling the 300 cut', async () => {
  const body = 'a'.repeat(297) + KEY + 'tail';
  await assert.rejects(run(new Response(body, { status: 500 })), (e) => e.status === 500 && !e.message.includes('tes'));
});

test('postSSE throws a clear error on a null body', async () => {
  await assert.rejects(run({ ok: true, status: 200, body: null }), /empty response body/);
});
