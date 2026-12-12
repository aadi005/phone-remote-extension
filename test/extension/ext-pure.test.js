// T5 pure logic: config, session record, backoff, SDP MAC wrapping, manifest sanity.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { resolveConfig, isUnpacked, ENVS, DEFAULT_ENV } from '../../extension/config.js';
import * as S from '../../extension/background/session-state.js';
import { signalingBackoff, signalingCloseAction, portRetryDelay } from '../../extension/offscreen/backoff.js';
import { wrapOffer, checkAnswer } from '../../extension/offscreen/sdp-mac.js';
import { newSession, signSdp } from '../../extension/shared/pairing.js';
import { candidateTypes } from '../../extension/offscreen/rtc-host.js';

test('config: defaults to prod URLs; dev values as specified', () => {
  assert.equal(DEFAULT_ENV, 'prod');
  assert.equal(ENVS.dev.signalUrl, 'ws://localhost:8787');
  const c = resolveConfig(undefined, true);
  assert.equal(c.signalUrl, 'wss://phone-remote-signal.phone-remote-extension.workers.dev');
  assert.equal(c.phoneOrigin, 'https://phone-remote.phone-remote-extension.workers.dev');
  assert.equal(c.iceServers.length, 2);
  assert.equal(c.timings.gatherCapMs, 3000);
});

test('config: overrides only honoured for unpacked builds and validated', () => {
  assert.equal(resolveConfig({ env: 'dev' }, true).signalUrl, 'ws://localhost:8787');
  assert.equal(resolveConfig({ env: 'dev' }, false).signalUrl, ENVS.prod.signalUrl);
  assert.equal(resolveConfig({ signalUrl: 'javascript:alert(1)' }, true).signalUrl, ENVS.prod.signalUrl);
  assert.equal(resolveConfig({ phoneOrigin: 'https://x.example/' }, true).phoneOrigin, 'https://x.example');
  assert.equal(resolveConfig({ env: '__proto__' }, true).env, 'prod');
  assert.ok(isUnpacked({ name: 'x' }));
  assert.ok(!isUnpacked({ update_url: 'https://clients2.google.com/service/update2/crx' }));
});

test('session-state: lifecycle and stale reports', () => {
  const r = S.createRecord(1000);
  assert.equal(r.phase, 'waiting');
  assert.match(r.room, /^[A-Za-z0-9_-]{22}$/);
  const c = S.applyPhase(r, 'connected', null, 2000);
  assert.equal(c.phase, 'connected');
  assert.equal(S.applyPhase(r, 'bogus'), null);
  assert.equal(S.applyPhase(null, 'waiting'), null);
  const d = S.applyPhase(c, 'dormant');
  assert.equal(S.applyPhase(d, 'connected'), null, 'late reports must not revive a dormant session');
  assert.ok(S.isActive('connected') && !S.isActive('dormant'));
  const w = S.resume(d, 3000);
  assert.equal(w.phase, 'waiting');
  assert.equal(w.room, r.room);
  assert.equal(S.resume(c), null, 'only dormant sessions resume');
});

test('session-state: diag cleared on a new attempt, status has the QR URL', () => {
  let r = S.applyPhase(S.createRecord(), 'connecting');
  r = S.applyDiag(r, { local: { host: 1 } });
  assert.deepEqual(S.applyPhase(r, 'p2p_failed', 'timeout').diag, { local: { host: 1 } });
  assert.equal(S.applyPhase(r, 'waiting').diag, null);
  const cfg = resolveConfig(undefined, false);
  const st = S.toStatus(r, cfg);
  assert.equal(st.url, `${cfg.phoneOrigin}/#r=${r.room}&k=${r.k}`);
  assert.equal(S.toStatus(null, cfg).phase, 'idle');
  const init = S.initMessage(r, cfg);
  assert.equal(init.kind, 'init');
  assert.equal(init.config.signalUrl, cfg.signalUrl);
});

test('backoff: signaling delays and close-code policy', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 20].map(signalingBackoff), [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  assert.equal(signalingBackoff(-3), 1000);
  assert.equal(signalingCloseAction(4001), 'fatal');
  assert.equal(signalingCloseAction(4009), 'fatal');
  assert.equal(signalingCloseAction(4029), 'slow');
  assert.equal(signalingCloseAction(4008), 'retry');
  assert.equal(signalingCloseAction(1006), 'retry');
  assert.equal(portRetryDelay(50), 1000);
  assert.equal(portRetryDelay(60000), 0);
});

test('sdp-mac: offer wrap verifies as host/offer; answer check rejects tampering', async () => {
  const { room, k } = newSession();
  const sdp = 'v=0\r\na=fingerprint:sha-256 AA:BB\r\n';
  const wrapped = JSON.parse(await wrapOffer(k, room, sdp));
  assert.equal(wrapped.t, 'offer');
  assert.equal(wrapped.mac, await signSdp(k, room, 'host', 'offer', sdp));
  await assert.rejects(wrapOffer(k, room, 'x'.repeat(12001)));

  const good = { t: 'answer', sdp, mac: await signSdp(k, room, 'phone', 'answer', sdp) };
  assert.deepEqual(await checkAnswer(k, room, good), { ok: true, sdp });
  const swapped = { ...good, sdp: sdp.replace('AA:BB', 'CC:DD') };
  assert.deepEqual(await checkAnswer(k, room, swapped), { ok: false, error: 'bad_mac' });
  assert.equal((await checkAnswer(newSession().k, room, good)).error, 'bad_mac', 'wrong k');
  assert.equal((await checkAnswer(k, newSession().room, good)).error, 'bad_mac', 'wrong room');
  const asHost = { t: 'answer', sdp, mac: await signSdp(k, room, 'host', 'answer', sdp) };
  assert.equal((await checkAnswer(k, room, asHost)).error, 'bad_mac', 'role is bound into the MAC');
  assert.equal((await checkAnswer(k, room, { t: 'offer', sdp, mac: good.mac })).error, 'bad_message');
});

test('rtc-host: candidateTypes counts typ values', () => {
  const sdp = ['a=candidate:1 1 udp 1 1.2.3.4 1 typ host', 'a=candidate:2 1 udp 1 5.6.7.8 2 typ srflx raddr 0.0.0.0 rport 0', 'a=candidate:3 1 udp 1 a.local 3 typ host'].join('\r\n');
  assert.deepEqual(candidateTypes(sdp), { host: 2, srflx: 1, prflx: 0, relay: 0 });
});

test('manifest: parses and every referenced file exists', () => {
  const m = JSON.parse(fs.readFileSync('extension/manifest.json', 'utf8'));
  assert.equal(m.manifest_version, 3);
  assert.equal(m.minimum_chrome_version, '116');
  assert.ok(m.permissions.includes('offscreen'));
  assert.equal(m.background.type, 'module');
  const files = [m.background.service_worker, m.action.default_popup, ...Object.values(m.icons), ...Object.values(m.action.default_icon)];
  for (const cs of m.content_scripts) files.push(...cs.js);
  for (const f of files) assert.ok(fs.existsSync(`extension/${f}`), `missing ${f}`);
  assert.ok(fs.existsSync('extension/offscreen/offscreen.html'));
});
