// Pure parts of the phone shell: config, retry policy, fragment handling, SDP MAC wrapper, dc-auth mirror.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveConfig, SIGNAL_URLS, ICE_SERVERS } from '../../phone/config.js';
import { ENVS, ICE_SERVERS as EXT_ICE } from '../../extension/config.js';
import { retryDelayMs, budgetExhausted, closeAction, RETRY_BUDGET_MS } from '../../phone/retry.js';
import { loadPairing, clearPairing, STORE_KEY } from '../../phone/pairing-store.js';
import { checkOffer, wrapAnswer } from '../../phone/sdp-mac.js';
import { newSession, signSdp } from '../../phone/shared/pairing.js';
import { CLOSE } from '../../phone/shared/signal.js';

const memStore = () => {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m };
};

test('config: localhost uses dev signaling, anything else prod', () => {
  assert.equal(resolveConfig('localhost').signalUrl, 'ws://localhost:8787');
  assert.equal(resolveConfig('127.0.0.1').env, 'dev');
  const prod = resolveConfig('phone-remote.phone-remote-extension.workers.dev');
  assert.equal(prod.env, 'prod');
  assert.equal(prod.signalUrl, 'wss://phone-remote-signal.phone-remote-extension.workers.dev');
  assert.equal(prod.iceServers.length, 2);
  assert.deepEqual(resolveConfig('x.example', '?ice=none').iceServers, []);
});

test('config matches the extension config (signaling URLs, phone origin, ICE servers)', () => {
  assert.equal(SIGNAL_URLS.dev, ENVS.dev.signalUrl);
  assert.equal(SIGNAL_URLS.prod, ENVS.prod.signalUrl);
  assert.equal(new URL(ENVS.dev.phoneOrigin).hostname, 'localhost');
  assert.equal(new URL(ENVS.prod.phoneOrigin).hostname, 'phone-remote.phone-remote-extension.workers.dev');
  assert.deepEqual(ICE_SERVERS.map((s) => s.urls), EXT_ICE.map((s) => s.urls));
});

test('_headers: strict CSP, signaling hosts only, noindex for /dev/', () => {
  const h = readFileSync(new URL('../../phone/_headers', import.meta.url), 'utf8');
  const csp = h.match(/Content-Security-Policy: (.*)/)[1];
  assert.match(csp, /script-src 'self'(;|$)/);
  assert.match(csp, /style-src 'self'(;|$)/);
  assert.doesNotMatch(csp, /unsafe-|\*/);
  assert.match(csp, /connect-src 'self' wss:\/\/phone-remote-signal\.phone-remote-extension\.workers\.dev ws:\/\/localhost:8787;/);
  assert.match(h, /Referrer-Policy: no-referrer/);
  assert.match(h, /\/dev\/\*\n\s+X-Robots-Tag: noindex/);
});

test('web pages have no inline script/style and /dev is noindex', () => {
  for (const f of ['index.html', 'help.html', 'dev/spike.html']) {
    const src = readFileSync(new URL('../../phone/' + f, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /<script(?![^>]*\bsrc=)[^>]*>/i, `${f} inline script`);
    assert.doesNotMatch(src, /<style\b|\sstyle=|\sonclick=/i, `${f} inline style/handler`);
  }
  assert.match(readFileSync(new URL('../../phone/dev/spike.html', import.meta.url), 'utf8'), /name="robots" content="noindex/);
});

test('retry delays: 3, 6, 12, 24, 30, 30 ... and a 10 minute budget', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 50].map(retryDelayMs), [3000, 6000, 12000, 24000, 30000, 30000, 30000]);
  assert.equal(RETRY_BUDGET_MS, 600000);
  assert.equal(budgetExhausted(0, RETRY_BUDGET_MS - 1), false);
  assert.equal(budgetExhausted(0, RETRY_BUDGET_MS), true);
});

test('close code policy', () => {
  assert.equal(closeAction(CLOSE.BAD_TOKEN), 'bad_pairing');
  assert.equal(closeAction(CLOSE.BAD_REQUEST), 'bad_pairing');
  assert.equal(closeAction(CLOSE.HOST_ABSENT), 'host_absent');
  assert.equal(closeAction(CLOSE.REPLACED), 'replaced');
  assert.equal(closeAction(CLOSE.RATE_LIMITED), 'slow');
  assert.equal(closeAction(CLOSE.EXPIRED), 'retry');
  assert.equal(closeAction(1006), 'retry');
});

test('fragment: stored, scrubbed, and recovered after a refresh', () => {
  const { room, k } = newSession();
  const st = memStore();
  const a = loadPairing(`#r=${room}&k=${k}`, st);
  assert.deepEqual(a, { pairing: { room, k }, scrub: true, invalid: false });
  assert.ok(st.m.has(STORE_KEY));
  const b = loadPairing('', st); // refresh: fragment gone
  assert.deepEqual(b, { pairing: { room, k }, scrub: false, invalid: false });
  clearPairing(st);
  assert.deepEqual(loadPairing('', st), { pairing: null, scrub: false, invalid: false });
});

test('fragment: invalid fragments are rejected and drop the stored pairing', () => {
  const { room, k } = newSession();
  const st = memStore();
  loadPairing(`#r=${room}&k=${k}`, st);
  const bad = loadPairing(`#r=${room.slice(1)}&k=${k}`, st);
  assert.deepEqual(bad, { pairing: null, scrub: true, invalid: true });
  assert.equal(st.m.size, 0);
  st.setItem(STORE_KEY, '{not json');
  assert.equal(loadPairing('', st).pairing, null);
  st.setItem(STORE_KEY, JSON.stringify({ room: 'short', k }));
  assert.equal(loadPairing('', st).pairing, null);
});

test('phone SDP MAC: verifies the host offer, rejects tampering, signs the answer as phone', async () => {
  const { room, k } = newSession();
  const sdp = 'v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\n';
  const mac = await signSdp(k, room, 'host', 'offer', sdp);
  assert.deepEqual(await checkOffer(k, room, { t: 'offer', sdp, mac }), { ok: true, sdp });
  assert.equal((await checkOffer(k, room, { t: 'offer', sdp: sdp + 'x', mac })).error, 'bad_mac');
  assert.equal((await checkOffer(newSession().k, room, { t: 'offer', sdp, mac })).error, 'bad_mac');
  assert.equal((await checkOffer(k, room, { t: 'answer', sdp, mac })).error, 'bad_message');
  const wrapped = JSON.parse(await wrapAnswer(k, room, sdp));
  assert.equal(wrapped.t, 'answer');
  assert.equal(wrapped.mac, await signSdp(k, room, 'phone', 'answer', sdp));
  await assert.rejects(wrapAnswer(k, room, ''), RangeError);
});

test('web/dc-auth.js is a mirror of extension/offscreen/dc-auth.js (only import paths differ)', () => {
  const ext = readFileSync(new URL('../../extension/offscreen/dc-auth.js', import.meta.url), 'utf8');
  const web = readFileSync(new URL('../../phone/dc-auth.js', import.meta.url), 'utf8');
  const norm = (s) => s.split('\n').filter((l) => !l.startsWith('// MIRROR')).join('\n').replaceAll("'../shared/", "'./shared/");
  assert.equal(norm(web), norm(ext));
});
