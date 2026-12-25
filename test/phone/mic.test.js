// phone/mic.js API: every createMic() shares one gate, so two tabs never run two recognizers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMic, CLOSING } from '../../phone/mic.js';

test('a second mic waits while the first one is live', () => {
  const made = [];
  globalThis.window = { SpeechRecognition: class { constructor() { made.push(this); } start() {} abort() {} addEventListener() {} } };
  const seen = [];
  const cb = { onLog() {}, onStart() {}, onListen: () => true, onWait: (m) => seen.push(m), onCancel: () => seen.push('cancel') };
  const a = createMic(cb);
  const b = createMic(cb);
  a.start();
  b.start();
  b.cancel(); // not listening: does nothing
  assert.deepEqual(seen, [CLOSING]);
  assert.equal(made.length, 1);
  a.cancel();
  assert.deepEqual(seen, [CLOSING, 'cancel']);
});
