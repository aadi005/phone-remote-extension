// rtc-host with a fake RTCPeerConnection and the signaling client with a fake WebSocket.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHost } from '../../extension/offscreen/rtc-host.js';
import { createSignaling } from '../../extension/offscreen/signaling-client.js';
import { CLOSE } from '../../extension/shared/signal.js';

class FakePC {
  constructor(cfg) { FakePC.last = this; this.cfg = cfg; this.iceGatheringState = 'new'; this.iceConnectionState = 'new'; this.l = {}; this.dc = null; }
  createDataChannel(label, opts) { this.dc = { label, opts, readyState: 'connecting', sent: [], send(x) { this.sent.push(x); }, close() { this.readyState = 'closed'; } }; return this.dc; }
  async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' }; }
  async setLocalDescription(d) { this.localDescription = { type: d.type, sdp: d.sdp + 'a=candidate:1 1 udp 1 1.1.1.1 1 typ host\r\n' }; }
  async setRemoteDescription(d) { this.remote = d; }
  addEventListener(n, f) { this.l[n] = f; }
  removeEventListener(n) { delete this.l[n]; }
  close() { this.closedFlag = true; }
  async getStats() { return new Map(); }
}

test('rtc-host: creates ordered "remote" channel and respects the 3 s gathering cap', async () => {
  const states = [];
  const h = createHost({ iceServers: [{ urls: 'stun:x' }], onState: (e) => states.push(e), onMessage() {}, gatherCapMs: 30, RTCPeerConnectionImpl: FakePC });
  const pc = FakePC.last;
  assert.equal(pc.dc.label, 'remote');
  assert.equal(pc.dc.opts.ordered, true);
  const t0 = Date.now();
  const sdp = await h.offer(); // gathering never completes: the cap must release us
  assert.ok(Date.now() - t0 >= 25 && Date.now() - t0 < 1000);
  assert.match(sdp, /typ host/);
  await h.acceptAnswer('v=0\r\nans');
  assert.equal(pc.remote.type, 'answer');
  assert.equal(h.send({ a: 1 }), false, 'not open yet');
  pc.dc.readyState = 'open'; pc.dc.onopen();
  assert.equal(h.send('{"a":1}'), true);
  assert.equal(pc.dc.sent[0], '{"a":1}');
  pc.iceConnectionState = 'failed'; pc.oniceconnectionstatechange();
  assert.deepEqual(states.map((s) => s.kind), ['dc-open', 'ice']);
  h.close();
  pc.dc.onclose?.();
  assert.equal(states.length, 2, 'no events after close');
  assert.ok(pc.closedFlag);
});

test('rtc-host: offer resolves as soon as gathering completes', async () => {
  const h = createHost({ iceServers: [], onState() {}, onMessage() {}, gatherCapMs: 60000, RTCPeerConnectionImpl: FakePC });
  const pc = FakePC.last;
  const p = h.offer();
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
  pc.iceGatheringState = 'complete'; pc.l.icegatheringstatechange();
  await p;
  h.close();
});

class FakeWS {
  static all = [];
  constructor(url) { this.url = url; this.readyState = 0; this.sent = []; FakeWS.all.push(this); }
  send(s) { this.sent.push(s); }
  close(code) { this.readyState = 3; this.onclose?.({ code }); }
  open() { this.readyState = 1; this.onopen(); }
  drop(code) { this.readyState = 3; this.onclose({ code }); }
}

test('signaling-client: URL, backoff reconnect, ping, and fatal close codes', async () => {
  const jobs = [];
  const status = [], msgs = [];
  const s = createSignaling({
    url: 'ws://localhost:8787/', room: 'R'.repeat(22), token: 'T'.repeat(43),
    onMessage: (m) => msgs.push(m), onStatus: (a, i) => status.push([a, i?.code, i?.delay]),
    WebSocketImpl: FakeWS, setTimer: (fn, ms) => { jobs.push({ fn, ms }); return jobs.length; }, clearTimer() {},
  });
  const ws = FakeWS.all[0];
  assert.equal(ws.url, `ws://localhost:8787/ws?room=${'R'.repeat(22)}&role=host&token=${'T'.repeat(43)}`);
  ws.open();
  assert.equal(jobs.at(-1).ms, 30000, 'host ping interval');
  jobs.at(-1).fn();
  assert.equal(ws.sent[0], 'ping');
  ws.onmessage({ data: 'pong' });
  ws.onmessage({ data: JSON.stringify({ t: 'peer-joined' }) });
  ws.onmessage({ data: '{"t":"nope"}' });
  assert.deepEqual(msgs, [{ t: 'peer-joined' }]);
  ws.drop(1006);
  const retry = jobs.at(-1);
  assert.equal(retry.ms, 1000);
  retry.fn();
  FakeWS.all[1].drop(1006);
  assert.equal(jobs.at(-1).ms, 2000);
  jobs.at(-1).fn();
  FakeWS.all[2].drop(CLOSE.BAD_TOKEN);
  assert.equal(status.at(-1)[0], 'fatal');
  assert.equal(FakeWS.all.length, 3, 'no reconnect after a fatal code');
});

test('signaling-client: close() stops reconnects', async () => {
  const jobs = [];
  FakeWS.all = [];
  const s = createSignaling({ url: 'ws://x', room: 'r', token: 't', onMessage() {}, onStatus() {}, WebSocketImpl: FakeWS, setTimer: (fn) => { jobs.push(fn); return 1; }, clearTimer() {} });
  FakeWS.all[0].open();
  s.close();
  assert.equal(FakeWS.all[0].readyState, 3);
  jobs.forEach((f) => f());
  assert.equal(FakeWS.all.length, 1);
});
