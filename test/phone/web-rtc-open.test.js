// Regression: Chrome delivers the remote DataChannel already 'open' via ondatachannel and then still fires
// an 'open' event. The phone must report dc-open once, or DataChannel auth runs twice (auth_bad_proof).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPhonePeer } from '../../phone/rtc.js';

test('createPhonePeer emits dc-open once when the channel is already open and onopen fires later', () => {
  let pc;
  class FakePC { constructor() { pc = this; } close() {} }
  const events = [];
  createPhonePeer({
    iceServers: [], gatherCapMs: 10, RTCPeerConnectionImpl: FakePC,
    onState: (ev) => events.push(ev.kind), onMessage: () => {},
  });
  const channel = { readyState: 'open', send() {}, close() {} };
  pc.ondatachannel({ channel });
  channel.onopen?.();
  assert.deepEqual(events.filter((k) => k === 'dc-open'), ['dc-open']);
});
