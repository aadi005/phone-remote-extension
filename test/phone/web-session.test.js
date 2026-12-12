// Phone session behaviour with fakes: retry policy, failure screens, bad token.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSession } from '../../phone/session.js';
import { createDcAuth } from '../../phone/dc-auth.js';
import { resolveConfig } from '../../phone/config.js';
import { newSession, signSdp } from '../../shared/pairing.js';
import { CLOSE } from '../../shared/signal.js';
import { settle, waitFor } from '../helpers/settle-helper.js';

const tick = () => new Promise((r) => setImmediate(r));


function make(opts = {}) {
  const { room, k } = newSession();
  const clock = { now: 0, jobs: [], id: 0 };
  const setTimer = (fn, ms) => { const id = ++clock.id; clock.jobs.push({ id, at: clock.now + ms, fn }); return id; };
  const clearTimer = (id) => { clock.jobs = clock.jobs.filter((j) => j.id !== id); };
  const advance = async (ms) => {
    const end = clock.now + ms;
    for (;;) {
      const j = clock.jobs.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!j) break;
      clock.jobs = clock.jobs.filter((x) => x !== j); clock.now = j.at; j.fn(); await settle();
    }
    clock.now = end;
  };
  const h = { screens: [], sigs: [], delays: [], advance };
  h.session = createSession({
    room, k, config: resolveConfig('localhost'), setTimer, clearTimer, now: () => clock.now,
    onScreen: (s) => { h.screens.push(s); if (s.retryInMs) h.delays.push(s.retryInMs / 1000); },
    onState() {}, createDcAuth,
    createSignaling: (o) => {
      const s = { o, out: [], closed: false, send(m) { this.out.push(JSON.parse(m)); return true; }, close() { this.closed = true; } };
      h.sigs.push(s);
      if (opts.onSig) setImmediate(() => opts.onSig(s, h.sigs.length));
      return s;
    },
    createPeer: opts.createPeer ?? (() => { throw new Error('no peer'); }),
  });
  h.last = () => h.screens.at(-1);
  h.room = room; h.k = k;
  return h;
}

test('bad token (4001) -> "scan a new QR" and no retries', async () => {
  const h = make({ onSig: (s) => s.o.onStatus('closed', { code: CLOSE.BAD_TOKEN }) });
  await h.session.start(); await settle();
  assert.equal(h.last().name, 'bad_pairing');
  await h.advance(60000);
  assert.equal(h.sigs.length, 1);
});

test('host absent (4004): retries at 3,6,12,24,30,30... then "Laptop isn\'t listening" after 10 min; Retry restarts', async () => {
  const h = make({ onSig: (s) => { s.o.onStatus('open'); s.o.onStatus('closed', { code: CLOSE.HOST_ABSENT }); } });
  await h.session.start(); await settle();
  assert.equal(h.last().waiting, 'host_absent');
  await h.advance(11 * 60 * 1000);
  assert.deepEqual(h.delays.slice(0, 7), [3, 6, 12, 24, 30, 30, 30]);
  assert.equal(h.last().name, 'host_absent');
  const n = h.sigs.length;
  assert.ok(n > 15 && n < 30, `attempts: ${n}`);
  await h.advance(5 * 60 * 1000);
  assert.equal(h.sigs.length, n, 'no further attempts after giving up');
  await h.session.retry(); await settle();
  assert.equal(h.sigs.length, n + 1);
});

test('replaced (4009) stops with the replaced screen', async () => {
  const h = make({ onSig: (s) => s.o.onStatus('closed', { code: CLOSE.REPLACED }) });
  await h.session.start(); await settle();
  assert.equal(h.last().name, 'replaced');
});

test('signaling that never opens is retried, then "can\'t reach the pairing service"', async () => {
  const h = make();
  await h.session.start(); await settle();
  await h.advance(12 * 60 * 1000);
  assert.equal(h.last().name, 'signal_down');
});

test('ICE failure shows "couldn\'t connect directly" with diagnostics and reports p2p-failed to the host', async () => {
  let peerO;
  const h = make({
    onSig: (s) => s.o.onStatus('open'),
    createPeer: (o) => {
      peerO = o;
      return {
        async answer() { return 'v=0\r\nPHONE\r\n'; }, send: () => true, close() {},
        async diag() { return { iceState: 'failed', local: { host: 1, srflx: 0, prflx: 0, relay: 0 }, selected: null }; },
      };
    },
  });
  await h.session.start(); await settle();
  const sdp = 'v=0\r\nHOST\r\n';
  h.sigs[0].o.onMessage({ t: 'offer', sdp, mac: await signSdp(h.k, h.room, 'host', 'offer', sdp) });
  await settle();
  await waitFor(() => h.last()?.step === 'direct', 'direct step');
  assert.equal(h.last().step, 'direct');
  assert.equal(h.sigs[0].out[0].t, 'answer');
  peerO.onState({ kind: 'ice', state: 'failed' });
  await settle();
  await waitFor(() => h.last()?.name === 'p2p_failed' && h.last().diag, 'p2p_failed screen with diagnostics');
  assert.equal(h.last().name, 'p2p_failed');
  assert.equal(h.last().reason, 'ice_failed');
  assert.equal(h.last().diag.iceState, 'failed');
  assert.deepEqual(h.sigs[0].out[1], { t: 'p2p-failed', reason: 'ice_failed' });
});

test('no direct connection within 20 s -> "couldn\'t connect directly" (timeout)', async () => {
  const h = make({
    onSig: (s) => s.o.onStatus('open'),
    createPeer: () => ({ async answer() { return 'v=0\r\nPHONE\r\n'; }, send: () => true, close() {}, async diag() { return null; } }),
  });
  await h.session.start(); await settle();
  const sdp = 'v=0\r\nHOST\r\n';
  h.sigs[0].o.onMessage({ t: 'offer', sdp, mac: await signSdp(h.k, h.room, 'host', 'offer', sdp) });
  await settle();
  await h.advance(20000);
  assert.equal(h.last().name, 'p2p_failed');
  assert.equal(h.last().reason, 'timeout');
});

test('host reports p2p-failed -> same screen, marked remote', async () => {
  const h = make({ onSig: (s) => s.o.onStatus('open') });
  await h.session.start(); await settle();
  h.sigs[0].o.onMessage({ t: 'p2p-failed', reason: 'timeout' });
  await settle();
  assert.equal(h.last().name, 'p2p_failed');
  assert.equal(h.last().remote, true);
});

test('an offer with a bad MAC is refused: scan a new QR', async () => {
  const h = make({ onSig: (s) => s.o.onStatus('open') });
  await h.session.start(); await settle();
  h.sigs[0].o.onMessage({ t: 'offer', sdp: 'v=0\r\nX\r\n', mac: 'A'.repeat(43) });
  await settle();
  assert.equal(h.last().name, 'bad_pairing');
});

function peerFactory(log) {
  return (o) => {
    const p = { o, closed: false, send: () => true, close() { p.closed = true; }, async diag() { return null; },
      answer: () => new Promise((res) => { p.resolveAnswer = res; }) };
    log.push(p);
    return p;
  };
}
const offerOf = async (h, sdp) => ({ t: 'offer', sdp, mac: await signSdp(h.k, h.room, 'host', 'offer', sdp) });

test('a second offer invalidates the first one\'s in-flight answer', async () => {
  const peers = [];
  const h = make({ onSig: (s) => s.o.onStatus('open'), createPeer: peerFactory(peers) });
  await h.session.start(); await settle();
  h.sigs[0].o.onMessage(await offerOf(h, 'v=0\r\nHOST1\r\n'));
  await settle();
  h.sigs[0].o.onMessage(await offerOf(h, 'v=0\r\nHOST2\r\n'));
  await settle();
  assert.equal(peers.length, 2);
  assert.equal(peers[0].closed, true);
  peers[0].resolveAnswer('v=0\r\nPHONE1\r\n'); // late answer of the first offer
  await settle();
  assert.equal(h.sigs[0].out.length, 0, 'stale answer must not be sent');
  peers[1].resolveAnswer('v=0\r\nPHONE2\r\n');
  await settle();
  assert.deepEqual(h.sigs[0].out.map((m) => m.t), ['answer']);
});

test('data channel lost before auth ends the attempt (p2p_failed), no unbounded 1 s reconnect', async () => {
  const peers = [];
  const h = make({ onSig: (s) => s.o.onStatus('open'), createPeer: peerFactory(peers) });
  await h.session.start(); await settle();
  h.sigs[0].o.onMessage(await offerOf(h, 'v=0\r\nHOST\r\n'));
  await settle();
  peers[0].resolveAnswer('v=0\r\nPHONE\r\n'); await settle();
  peers[0].o.onState({ kind: 'dc-open' }); await settle();
  peers[0].o.onState({ kind: 'dc-close' }); await settle();
  assert.equal(h.last().name, 'p2p_failed');
  const n = h.sigs.length;
  await h.advance(30000);
  assert.equal(h.sigs.length, n, 'no automatic reconnect');
});

test('peer-left before auth closes the old signaling socket before the retry', async () => {
  const h = make({ onSig: (s) => s.o.onStatus('open') });
  await h.session.start(); await settle();
  h.sigs[0].o.onMessage({ t: 'peer-left' });
  await settle();
  assert.equal(h.sigs[0].closed, true);
  assert.equal(h.last().waiting, 'host_absent');
  await h.advance(3000);
  assert.equal(h.sigs.length, 2);
});
