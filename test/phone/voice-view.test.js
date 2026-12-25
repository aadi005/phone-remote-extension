import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { actionLabel, resultModel, resultError } from '../../phone/voice-logic.js';
import { encode, decode } from '../../shared/protocol.js';
import { VOICE_ACTIONS } from '../../extension/llm/schema.js';

test('actionLabel: known actions get a short label, unknown names pass through', () => {
  assert.equal(actionLabel('media.seekBy'), 'Skip');
  assert.equal(actionLabel('nope.x'), 'nope.x');
  assert.equal(actionLabel('toString'), 'toString');
});

test('every voice-runnable action has a label different from its raw name', () => {
  for (const a of VOICE_ACTIONS) assert.notEqual(actionLabel(a), a, a);
  assert.equal(actionLabel('tab.activate'), 'Switch tab');
});

test('resultModel: ok result lists ran commands, no error', () => {
  const m = resultModel({ ok: true, ran: [{ action: 'media.pause', ok: true }, { action: 'zzz', ok: false }] });
  assert.deepEqual(m, { rows: [{ label: 'Pause', ok: true }, { label: 'zzz', ok: false }], error: null });
});

test('resultModel: error code maps through errorText', () => {
  assert.match(resultModel({ ok: false, error: 'busy' }).error, /Still working/);
  assert.match(resultModel({ ok: false, error: 'bad_text' }).error, /1 and 500/);
});

test('resultModel: ok:false without error shows the failed command', () => {
  const m = resultModel({ ok: false, ran: [{ action: 'media.play', ok: true }, { action: 'media.next', ok: false, error: 'no_media' }] });
  assert.equal(m.error, 'Next: no video or audio found.');
  assert.equal(resultModel({ ok: false, ran: [{ action: 'media.next', ok: false }] }).error, 'Next: it failed.');
});

test('resultModel: garbage input still gives a model', () => {
  for (const x of [undefined, null, 5, {}, { ok: false, ran: 'x' }]) {
    const m = resultModel(x);
    assert.deepEqual(m.rows, []);
    assert.ok(m.error);
  }
});

test('sw precaches voice.js and voice-logic.js; headers allow only same-origin mic', () => {
  const sw = readFileSync(new URL('../../phone/sw.js', import.meta.url), 'utf8');
  assert.match(sw, /'\/voice\.js'/);
  assert.match(sw, /'\/voice-logic\.js'/);
  const h = readFileSync(new URL('../../phone/_headers', import.meta.url), 'utf8');
  assert.match(h, /microphone=\(self\)/);
  assert.match(readFileSync(new URL('../../phone/index.html', import.meta.url), 'utf8'), /src="voice\.js"/);
});

test('resultError: each branch', () => {
  assert.equal(resultError({ ok: true, ran: [] }), null);
  assert.match(resultError({ ok: false, error: 'timeout' }), /too long/i);
  assert.match(resultError({ ok: true, error: 'busy' }), /Still working/); // an error code always wins
  assert.equal(resultError({ ok: false, ran: [{ action: 'media.play', ok: true }, { action: 'key.text', ok: false, error: 'no_focused_field' }] }), 'Type text: no text field is focused.');
  assert.equal(resultError({ ok: false, ran: [{ action: 'x.y', ok: false, error: 'weird' }] }), 'x.y: it failed.');
  assert.match(resultError({ ok: false, ran: [{ action: 'media.play', ok: true }] }), /went wrong/);
  assert.match(resultError(undefined), /went wrong/);
});

test('voice.js never writes HTML; CSP line unchanged', () => {
  const js = readFileSync(new URL('../../phone/voice.js', import.meta.url), 'utf8');
  assert.doesNotMatch(js, /innerHTML|insertAdjacentHTML|outerHTML|document\.write/);
  const csp = readFileSync(new URL('../../phone/_headers', import.meta.url), 'utf8').split('\n').find((l) => l.includes('Content-Security-Policy'));
  assert.equal(csp.trim(), "Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; manifest-src 'self'; worker-src 'self'; connect-src 'self' wss://phone-remote-signal.phone-remote-extension.workers.dev ws://localhost:8787; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'");
});

test('nav actions have labels', () => {
  assert.deepEqual(['nav.back', 'nav.forward', 'nav.reload'].map(actionLabel), ['Back', 'Forward', 'Reload']);
});

test('a failed Back/Forward says there is nothing to go to, through the wire', () => {
  for (const [action, way] of [['nav.back', 'back'], ['nav.forward', 'forward']]) {
    const sent = { ok: false, ran: [{ action, ok: false, error: 'unsupported', info: 'no_history' }] };
    const d = decode(encode('voice-result', sent, '1'));
    assert.equal(resultError(d.msg.payload), `Nothing to go ${way} to.`);
  }
  const bad = { ok: false, ran: [{ action: 'nav.back', ok: false, info: 'x'.repeat(9) }] };
  assert.equal(decode(encode('voice-result', bad, '1')).ok, false);
});

test('the phone explains a covered item (app.js runs on load, so its text is checked in the source)', () => {
  const app = readFileSync(new URL('../../phone/app.js', import.meta.url), 'utf8');
  assert.match(app, /ack\.info === 'covered'\) return 'That item is hidden behind a popup or drawer\.';/);
});
