import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanVoiceSettings } from '../../extension/options/settings.js';

const KEY = ['fake', 'value', 'abcdef'].join('-'); // fake
const ok = (i) => cleanVoiceSettings(i);

test('valid settings are trimmed; empty model omitted', () => {
  const r = ok({ provider: 'gemini', geminiKey: `  ${KEY} `, openrouterKey: '', model: '  ' });
  assert.deepEqual(r, { ok: true, value: { provider: 'gemini', geminiKey: KEY, openrouterKey: '' } });
  assert.equal(ok({ provider: 'openrouter', model: ' a/b:c-1.2 ' }).value.model, 'a/b:c-1.2');
});
test('non-objects and unknown providers are rejected', () => {
  for (const i of [null, undefined, 'x', 5, [], { provider: 'openai' }, {}, { provider: 'toString' }]) assert.equal(ok(i).ok, false);
});
test('non-string keys and model are rejected', () => {
  for (const bad of [5, null, {}, ['a'], true]) {
    assert.equal(ok({ provider: 'gemini', geminiKey: bad }).ok, false);
    assert.equal(ok({ provider: 'gemini', openrouterKey: bad }).ok, false);
    assert.equal(ok({ provider: 'gemini', model: bad }).ok, false);
  }
});
test('key charset and length caps', () => {
  for (const k of ['short', 'has space inside!', 'a'.repeat(257), 'key\nwith-newline-1234', '<script>alert(1)</script>']) {
    assert.equal(ok({ provider: 'gemini', geminiKey: k }).ok, false, k);
  }
  assert.equal(ok({ provider: 'gemini', geminiKey: 'a'.repeat(256) }).ok, true);
});
test('model charset and length caps; error never echoes a key', () => {
  assert.equal(ok({ provider: 'gemini', model: 'a'.repeat(101) }).ok, false);
  assert.equal(ok({ provider: 'gemini', model: 'bad model' }).ok, false);
  const r = ok({ provider: 'gemini', geminiKey: `${KEY} bad` });
  assert.equal(r.ok, false);
  assert.ok(!r.error.includes(KEY));
});
