import test from 'node:test';
import assert from 'node:assert/strict';
import { CLOSE, MAX_MSGS_PER_SOCKET, MSG_WINDOW_MS, ROOM_TTL_MS, clientMsg } from '../../shared/signal.js';
import {
  alarmTime, bucketTake, decideJoin, isOriginAllowed, nextMsgCount, otherRole, planMessage,
} from '../src/room-logic.js';

const T1 = 'a'.repeat(43);
const T2 = 'b'.repeat(43);
const MAC = 'm'.repeat(43);

test('host claims an empty room', () => {
  const d = decideJoin('host', T1, { host: null, phone: null });
  assert.equal(d.kind, 'admit');
  assert.equal(d.replace, false);
  assert.equal(d.peerJoinedToSelf, false);
});

test('host with same token replaces; different token is bad_token', () => {
  const same = decideJoin('host', T1, { host: { token: T1 }, phone: null });
  assert.deepEqual([same.kind, same.replace], ['admit', true]);
  const diff = decideJoin('host', T2, { host: { token: T1 }, phone: null });
  assert.deepEqual(diff, { kind: 'reject', code: CLOSE.BAD_TOKEN, error: 'bad_token' });
});

test('replacing host with a waiting phone tells the new host to offer', () => {
  const d = decideJoin('host', T1, { host: { token: T1 }, phone: { token: T1 } });
  assert.equal(d.peerJoinedToSelf, true);
});

test('phone without host is host_absent (4004)', () => {
  assert.deepEqual(decideJoin('phone', T1, { host: null, phone: null }),
    { kind: 'reject', code: CLOSE.HOST_ABSENT, error: 'host_absent' });
});

test('phone with wrong token is bad_token (4001)', () => {
  const d = decideJoin('phone', T2, { host: { token: T1 }, phone: null });
  assert.deepEqual([d.kind, d.code], ['reject', CLOSE.BAD_TOKEN]);
});

test('phone joins, notifies host; existing phone is replaced', () => {
  const d = decideJoin('phone', T1, { host: { token: T1 }, phone: null });
  assert.deepEqual([d.kind, d.replace, d.joinedToSelf, d.peerJoinedToHost], ['admit', false, true, true]);
  const r = decideJoin('phone', T1, { host: { token: T1 }, phone: { token: T1 } });
  assert.equal(r.replace, true);
});

test('unknown role is rejected', () => {
  assert.equal(decideJoin('x', T1, {}).kind, 'reject');
});

test('message cap: 40 ok, 41st not', () => {
  let c = 0;
  for (let i = 1; i <= MAX_MSGS_PER_SOCKET; i++) {
    const r = nextMsgCount(c);
    assert.equal(r.ok, true);
    c = r.count;
  }
  assert.equal(nextMsgCount(c).ok, false);
  assert.equal(nextMsgCount(undefined).count, 1);
});

test('planMessage relays valid frames to the other role unchanged', () => {
  const raw = clientMsg.offer('v=0', MAC);
  assert.deepEqual(planMessage(raw, 'host', true), { action: 'relay', raw, to: 'phone' });
  assert.deepEqual(planMessage(clientMsg.bye(), 'phone', true), { action: 'relay', raw: clientMsg.bye(), to: 'host' });
});

test('planMessage errors on invalid, oversize, absent peer', () => {
  assert.deepEqual(planMessage('nope', 'host', true), { action: 'error', code: 'bad_message' });
  assert.deepEqual(planMessage(clientMsg.offer('x'.repeat(13000), MAC), 'host', true), { action: 'error', code: 'too_large' });
  assert.deepEqual(planMessage(clientMsg.bye(), 'phone', false), { action: 'error', code: 'host_absent' });
  assert.deepEqual(planMessage(clientMsg.bye(), 'host', false), { action: 'drop' });
  assert.deepEqual(planMessage(new ArrayBuffer(2), 'host', true), { action: 'error', code: 'bad_message' });
});

test('alarm is 15 minutes after the join', () => {
  assert.equal(alarmTime(1000), 1000 + ROOM_TTL_MS);
  assert.equal(ROOM_TTL_MS, 900000);
  assert.equal(otherRole('host'), 'phone');
});

test('origin allow-list', () => {
  const env = { ALLOWED_ORIGINS: 'https://p.example, http://localhost:8787', ALLOWED_EXTENSION_IDS: 'a'.repeat(32) };
  assert.equal(isOriginAllowed('https://p.example', env), true);
  assert.equal(isOriginAllowed('http://localhost:8787', env), true);
  assert.equal(isOriginAllowed('https://evil.example', env), false);
  assert.equal(isOriginAllowed('chrome-extension://' + 'a'.repeat(32), env), true);
  assert.equal(isOriginAllowed('chrome-extension://' + 'b'.repeat(32), env), false);
  assert.equal(isOriginAllowed(null, env), false);
  assert.equal(isOriginAllowed('null', env), false);
  assert.equal(isOriginAllowed('chrome-extension://' + 'b'.repeat(32), { ALLOWED_EXTENSION_IDS: '*' }), true);
  assert.equal(isOriginAllowed('chrome-extension://bad', { ALLOWED_EXTENSION_IDS: '*' }), false);
  assert.equal(isOriginAllowed('https://p.example', { ALLOWED_ORIGINS: '' }), false);
  assert.equal(isOriginAllowed('chrome-extension://' + 'a'.repeat(32), { ALLOWED_EXTENSION_IDS: '' }), false);
});

test('bucketTake limits per key per window', () => {
  const m = new Map();
  const o = { limit: 3, periodMs: 1000 };
  assert.deepEqual([1, 2, 3, 4].map(() => bucketTake(m, 'ip', 0, o)), [true, true, true, false]);
  assert.equal(bucketTake(m, 'other', 0, o), true);
  assert.equal(bucketTake(m, 'ip', 1000, o), true);
});

test('message cap is per time window: a long-lived socket is not killed by a lifetime cap', () => {
  let c = 0; let w; let now = 1000;
  for (let i = 1; i <= MAX_MSGS_PER_SOCKET; i++) { const r = nextMsgCount(c, now, w ?? now); c = r.count; w = r.winStart; assert.equal(r.ok, true); }
  assert.equal(nextMsgCount(c, now + 1000, w).ok, false); // burst inside the window
  const later = nextMsgCount(c, now + MSG_WINDOW_MS, w); // the window ended
  assert.deepEqual(later, { ok: true, count: 1, winStart: now + MSG_WINDOW_MS });
  // 10 phone retries (4 frames each) spread over 10 minutes never hit the cap
  c = 0; w = 0;
  for (let t = 0; t < 600000; t += 6000) for (let i = 0; i < 4; i++) { const r = nextMsgCount(c, t, w); assert.equal(r.ok, true); c = r.count; w = r.winStart; }
});

test('host squatting: with no host but a phone present, a host with another token is rejected', () => {
  const bad = decideJoin('host', T2, { host: null, phone: { token: T1 } });
  assert.deepEqual(bad, { kind: 'reject', code: CLOSE.BAD_TOKEN, error: 'bad_token' });
  const ok = decideJoin('host', T1, { host: null, phone: { token: T1 } });
  assert.equal(ok.kind, 'admit');
  assert.equal(ok.peerJoinedToSelf, true);
  assert.equal(decideJoin('host', T2, { host: null, phone: null }).kind, 'admit'); // first host claims an empty room
});
