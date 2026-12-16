import test from 'node:test';
import assert from 'node:assert/strict';
import { VOICE_ACTIONS, VOICE_SCHEMA, validateVoiceReply } from '../../extension/llm/schema.js';

const reply = (commands, r = 'ok') => JSON.stringify({ reply: r, commands });
const errOf = (s) => {
  const v = validateVoiceReply(s);
  assert.equal(v.ok, false);
  return v.error;
};

test('VOICE_ACTIONS excludes tab.activate, tab.list, scroll.by, scroll.fling', () => {
  for (const a of ['tab.activate', 'tab.list', 'scroll.by', 'scroll.fling']) assert.ok(!VOICE_ACTIONS.includes(a));
  assert.ok(VOICE_ACTIONS.includes('media.seekBy') && VOICE_ACTIONS.includes('zoom.set'));
});

test('VOICE_SCHEMA is strict-compatible: all props required, no extras', () => {
  const args = VOICE_SCHEMA.properties.commands.items.properties.args;
  assert.deepEqual(args.required.sort(), Object.keys(args.properties).sort());
  assert.equal(args.additionalProperties, false);
  assert.deepEqual(VOICE_SCHEMA.required, ['reply', 'commands']);
  assert.equal(VOICE_SCHEMA.properties.commands.maxItems, 5);
  assert.equal(VOICE_SCHEMA.properties.reply.maxLength, 200);
});

test('valid reply normalizes args and drops nulls', () => {
  const nulls = { seconds: -30, value: null, delta: null, dir: null, rate: null, to: null, text: null, key: null, count: null, factor: null };
  const v = validateVoiceReply(reply([{ action: 'media.seekBy', args: nulls }, { action: 'media.pause', args: {} }, { action: 'key.special', args: { key: 'Enter' } }], 'Done'));
  assert.deepEqual(v, {
    ok: true, reply: 'Done',
    commands: [{ action: 'media.seekBy', args: { seconds: -30 } }, { action: 'media.pause', args: {} }, { action: 'key.special', args: { key: 'Enter', count: 1 } }],
  });
});

test('empty commands and missing args are fine', () => {
  assert.deepEqual(validateVoiceReply(reply([], 'Not sure.')), { ok: true, reply: 'Not sure.', commands: [] });
  assert.equal(validateVoiceReply(reply([{ action: 'media.play' }])).ok, true);
});

test('invalid JSON and non-object outputs', () => {
  assert.match(errOf('{nope'), /not valid JSON/);
  assert.match(errOf(''), /empty/);
  assert.match(errOf(null), /empty/);
  assert.match(errOf('[]'), /JSON object/);
  assert.match(errOf('"hi"'), /JSON object/);
});

test('top-level shape errors', () => {
  assert.match(errOf(JSON.stringify({ reply: 'x', commands: [], extra: 1 })), /unexpected top-level key\(s\): extra/);
  assert.match(errOf(JSON.stringify({ commands: [] })), /"reply" must be a string/);
  assert.match(errOf(JSON.stringify({ reply: 'x' })), /"commands" must be an array/);
  assert.match(errOf(JSON.stringify({ reply: 'x'.repeat(201), commands: [] })), /201 chars/);
  const six = Array.from({ length: 6 }, () => ({ action: 'media.play', args: {} }));
  assert.match(errOf(reply(six)), /6 items; the limit is 5/);
});

test('command-level errors name the index', () => {
  assert.match(errOf(reply(['x'])), /commands\[0\] must be an object/);
  assert.match(errOf(reply([{ action: 'media.play', args: {}, why: 1 }])), /commands\[0\] has unexpected key\(s\): why/);
  assert.match(errOf(reply([{ action: 'media.play' }, { action: 'tab.list', args: {} }])), /commands\[1\]\.action "tab.list" is not an allowed action/);
  assert.match(errOf(reply([{ action: 7, args: {} }])), /commands\[0\]\.action 7/);
  assert.match(errOf(reply([{ action: 'media.play', args: [] }])), /commands\[0\]\.args must be an object/);
  assert.match(errOf(reply([{ action: 'media.play', args: 'x' }])), /args must be an object/);
});

test('validateCmd failures report action, index and code', () => {
  const e = errOf(reply([{ action: 'media.pause', args: {} }, { action: 'media.seekBy', args: { seconds: 99999 } }]));
  assert.match(e, /commands\[1\] \(media\.seekBy\) failed validation: bad_args/);
  assert.match(errOf(reply([{ action: 'media.volumeSet', args: { value: 2 } }])), /bad_args/);
  assert.match(errOf(reply([{ action: 'key.special', args: { key: 'F5' } }])), /bad_args/);
  assert.match(errOf(reply([{ action: 'scroll.page', args: { to: null } }])), /bad_args/);
});
