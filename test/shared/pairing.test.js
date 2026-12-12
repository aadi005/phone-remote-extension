import test from 'node:test';
import assert from 'node:assert/strict';
import {
  b64u, newSession, newNonce, hmac, joinToken, signSdp, verifySdp,
  dcProof, verifyDcProof, buildPhoneUrl, parseFragment, homeRoom,
} from '../../shared/pairing.js';

const SDP = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 AA:BB\r\n';

test('b64u round trip and strictness', () => {
  for (const n of [0, 1, 2, 3, 16, 32, 255]) {
    const bytes = crypto.getRandomValues(new Uint8Array(n));
    const s = b64u.encode(bytes);
    assert.match(s, /^[A-Za-z0-9_-]*$/);
    assert.deepEqual(b64u.decode(s), bytes);
  }
  assert.equal(b64u.encode(new Uint8Array([251, 255, 254])), '-__-');
  assert.throws(() => b64u.decode('a+b'), TypeError);
  assert.throws(() => b64u.decode('abcde'), TypeError);
  assert.throws(() => b64u.decode(null), TypeError);
});

test('newSession sizes and uniqueness', () => {
  const a = newSession();
  assert.equal(a.room.length, 22);
  assert.equal(a.k.length, 43);
  assert.equal(b64u.decode(a.room).length, 16);
  assert.equal(b64u.decode(a.k).length, 32);
  assert.notEqual(a.k, newSession().k);
  assert.equal(newNonce().length, 22);
});

test('hmac is deterministic (known vector) and 43 chars', async () => {
  const k = b64u.encode(new Uint8Array(32)); // all-zero key
  const m = await hmac(k, 'join', 'room');
  assert.equal(m.length, 43);
  assert.equal(m, await hmac(k, 'join', 'room'));
  const { createHmac } = await import('node:crypto');
  const expect = createHmac('sha256', Buffer.alloc(32)).update('join\nroom').digest('base64url');
  assert.equal(m, expect);
  assert.notEqual(m, await hmac(k, 'join', 'room2'));
});

test('hmac rejects bad k and newline in non-final parts', async () => {
  await assert.rejects(hmac('short', 'x'), TypeError);
  await assert.rejects(hmac(undefined, 'x'), TypeError);
  const { k } = newSession();
  await assert.rejects(hmac(k, 'a\nb', 'c'), TypeError);
  await assert.rejects(hmac(k, 5), TypeError);
  await hmac(k, 'a', 'b\nc'); // final part may contain newlines
});

test('joinToken depends on k and room', async () => {
  const s = newSession();
  const t = await joinToken(s.k, s.room);
  assert.match(t, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(t, await joinToken(s.k, s.room));
  assert.notEqual(t, await joinToken(newSession().k, s.room));
  assert.notEqual(t, await joinToken(s.k, newSession().room));
});

test('SDP sign/verify round trip', async () => {
  const { room, k } = newSession();
  const mac = await signSdp(k, room, 'host', 'offer', SDP);
  assert.equal(await verifySdp(k, room, 'host', 'offer', SDP, mac), true);
});

test('tampered SDP fails verification', async () => {
  const { room, k } = newSession();
  const mac = await signSdp(k, room, 'host', 'offer', SDP);
  assert.equal(await verifySdp(k, room, 'host', 'offer', SDP.replace('AA:BB', 'AA:BC'), mac), false);
  assert.equal(await verifySdp(k, room, 'host', 'offer', SDP + ' ', mac), false);
  assert.equal(await verifySdp(k, room, 'host', 'offer', SDP.slice(0, -1), mac), false);
});

test('SDP verify fails on wrong k, room, role, type', async () => {
  const { room, k } = newSession();
  const mac = await signSdp(k, room, 'host', 'offer', SDP);
  assert.equal(await verifySdp(newSession().k, room, 'host', 'offer', SDP, mac), false);
  assert.equal(await verifySdp(k, newSession().room, 'host', 'offer', SDP, mac), false);
  assert.equal(await verifySdp(k, room, 'phone', 'offer', SDP, mac), false);
  assert.equal(await verifySdp(k, room, 'host', 'answer', SDP, mac), false);
});

test('verifySdp returns false (never throws) on malformed mac or k', async () => {
  const { room, k } = newSession();
  for (const bad of [undefined, null, '', 'short', 'x'.repeat(44), '!'.repeat(43), 42]) {
    assert.equal(await verifySdp(k, room, 'host', 'offer', SDP, bad), false);
  }
  const mac = await signSdp(k, room, 'host', 'offer', SDP);
  assert.equal(await verifySdp('badk', room, 'host', 'offer', SDP, mac), false);
});

test('dcProof round trip, wrong k / nonce / role fail', async () => {
  const { room, k } = newSession();
  const hn = newNonce();
  const pn = newNonce();
  const hostProof = await dcProof(k, room, 'host', hn, pn);
  assert.equal(await verifyDcProof(k, room, 'host', hn, pn, hostProof), true);
  assert.equal(await verifyDcProof(newSession().k, room, 'host', hn, pn, hostProof), false);
  assert.equal(await verifyDcProof(k, room, 'phone', hn, pn, hostProof), false);
  assert.equal(await verifyDcProof(k, room, 'host', pn, hn, hostProof), false); // nonces swapped
  assert.equal(await verifyDcProof(k, room, 'host', hn, newNonce(), hostProof), false);
  assert.equal(await verifyDcProof(k, room, 'host', hn, pn, 'nope'), false);
  // proofs of the two sides differ, so one cannot be reflected as the other
  const phoneProof = await dcProof(k, room, 'phone', pn, hn);
  assert.notEqual(hostProof, phoneProof);
  assert.equal(await verifyDcProof(k, room, 'phone', pn, hn, phoneProof), true);
});

test('buildPhoneUrl / parseFragment round trip', () => {
  const { room, k } = newSession();
  const url = buildPhoneUrl('https://x.pages.dev', room, k);
  assert.equal(url, `https://x.pages.dev/#r=${room}&k=${k}`);
  assert.equal(buildPhoneUrl('https://x.pages.dev/', room, k), url);
  assert.deepEqual(parseFragment(new URL(url).hash), { room, k });
  assert.deepEqual(parseFragment(`r=${room}&k=${k}`), { room, k });
  assert.deepEqual(parseFragment(`#k=${k}&r=${room}&extra=1`), { room, k });
});

test('buildPhoneUrl rejects bad input', () => {
  const { room, k } = newSession();
  assert.throws(() => buildPhoneUrl('javascript:alert(1)', room, k), TypeError);
  assert.throws(() => buildPhoneUrl('https://x.dev/path', room, k), TypeError);
  assert.throws(() => buildPhoneUrl('https://x.dev', 'bad', k), TypeError);
  assert.throws(() => buildPhoneUrl('https://x.dev', room, 'bad'), TypeError);
});

test('parseFragment handles bad input', () => {
  const { room, k } = newSession();
  for (const bad of [
    undefined, null, 42, {}, '', '#', '#r=&k=', `#r=${room}`, `#k=${k}`,
    `#r=${room.slice(1)}&k=${k}`, `#r=${room}&k=${k}x`, `#r=${room}&k=${k.slice(1)}`,
    `#r=${room}!&k=${k}`, `#r=${room}&r=${room}&k=${k}`, `#r=${room}&k=${k}&k=${k}`,
    `#r%3D${room}&k=${k}`, '#' + 'a'.repeat(1000), `#r=${room};k=${k}`,
  ]) {
    assert.equal(parseFragment(bad), null, String(bad).slice(0, 40));
  }
});

test('homeRoom is stable, 22 chars, key-dependent', async () => {
  const { k } = newSession();
  const h = await homeRoom(k);
  assert.match(h, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(h, await homeRoom(k));
  assert.notEqual(h, await homeRoom(newSession().k));
  assert.equal(h, (await hmac(k, 'home')).slice(0, 22));
});
