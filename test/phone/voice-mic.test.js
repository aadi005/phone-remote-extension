// Phone mic helpers (voice-logic): transcript from result events, and the one-recognizer-at-a-time gate (iOS).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTranscript, createMicGate, createMicLog, MIC_SETTLE_MS, MIC_CLOSE_MS } from '../../phone/voice-logic.js';

const res = (transcript, isFinal = false) => Object.assign([{ transcript }], { isFinal });

test('transcript: interim shows live; final text wins at the end', () => {
  const t = createTranscript();
  assert.equal(t.add([res('go')], 0), 'go');
  assert.equal(t.add([res('go back')], 0), 'go back');
  assert.equal(t.text, 'go back');
  assert.equal(t.add([res('go back 30', true)], 0), 'go back 30');
  assert.equal(t.text, 'go back 30');
});

test('transcript: iOS never-final then empty interim keeps the last words', () => {
  const t = createTranscript();
  t.add([res('pause the video')], 0);
  assert.equal(t.add([res('')], 0), '');
  assert.equal(t.text, 'pause the video');
});

test('transcript: resultIndex skips results already counted as final', () => {
  const t = createTranscript();
  t.add([res('one ', true)], 0);
  assert.equal(t.add([res('one ', true), res('two')], 1), 'one two');
  assert.equal(t.text, 'one');
});

test('transcript: bad input is skipped, never throws', () => {
  const t = createTranscript();
  for (const [r, i] of [[null, 0], [undefined, undefined], [{}, 0], [[null, [], [{}], [{ transcript: 5 }]], 0], [[res('x')], -3], [[res('y')], 'a']]) {
    assert.equal(typeof t.add(r, i), 'string');
  }
  assert.equal(t.text, 'y');
  assert.equal(createTranscript().text, '');
});

test('gate: first start is allowed; no second start while one is live', () => {
  const g = createMicGate();
  assert.equal(g.canStart(0), true);
  g.started();
  assert.equal(g.phase, 'live');
  assert.equal(g.canStart(1e9), false);
});

test('gate: after an end, wait MIC_SETTLE_MS before the next start', () => {
  const g = createMicGate();
  const tok = g.started();
  g.ended(tok, 100);
  assert.equal(g.canStart(100 + MIC_SETTLE_MS - 1), false);
  assert.equal(g.canStart(100 + MIC_SETTLE_MS), true);
});

test('gate: a cancelled recognizer blocks until its end fires, or MIC_CLOSE_MS if it never does', () => {
  const g = createMicGate();
  const tok = g.started();
  g.closing(tok, 0);
  assert.equal(g.phase, 'closing');
  assert.equal(g.canStart(MIC_CLOSE_MS - 1), false);
  assert.equal(g.canStart(MIC_CLOSE_MS), true);
  g.ended(tok, 50);
  assert.equal(g.canStart(50 + MIC_SETTLE_MS), true);
});

test('gate: a stale end/closing from an older recognizer is ignored', () => {
  const g = createMicGate({ settleMs: 10, closeMs: 20 });
  const old = g.started();
  g.closing(old, 0);
  const cur = g.started(); // language retry starts at once
  g.ended(old, 5);
  g.closing(old, 5);
  assert.equal(g.phase, 'live');
  g.ended(cur, 30);
  g.ended(cur, 99); // a second end does not move the settle time
  assert.equal(g.canStart(40), true);
});

test('micLog: empty before start; start resets; entries are ms from t0', () => {
  const l = createMicLog();
  assert.equal(l.text, '');
  l.add('x', 5);
  assert.equal(l.text, '', 'add before start is ignored');
  l.start(1000, 'lang=en-IN standalone=no');
  l.add('tap', 1000); l.add('start', 1003.4); l.add('result', 1640, 5);
  assert.equal(l.text, 'mic v7 · lang=en-IN standalone=no · tap 0 · start 3 · result:5 640');
  l.start(0, '');
  assert.equal(l.text, 'mic v7');
});

test('micLog: keeps the first max entries then one marker; sanitizes; bad time is ?', () => {
  const l = createMicLog({ max: 2 });
  l.start(0, 'a<b>');
  l.add('a', 1); l.add('b', 2); l.add('c', 3); l.add('d', 4);
  assert.equal(l.text, 'mic v7 · ab · a 1 · b 2 · …');
  l.start(0);
  l.add('<x>y/z' + 'q'.repeat(60), NaN, { toString: () => 'hi!' });
  assert.equal(l.text, `mic v7 · xyz${'q'.repeat(37)}:hi ?`);
  l.start(NaN); l.add('e', 5);
  assert.equal(l.text, 'mic v7 · e ?');
});
