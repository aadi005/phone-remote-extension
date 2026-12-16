import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReplyStream } from '../../extension/llm/reply-stream.js';

const run = (chunks) => { const r = createReplyStream(); return chunks.map((c) => r.feed(c)); };
const all = (chunks) => run(chunks).join('');
const split = (s, n) => s.match(new RegExp(`[^]{1,${n}}`, 'g'));

test('plain reply, one chunk and char by char', () => {
  const j = '{"reply":"Going back 30 seconds.","commands":[{"action":"media.seekBy","args":{"seconds":-30}}]}';
  assert.equal(all([j]), 'Going back 30 seconds.');
  assert.equal(all(split(j, 1)), 'Going back 30 seconds.');
});
test('deltas are incremental and never repeat', () => {
  assert.deepEqual(run(['{"rep', 'ly": "He', 'llo', ' there"', ',"commands":[]}']), ['', 'He', 'llo', ' there', '']);
});
test('escapes, including split across chunks', () => {
  const j = '{"reply":"a\\"b\\\\c\\nd\\u00e9\\u263a e","commands":[]}';
  const want = 'a"b\\c\ndé☺ e';
  assert.equal(all([j]), want);
  for (const n of [1, 2, 3, 5]) assert.equal(all(split(j, n)), want);
});
test('surrogate pair from \\u escapes is emitted together', () => {
  const j = '{"reply":"x\\ud83d\\ude00y","commands":[]}';
  const parts = run(split(j, 1));
  assert.equal(parts.join(''), 'x\u{1F600}y');
  for (const p of parts) assert.ok(!/[\ud800-\udbff]$/.test(p));
});
test('stops at closing quote; later strings and keys ignored', () => {
  const r = createReplyStream();
  assert.equal(r.feed('{"reply":"hi","commands":[{"action":"x","args":{"reply":"no"}}],"reply":"again"}'), 'hi');
  assert.equal(r.feed('{"reply":"more"}'), '');
});
test('reply after commands; nested "reply" key and value text are not mistaken', () => {
  const j = '{"commands":[{"action":"key.type","args":{"text":"reply","reply":"nope"}}],"reply":"real"}';
  assert.equal(all(split(j, 4)), 'real');
});
test('non-string reply value yields nothing', () => {
  assert.equal(all(['{"reply":null,"commands":[]}']), '');
  assert.equal(all(['not json at all', '']), '');
});
test('caps at 200 characters', () => {
  const j = `{"reply":"${'a'.repeat(300)}","commands":[]}`;
  assert.equal(all(split(j, 7)).length, 200);
});
test('reset starts over; non-string chunk ignored', () => {
  const r = createReplyStream();
  assert.equal(r.feed('{"reply":"one"}'), 'one');
  r.reset();
  assert.equal(r.feed(null), '');
  assert.equal(r.feed('{"reply":"two"}'), 'two');
});

test('raw emoji at the end of the reply streams fully', () => {
  assert.equal(all(['{"reply":"hi \u{1F600}","commands":[]}']), 'hi \u{1F600}');
  assert.equal(run(['{"reply":"a\u{1F600}', '"}']).join('|'), 'a\u{1F600}|');
});
test('escaped surrogate pair straddling the cap never emits a lone surrogate', () => {
  for (const pad of [197, 198, 199]) {
    const out = all([`{"reply":"${'a'.repeat(pad)}\\ud83d\\ude00zzz","commands":[]}`]);
    assert.ok(out.length <= 200 && !/[\ud800-\udbff]$/.test(out) && !/^[^\ud800-\udbff]*[\udc00-\udfff]/.test(out), String(pad));
  }
});
