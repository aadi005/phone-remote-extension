import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ROOM_RE, TOKEN_RE, CLOSE, MAX_SDP_CHARS, MAX_FRAME_BYTES, MAX_MSGS_PER_SOCKET,
  validateClientMsg, validateServerMsg, validateConnectParams, serverMsg, clientMsg, RELAYED_TYPES,
} from '../../shared/signal.js';

const MAC = 'A'.repeat(43);
const ok = (o) => validateClientMsg(typeof o === 'string' ? o : JSON.stringify(o));

test('constants match the plan', () => {
  assert.deepEqual({ ...CLOSE }, { BAD_REQUEST: 4000, BAD_TOKEN: 4001, HOST_ABSENT: 4004, EXPIRED: 4008, REPLACED: 4009, RATE_LIMITED: 4029 });
  assert.equal(MAX_SDP_CHARS, 12000);
  assert.equal(MAX_FRAME_BYTES, 16384);
  assert.equal(MAX_MSGS_PER_SOCKET, 40);
});

test('room/token regexes', () => {
  assert.ok(ROOM_RE.test('a'.repeat(22)));
  assert.ok(!ROOM_RE.test('a'.repeat(21)));
  assert.ok(!ROOM_RE.test('a'.repeat(21) + '+'));
  assert.ok(TOKEN_RE.test('A_-'.repeat(14) + 'A'));
  assert.ok(!TOKEN_RE.test('a'.repeat(44)));
});

test('valid client messages pass and round trip with builders', () => {
  assert.equal(ok({ t: 'offer', sdp: 'v=0', mac: MAC }).ok, true);
  assert.equal(ok(clientMsg.answer('v=0', MAC)).ok, true);
  assert.equal(ok(clientMsg.p2pFailed('timeout')).ok, true);
  assert.equal(ok(clientMsg.p2pFailed('ice_failed')).ok, true);
  assert.equal(ok(clientMsg.bye()).ok, true);
  assert.deepEqual(ok(clientMsg.offer('s', MAC)).msg, { t: 'offer', sdp: 's', mac: MAC });
  assert.deepEqual(RELAYED_TYPES, ['offer', 'answer', 'p2p-failed', 'bye']);
});

test('oversize messages are rejected', () => {
  assert.deepEqual(ok({ t: 'offer', sdp: 'x'.repeat(MAX_SDP_CHARS + 1), mac: MAC }), { ok: false, code: 'too_large' });
  assert.equal(ok({ t: 'offer', sdp: 'x'.repeat(MAX_SDP_CHARS), mac: MAC }).ok, true);
  assert.deepEqual(ok('x'.repeat(MAX_FRAME_BYTES + 1)), { ok: false, code: 'too_large' });
  // multi-byte chars: under the char limit but over the byte limit
  assert.deepEqual(ok('"' + '€'.repeat(6000) + '"'), { ok: false, code: 'too_large' });
});

test('unknown / malformed messages are rejected', () => {
  const badOnes = [
    '', 'not json', 'null', '[]', '1', '"offer"', '{}', '{"t":5}', '{"t":"evil"}', '{"t":"joined"}',
    { t: 'offer' }, { t: 'offer', sdp: '', mac: MAC }, { t: 'offer', sdp: 'v=0' },
    { t: 'offer', sdp: 'v=0', mac: 'short' }, { t: 'offer', sdp: 5, mac: MAC },
    { t: 'offer', sdp: 'v=0', mac: MAC, extra: 1 },
    { t: 'p2p-failed' }, { t: 'p2p-failed', reason: 'because' }, { t: 'bye', x: 1 },
  ];
  for (const b of badOnes) assert.deepEqual(ok(b), { ok: false, code: 'bad_message' }, JSON.stringify(b));
  assert.deepEqual(validateClientMsg(undefined), { ok: false, code: 'bad_message' });
  assert.deepEqual(validateClientMsg(new Uint8Array(3)), { ok: false, code: 'bad_message' });
  assert.deepEqual(validateClientMsg({ t: 'bye' }), { ok: false, code: 'bad_message' });
});

test('validateConnectParams', () => {
  const room = 'r'.repeat(22);
  const token = 't'.repeat(43);
  assert.equal(validateConnectParams({ room, role: 'host', token }).ok, true);
  assert.equal(validateConnectParams({ room, role: 'phone', token }).ok, true);
  assert.equal(validateConnectParams({ room, role: 'admin', token }).ok, false);
  assert.equal(validateConnectParams({ room: 'x', role: 'host', token }).ok, false);
  assert.equal(validateConnectParams({ room, role: 'host', token: 'x' }).ok, false);
  assert.equal(validateConnectParams({ room, role: 'host' }).ok, false);
  assert.equal(validateConnectParams().ok, false);
});

test('server messages validate', () => {
  for (const m of [serverMsg.joined(), serverMsg.peerJoined(), serverMsg.peerLeft(), serverMsg.error('host_absent'), serverMsg.error('bad_message')]) {
    assert.equal(validateServerMsg(m).ok, true, m);
  }
  assert.equal(validateServerMsg(serverMsg.error('nope')).ok, false);
  assert.equal(validateServerMsg('{"t":"joined","x":1}').ok, false);
  assert.equal(validateServerMsg('{"t":"zzz"}').ok, false);
  assert.equal(validateServerMsg(clientMsg.offer('v=0', MAC)).ok, true);
  assert.equal(validateServerMsg(5).ok, false);
});
