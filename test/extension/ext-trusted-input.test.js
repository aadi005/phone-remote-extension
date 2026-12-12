// T19: trusted input via a fake chrome.debugger.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { route, _resetForTests } from '../../extension/background/router.js';
import * as TI from '../../extension/background/trusted-input.js';
import { keyEvents, canAttach } from '../../extension/background/trusted-input.js';
import { hasDebugger } from '../../extension/popup/trusted.js';

function listeners() { const l = []; return { addListener: (f) => l.push(f), fire: (...a) => l.forEach((f) => f(...a)) }; }
function fake({ url = 'https://docs.google.com/document/d/1', enabled = true, granted = true, attachErr = null } = {}) {
  const calls = [];
  const store = { trustedInput: enabled };
  const timers = [];
  const api = {
    calls, store, timers,
    onDetach: listeners(), onActivated: listeners(), onRemoved: listeners(), onChanged: listeners(),
    debugger: {
      attach: async (t, v) => { calls.push(['attach', t.tabId, v]); if (attachErr) throw new Error(attachErr); },
      detach: async (t) => { calls.push(['detach', t.tabId]); },
      sendCommand: async (t, m, p) => { calls.push(['cmd', t.tabId, m, p]); },
    },
    tabs: {
      query: async () => [{ id: 5, active: true, url, windowId: 1 }],
      sendMessage: async (id, msg) => { calls.push(['content', id, msg.action]); return { ok: true }; },
    },
    scripting: { executeScript: async () => [] },
    permissions: { contains: async () => granted },
    storage: {
      local: { get: async () => ({ ...store }), set: async (o) => { Object.assign(store, o); } },
      session: { get: async () => ({}), set: async () => {} },
    },
    windows: { update: async () => {} },
  };
  api.debugger.onDetach = api.onDetach;
  api.tabs.onActivated = api.onActivated; api.tabs.onRemoved = api.onRemoved;
  api.storage.onChanged = api.onChanged;
  return api;
}
const fakeTimers = () => {
  const t = [];
  return { t, set: (f, ms) => { t.push({ f, ms }); return t.length - 1; }, clear: (i) => { if (t[i]) t[i].f = null; } };
};
function setup(opts) {
  const ft = fakeTimers();
  _resetForTests(); TI._resetForTests(ft);
  const api = fake(opts);
  TI.wire(api);
  return { api, ft };
}
const cmds = (api) => api.calls.filter((c) => c[0] === 'cmd').map((c) => [c[2], c[3]]);

test('keyEvents: Enter has text, ShiftTab carries Shift, unknown is null', () => {
  const [d, u] = keyEvents('Enter');
  assert.equal(d.type, 'keyDown'); assert.equal(d.text, '\r'); assert.equal(d.windowsVirtualKeyCode, 13); assert.equal(u.type, 'keyUp');
  const [sd] = keyEvents('ShiftTab');
  assert.equal(sd.key, 'Tab'); assert.equal(sd.modifiers, 8); assert.equal(sd.windowsVirtualKeyCode, 9);
  assert.equal(keyEvents('Nope'), null);
});

test('key.text attaches with 1.3 and uses Input.insertText', async () => {
  const { api } = setup();
  const r = await route({ action: 'key.text', args: { text: 'héllo 😀' } }, api);
  assert.deepEqual(r, { ok: true, info: 'trusted' });
  assert.deepEqual(api.calls[0], ['attach', 5, '1.3']);
  assert.deepEqual(cmds(api), [['Input.insertText', { text: 'héllo 😀' }]]);
  assert.ok(!api.calls.some((c) => c[0] === 'content'));
  await route({ action: 'key.text', args: { text: 'x' } }, api);
  assert.equal(api.calls.filter((c) => c[0] === 'attach').length, 1, 'attached once');
});

test('key.special sends keyDown/keyUp, repeats count, Shift+Tab modifiers', async () => {
  const { api } = setup();
  await route({ action: 'key.special', args: { key: 'Backspace', count: 2 } }, api);
  assert.deepEqual(cmds(api).map(([m, p]) => [m, p.type, p.key, p.windowsVirtualKeyCode]),
    Array(2).fill([['Input.dispatchKeyEvent', 'keyDown', 'Backspace', 8], ['Input.dispatchKeyEvent', 'keyUp', 'Backspace', 8]]).flat());
  api.calls.length = 0;
  await route({ action: 'key.special', args: { key: 'ShiftTab', count: 1 } }, api);
  assert.equal(cmds(api)[0][1].modifiers, 8);
  api.calls.length = 0;
  await route({ action: 'key.special', args: { key: 'Enter', count: 1 } }, api);
  assert.equal(cmds(api)[0][1].text, '\r');
});

test('idle detach after 30 s; activity resets the timer', async () => {
  const { api, ft } = setup();
  await route({ action: 'key.text', args: { text: 'a' } }, api);
  assert.equal(ft.t[0].ms, 30000);
  await route({ action: 'key.text', args: { text: 'b' } }, api);
  assert.equal(ft.t[0].f, null, 'old timer cleared');
  ft.t[1].f();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(api.calls.filter((c) => c[0] === 'detach'), [['detach', 5]]);
  assert.deepEqual(TI._attachedIds(), []);
});

test('detach on tab change, tab close, session end and mode off', async () => {
  for (const trigger of [
    (a) => a.onActivated.fire({ tabId: 9 }),
    (a) => a.onRemoved.fire(5),
    (a) => a.onChanged.fire({ session: { newValue: undefined } }, 'session'),
    (a) => a.onChanged.fire({ session: { newValue: { phase: 'dormant' } } }, 'session'),
    (a) => a.onChanged.fire({ trustedInput: { newValue: false } }, 'local'),
  ]) {
    const { api } = setup();
    await route({ action: 'key.text', args: { text: 'a' } }, api);
    trigger(api);
    await new Promise((r) => setImmediate(r));
    assert.ok(api.calls.some((c) => c[0] === 'detach' && c[1] === 5));
  }
  const { api } = setup();
  await route({ action: 'key.text', args: { text: 'a' } }, api);
  api.onActivated.fire({ tabId: 5 });
  api.onChanged.fire({ session: { newValue: { phase: 'connected' } } }, 'session');
  await new Promise((r) => setImmediate(r));
  assert.ok(!api.calls.some((c) => c[0] === 'detach'), 'same tab / live session keeps it');
});

test('onDetach canceled_by_user turns the mode off and reports it once; later keys use the content script', async () => {
  const { api } = setup();
  await route({ action: 'key.text', args: { text: 'a' } }, api);
  api.onDetach.fire({ tabId: 5 }, 'canceled_by_user');
  await new Promise((r) => setImmediate(r));
  assert.equal(api.store.trustedInput, false);
  const r = await route({ action: 'key.text', args: { text: 'b' } }, api);
  assert.deepEqual(r, { ok: true, info: 'trusted_off' });
  assert.ok(api.calls.some((c) => c[0] === 'content'));
  const r2 = await route({ action: 'key.text', args: { text: 'c' } }, api);
  assert.deepEqual(r2, { ok: true });
});

test('onDetach for other reasons (target closed) does not turn the mode off; our own detach is ignored', async () => {
  const { api } = setup();
  await route({ action: 'key.text', args: { text: 'a' } }, api);
  api.onDetach.fire({ tabId: 5 }, 'target_closed');
  assert.equal(api.store.trustedInput, true);
  assert.deepEqual(TI._attachedIds(), []);
});

test('restricted and unreadable URLs never attach; content path is used', async () => {
  for (const url of ['chrome://extensions', 'https://chromewebstore.google.com/detail/x', 'chrome-extension://abc/p.html', 'file:///a.txt', 'about:blank']) {
    assert.equal(canAttach(url), false, url);
  }
  assert.equal(canAttach('https://docs.google.com/document/d/1'), true);
  assert.equal(canAttach(undefined), false);
  const { api } = setup({ url: 'https://chromewebstore.google.com/detail/x' });
  const r = await route({ action: 'key.text', args: { text: 'a' } }, api);
  assert.equal(r.ok, false);
  assert.ok(!api.calls.some((c) => c[0] === 'attach'));
});

test('disabled mode or missing permission uses the content script untouched', async () => {
  for (const o of [{ enabled: false }, { granted: false }]) {
    const { api } = setup(o);
    const r = await route({ action: 'key.text', args: { text: 'a' } }, api);
    assert.deepEqual(r, { ok: true });
    assert.ok(!api.calls.some((c) => c[0] === 'attach'));
  }
  const { api } = setup(); delete api.debugger; // Store build: no chrome.debugger at all
  assert.deepEqual(await route({ action: 'key.text', args: { text: 'a' } }, api), { ok: true });
});

test('attach failure falls back to the content script with info fallback', async () => {
  const { api } = setup({ attachErr: 'Another debugger is already attached to the tab' });
  const r = await route({ action: 'key.text', args: { text: 'a' } }, api);
  assert.deepEqual(r, { ok: true, info: 'fallback' });
  assert.ok(api.calls.some((c) => c[0] === 'content'));
  const f = setup({ attachErr: 'Cannot attach to this target.' });
  assert.equal((await route({ action: 'key.special', args: { key: 'Enter', count: 1 } }, f.api)).info, 'fallback');
});

test('sendCommand failure detaches and falls back', async () => {
  const { api } = setup();
  api.debugger.sendCommand = async () => { throw new Error('boom'); };
  const r = await route({ action: 'key.text', args: { text: 'a' } }, api);
  assert.deepEqual(r, { ok: true, info: 'fallback' });
  assert.ok(api.calls.some((c) => c[0] === 'detach'));
});

test('true fullscreen: YouTube watch page gets an f key; other sites keep window fullscreen', async () => {
  const { api } = setup({ url: 'https://www.youtube.com/watch?v=abc' });
  const r = await route({ action: 'media.fullscreen', args: {} }, api);
  assert.equal(r.info, 'trusted');
  assert.equal(cmds(api)[0][1].key, 'f');
  const o = setup({ url: 'https://example.com/v' });
  await route({ action: 'media.fullscreen', args: {} }, o.api);
  assert.ok(!o.api.calls.some((c) => c[0] === 'attach'));
});

test('debugger: required in the manifest (Chrome rejects it as optional)', () => {
  const src = new URL('../../extension', import.meta.url).pathname;
  const m = JSON.parse(fs.readFileSync(path.join(src, 'manifest.json'), 'utf8'));
  assert.ok(m.permissions.includes('debugger'), 'dev manifest requires it');
  assert.ok(!(m.optional_permissions || []).includes('debugger'), 'never optional: Chrome ignores it there');
});

test('popup: trusted toggle only when the manifest has debugger', () => {
  assert.equal(hasDebugger({ runtime: { getManifest: () => ({ permissions: ['storage', 'debugger'] }) } }), true);
  assert.equal(hasDebugger({ runtime: { getManifest: () => ({ permissions: ['storage'] }) } }), false);
});

test('skip ad: Store build (no chrome.debugger) -> click_ignored, not needs_trusted', async () => {
  const { api } = skipApi({ url: YT }); delete api.debugger;
  assert.deepEqual(await route({ action: 'media.skipAd', args: {} }, api), { ok: false, error: 'unsupported', info: 'click_ignored' });
});

// ---- Skip ad: trusted click fallback ----
function skipApi(opts, state = { canSkipAd: false }) {
  const o = setup(opts);
  o.api.tabs.sendMessage = async (id, msg) => {
    o.api.calls.push(['content', id, msg.action ?? msg.pr]);
    if (msg.pr === 'getState') return { ok: true, state };
    return { ok: false, error: 'unsupported', info: 'click_ignored', point: { x: 120, y: 80 } };
  };
  return o;
}
const YT = 'https://www.youtube.com/watch?v=abc';

test('skip ad: click_ignored + trusted mode -> real mouse sequence at the point, then ok trusted_click', async () => {
  const { api } = skipApi({ url: YT });
  const r = await route({ action: 'media.skipAd', args: {} }, api);
  assert.deepEqual(r, { ok: true, info: 'trusted_click' });
  assert.deepEqual(cmds(api), [
    ['Input.dispatchMouseEvent', { type: 'mouseMoved', x: 120, y: 80, button: 'none', buttons: 0 }],
    ['Input.dispatchMouseEvent', { type: 'mousePressed', x: 120, y: 80, button: 'left', buttons: 1, clickCount: 1 }],
    ['Input.dispatchMouseEvent', { type: 'mouseReleased', x: 120, y: 80, button: 'left', buttons: 0, clickCount: 1 }],
  ]);
});

test('skip ad: button still there after the trusted click -> not_skipped', async () => {
  const { api } = skipApi({ url: YT }, { canSkipAd: true });
  assert.deepEqual(await route({ action: 'media.skipAd', args: {} }, api), { ok: false, error: 'unsupported', info: 'not_skipped' });
});

test('skip ad: trusted mode off -> needs_trusted (info skip), no debugger use, no point leaked', async () => {
  for (const o of [{ enabled: false }, { granted: false }]) {
    const { api } = skipApi({ url: YT, ...o });
    assert.deepEqual(await route({ action: 'media.skipAd', args: {} }, api), { ok: false, error: 'needs_trusted', info: 'skip' });
    assert.ok(!api.calls.some((c) => c[0] === 'attach' || c[0] === 'cmd'));
  }
});

test('skip ad: restricted/unattachable URL never attaches', async () => {
  const { api } = skipApi({ url: 'https://chromewebstore.google.com/detail/x' });
  const r = await route({ action: 'media.skipAd', args: {} }, api);
  assert.equal(r.ok, false);
  assert.ok(!api.calls.some((c) => c[0] === 'attach'));
});

test('concurrent commands on one tab share a single in-flight attach', async () => {
  const { api } = setup();
  let release;
  const gate = new Promise((r) => { release = r; });
  const origAttach = api.debugger.attach;
  api.debugger.attach = async (t, v) => { await origAttach(t, v); await gate; };
  const a = route({ action: 'key.text', args: { text: 'a' } }, api);
  const b = route({ action: 'key.text', args: { text: 'b' } }, api);
  await new Promise((r) => setTimeout(r, 10));
  release();
  assert.deepEqual(await Promise.all([a, b]), [{ ok: true, info: 'trusted' }, { ok: true, info: 'trusted' }]);
  assert.equal(api.calls.filter((c) => c[0] === 'attach').length, 1);
  assert.equal(api.calls.filter((c) => c[0] === 'detach').length, 0);
  assert.equal(cmds(api).length, 2);
});

test('detachAll also waits for in-flight attaches and detaches them (no leaked attachment)', async () => {
  const { api } = setup();
  let release;
  const gate = new Promise((r) => { release = r; });
  api.debugger.attach = async (t, v) => { api.calls.push(['attach', t.tabId, v]); await gate; };
  const pending = route({ action: 'key.text', args: { text: 'x' } }, api);
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(TI._attachedIds(), []); // attach not finished yet
  const det = TI.detachAll(api);
  release();
  await det;
  await pending.catch(() => {});
  assert.ok(api.calls.some((c) => c[0] === 'detach' && c[1] === 5), 'detach issued for the in-flight attach');
  assert.deepEqual(TI._attachedIds(), []);
});
