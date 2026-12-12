import test from 'node:test';
import assert from 'node:assert/strict';
import { diff, plan, chunkText } from '../../phone/textdiff.js';
import { MAX_TEXT_CHARS, ACTIONS } from '../../shared/protocol.js';

// Apply a plan to a fake remote field (caret at the end of `prev`) and return the resulting text.
function apply(prev, ops) {
  let chars = Array.from(prev);
  let caret = chars.length;
  for (const { action, args } of ops) {
    if (action === 'key.text') { chars.splice(caret, 0, ...Array.from(args.text)); caret += Array.from(args.text).length; continue; }
    for (let i = 0; i < args.count; i++) {
      if (args.key === 'Backspace' && caret > 0) { chars.splice(caret - 1, 1); caret--; }
      else if (args.key === 'ArrowLeft') caret = Math.max(0, caret - 1);
      else if (args.key === 'ArrowRight') caret = Math.min(chars.length, caret + 1);
    }
  }
  return chars.join('');
}
const check = (prev, next) => assert.equal(apply(prev, plan(prev, next)), next, `${JSON.stringify(prev)} -> ${JSON.stringify(next)}`);

test('empty and unchanged', () => {
  assert.deepEqual(plan('', ''), []);
  assert.deepEqual(plan('abc', 'abc'), []);
  assert.deepEqual(diff('', ''), { prefix: 0, del: 0, ins: '', suffix: 0 });
});

test('append', () => {
  assert.deepEqual(diff('hel', 'hello'), { prefix: 3, del: 0, ins: 'lo', suffix: 0 });
  assert.deepEqual(plan('hel', 'hello'), [{ action: 'key.text', args: { text: 'lo' } }]);
  assert.deepEqual(plan('', 'hi'), [{ action: 'key.text', args: { text: 'hi' } }]);
});

test('delete from the end', () => {
  assert.deepEqual(plan('hello', 'he'), [{ action: 'key.special', args: { key: 'Backspace', count: 3 } }]);
  assert.deepEqual(plan('x', ''), [{ action: 'key.special', args: { key: 'Backspace', count: 1 } }]);
});

test('autocorrect replacement at the end', () => {
  assert.deepEqual(plan('teh', 'the'), [
    { action: 'key.special', args: { key: 'Backspace', count: 2 } }, { action: 'key.text', args: { text: 'he' } },
  ]);
  check('I am hapy', 'I am happy');
});

test('mid-text replace steps over the suffix', () => {
  const ops = plan('hello world', 'hello brave world');
  assert.deepEqual(ops, [
    { action: 'key.special', args: { key: 'ArrowLeft', count: 5 } },
    { action: 'key.text', args: { text: 'brave ' } },
    { action: 'key.special', args: { key: 'ArrowRight', count: 5 } },
  ]);
  check('hello world', 'hello brave world');
  check('hello world', 'help world');
  check('abcdef', 'abXYef');
  check('abc', 'xyz');
});

test('emoji and surrogate pairs count as one code point', () => {
  assert.deepEqual(diff('hi \u{1F600}', 'hi '), { prefix: 3, del: 1, ins: '', suffix: 0 });
  assert.deepEqual(plan('a\u{1F600}', 'a'), [{ action: 'key.special', args: { key: 'Backspace', count: 1 } }]);
  assert.deepEqual(plan('a', 'a\u{1F600}'), [{ action: 'key.text', args: { text: '\u{1F600}' } }]);
  // differing emoji sharing a high surrogate must not be split
  assert.deepEqual(diff('\u{1F600}', '\u{1F601}'), { prefix: 0, del: 1, ins: '\u{1F601}', suffix: 0 });
  check('x\u{1F600}y', 'x\u{1F601}y');
  check('\u{1F600}\u{1F601}', '\u{1F600}');
  for (const op of plan('\u{1F600}', '\u{1F601}\u{1F602}')) if (op.args.text) assert.equal(op.args.text, '\u{1F601}\u{1F602}');
});

test('counts and chunks respect the protocol limits', () => {
  const ops = plan('a'.repeat(120), '');
  assert.deepEqual(ops.map((o) => o.args.count), [50, 50, 20]);
  const text = '\u{1F600}'.repeat(900); // 1800 UTF-16 units
  const chunks = chunkText(text);
  assert.ok(chunks.length >= 2);
  for (const c of chunks) { assert.ok(c.length <= MAX_TEXT_CHARS); assert.ok(!/^[\udc00-\udfff]|[\ud800-\udbff]$/.test(c)); }
  assert.equal(chunks.join(''), text);
  for (const op of plan('', text)) assert.ok(ACTIONS[op.action](op.args));
  for (const op of ops) assert.ok(ACTIONS[op.action](op.args));
});
