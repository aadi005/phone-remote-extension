import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSSE } from '../../extension/llm/sse.js';

const streamOf = (chunks) =>
  new ReadableStream({
    start(c) {
      for (const x of chunks) c.enqueue(typeof x === 'string' ? new TextEncoder().encode(x) : x);
      c.close();
    },
  });
const collect = async (chunks) => {
  const out = [];
  for await (const d of parseSSE(streamOf(chunks))) out.push(d);
  return out;
};

test('splits events and handles chunks cut mid-line', async () => {
  assert.deepEqual(await collect(['data: {"a"', ':1}\n\nda', 'ta: two\n\n']), ['{"a":1}', 'two']);
});

test('CRLF, including CR and LF split across chunks', async () => {
  assert.deepEqual(await collect(['data: a\r\n\r\ndata: b\r', '\n\r', '\n']), ['a', 'b']);
});

test('multi-line data joined with newline; comments and other fields ignored', async () => {
  assert.deepEqual(await collect([': ping\n', 'event: x\nid: 1\ndata: l1\ndata: l2\n\n']), ['l1\nl2']);
});

test('final event without trailing blank line is flushed', async () => {
  assert.deepEqual(await collect(['data: last']), ['last']);
});

test('multi-byte char split across chunks', async () => {
  const b = new TextEncoder().encode('data: é\n\n');
  assert.deepEqual(await collect([b.slice(0, 7), b.slice(7)]), ['é']);
});

test('empty stream yields nothing; blank events skipped', async () => {
  assert.deepEqual(await collect([]), []);
  assert.deepEqual(await collect(['\n\n: c\n\n']), []);
});
