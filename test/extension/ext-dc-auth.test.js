import test from 'node:test';
import assert from 'node:assert/strict';
import { createDcAuth } from '../../extension/offscreen/dc-auth.js';
import { newSession } from '../../extension/shared/pairing.js';
import { encode } from '../../extension/shared/protocol.js';

// Wire two auth instances together through in-memory ordered pipes.
function pair(kHost, kPhone, room, opts = {}) {
  const res = { host: null, phone: null };
  const q = []; // delivery queue keeps ordering and lets us interleave
  let host, phone;
  const mk = (role, key, other) => createDcAuth({
    k: key, room, role,
    send: (s) => q.push(() => other().handle(s)),
    onOk: () => { res[role] = 'ok'; }, onFail: (r) => { res[role] = r; },
    ...opts,
  });
  host = mk('host', kHost, () => phone);
  phone = mk('phone', kPhone, () => host);
  const run = async () => {
    while (q.length) { q.shift()(); await host.idle(); await phone.idle(); }
  };
  return { host, phone, res, run };
}

test('both sides authenticate with the same k', async () => {
  const { room, k } = newSession();
  const p = pair(k, k, room);
  p.host.start(); p.phone.start();
  await p.run();
  assert.deepEqual(p.res, { host: 'ok', phone: 'ok' });
});

test('a different k fails on both sides', async () => {
  const { room, k } = newSession();
  const p = pair(k, newSession().k, room);
  p.host.start(); p.phone.start();
  await p.run();
  assert.equal(p.res.host, 'bad_proof');
  assert.equal(p.res.phone, 'bad_proof');
});

test('non-auth messages are not consumed; a proof before any auth is rejected', async () => {
  const { room, k } = newSession();
  const sent = [];
  let failed = null;
  const a = createDcAuth({ k, room, role: 'host', send: (s) => sent.push(s), onOk() {}, onFail: (r) => { failed = r; } });
  a.start();
  assert.equal(a.handle(encode('cmd', { action: 'media.toggle', args: {} }, '1')), false);
  assert.equal(a.handle('garbage'), false);
  // a proof before the peer's auth is a protocol error
  a.handle(encode('proof', { mac: 'A'.repeat(43) }));
  await a.idle();
  assert.equal(failed, 'unexpected_proof');
});

test('times out after 5 s via injected timers', async () => {
  const { room, k } = newSession();
  let fire = null, delay = null, failed = null;
  const a = createDcAuth({
    k, room, role: 'host', send() {}, onOk() {}, onFail: (r) => { failed = r; },
    setTimer: (fn, ms) => { fire = fn; delay = ms; return 1; }, clearTimer() {},
  });
  a.start();
  assert.equal(delay, 5000);
  fire();
  assert.equal(failed, 'timeout');
  assert.equal(a.handle(encode('auth', { nonce: 'A'.repeat(22) })), false, 'ignored after completion');
});
