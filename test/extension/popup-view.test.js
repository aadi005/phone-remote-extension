import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { viewFor, errorView, diagRows, detailText, isUnpackedManifest } from '../../extension/popup/view.js';
import { PHASES } from '../../extension/background/session-state.js';
import { extensionIdFromKey } from '../../scripts/manifest-key.js';

const manifest = JSON.parse(fs.readFileSync(new URL('../../extension/manifest.json', import.meta.url), 'utf8'));
const DOCUMENTED_ID = 'bdcdhfdbjdjpflbdmnlielhnmoegidcb';

test('every phase has a view with a title and at least one button', () => {
  for (const phase of ['idle', ...PHASES]) {
    const v = viewFor({ phase, url: 'https://x/#r=a&k=b' });
    assert.ok(v.title && v.text, phase);
    assert.ok(v.buttons.length > 0, phase);
    assert.ok(['idle', 'busy', 'ok', 'warn', 'error'].includes(v.tone), phase);
  }
});

test('buttons per phase', () => {
  assert.deepEqual(viewFor({ phase: 'idle' }).buttons, ['start']);
  assert.deepEqual(viewFor({ phase: 'dormant' }).buttons, ['resume', 'end']);
  assert.ok(viewFor({ phase: 'waiting', url: 'u' }).buttons.includes('newQr'));
  assert.ok(viewFor({ phase: 'connected' }).buttons.includes('end'));
});

test('QR shown only when waiting or p2p_failed and a url exists', () => {
  assert.equal(viewFor({ phase: 'waiting', url: 'u' }).showQr, true);
  assert.equal(viewFor({ phase: 'waiting' }).showQr, false);
  assert.equal(viewFor({ phase: 'p2p_failed', url: 'u' }).showQr, true);
  for (const p of ['negotiating', 'connecting', 'authenticating', 'connected', 'dormant', 'idle']) {
    assert.equal(viewFor({ phase: p, url: 'u' }).showQr, false, p);
  }
});

test('p2p_failed gives network tips; unknown phase is an error view', () => {
  const tips = viewFor({ phase: 'p2p_failed' }).tips.join(' ');
  assert.match(tips, /same Wi-Fi/);
  assert.match(tips, /hotspot/);
  assert.equal(viewFor({ phase: 'weird' }).tone, 'error');
  assert.equal(errorView('no_session').tone, 'error');
});

test('detail text and diag rows', () => {
  assert.match(detailText('ice_failed'), /network path/);
  assert.match(detailText('signaling_fatal_4001'), /4001/);
  assert.equal(detailText(null), '');
  assert.deepEqual(diagRows(null), []);
  const rows = diagRows({ local: { host: 2, srflx: 0, prflx: 0, relay: 0 }, selected: { local: 'host', remote: 'srflx', rttMs: 12 } });
  assert.ok(rows.some(([k]) => k === 'Hint'));
  assert.ok(rows.some(([, v]) => v === 'host to srflx'));
  assert.ok(rows.some(([, v]) => v === '12 ms'));
});

test('unpacked detection', () => {
  assert.equal(isUnpackedManifest({ name: 'x' }), true);
  assert.equal(isUnpackedManifest({ name: 'x', update_url: 'https://clients2.google.com/service/update2/crx' }), false);
});

test('manifest key yields the documented extension id (scripts/build-unpacked.sh, signaling/wrangler.toml)', () => {
  assert.equal(extensionIdFromKey(manifest.key), DOCUMENTED_ID);
  assert.match(fs.readFileSync(new URL('../../scripts/build-unpacked.sh', import.meta.url), 'utf8'), new RegExp(DOCUMENTED_ID));
  assert.match(fs.readFileSync(new URL('../../signaling/wrangler.toml', import.meta.url), 'utf8'), new RegExp(`ALLOWED_EXTENSION_IDS = "${DOCUMENTED_ID}"`));
});

test('popup.html has no inline script or style', () => {
  const html = fs.readFileSync(new URL('../../extension/popup/popup.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/);
  assert.doesNotMatch(html, /<style|\sstyle=|\sonclick=/);
});
