// SW routing: restricted URLs, target tab choice, frame selection, injection, state tracking (fake chrome.*).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isRestrictedUrl, isRestrictedError, originPattern, frameStrategy, chooseTab, applyMediaState, bestFrame, pickKeyFrame,
} from '../../extension/background/targets.js';
import { route, noteState, pullState, getMediaFrame, setMediaFrame, _resetForTests, CONTENT_FILES } from '../../extension/background/router.js';
import { _resetForTests as resetTrusted } from '../../extension/background/trusted-input.js';

test('isRestrictedUrl / isRestrictedError / originPattern', () => {
  for (const u of ['chrome://extensions', 'chrome-extension://abc/x.html', 'about:blank', 'view-source:https://a.b',
    'https://chromewebstore.google.com/detail/x', 'https://chrome.google.com/webstore/category/extensions', 'chrome-error://chromewebdata/', 'https://openrouter.ai/x', 'https://generativelanguage.googleapis.com/', ''])
    assert.equal(isRestrictedUrl(u), true, u);
  for (const u of ['https://example.com/', 'http://localhost:3000/', 'file:///tmp/a.html', undefined, 'https://chrome.google.com/foo'])
    assert.equal(isRestrictedUrl(u), false, String(u));
  assert.equal(isRestrictedError(new Error('Cannot access a chrome:// URL')), true);
  assert.equal(isRestrictedError(new Error('The extensions gallery cannot be scripted.')), true);
  assert.equal(isRestrictedError(new Error('Cannot access contents of the page. Extension manifest must request permission')), false);
  assert.equal(originPattern('https://a.example.com:8080/x?y'), 'https://a.example.com:8080/*');
  assert.equal(originPattern('chrome://x'), null);
});

test('frameStrategy and chooseTab', () => {
  assert.equal(frameStrategy('media.play'), 'media');
  assert.equal(frameStrategy('key.text'), 'all');
  assert.equal(frameStrategy('scroll.by'), 'top');
  assert.equal(chooseTab({ audibleFocused: [{ id: 1 }], audibleAny: [{ id: 2 }], active: [{ id: 3 }] }).id, 1);
  assert.equal(chooseTab({ audibleAny: [{ id: 2 }], active: [{ id: 3 }] }).id, 2);
  assert.equal(chooseTab({ active: [{ id: 3 }] }).id, 3);
  assert.equal(chooseTab({}), null);
});

test('applyMediaState / bestFrame', () => {
  const R = (entry, ambient, forward) => ({ entry, ambient, forward });
  assert.deepEqual(applyMediaState(undefined, 3, { hasMedia: true, playing: false }), R(3, false, true));
  assert.deepEqual(applyMediaState(3, 5, { hasMedia: true, playing: false }), R(3, false, false));
  assert.deepEqual(applyMediaState(3, 5, { hasMedia: true, playing: true }), R(5, false, true));
  assert.deepEqual(applyMediaState(3, 5, { hasMedia: true, playing: true, ambient: true }), R(3, false, false)); // muted loop
  assert.deepEqual(applyMediaState(3, 0, { hasMedia: false }), R(3, false, false)); // top frame must not clobber
  assert.deepEqual(applyMediaState(3, 3, { hasMedia: false }), R(undefined, false, true));
  assert.deepEqual(applyMediaState(undefined, 0, { hasMedia: false }), R(undefined, false, true));
  assert.deepEqual(applyMediaState(undefined, 2, { hasMedia: false }), R(undefined, false, false));
  assert.equal(bestFrame([{ frameId: 0, result: null }, { frameId: 4, result: 10 }, { frameId: 7, result: 99 }], 7), 4);
  assert.equal(bestFrame([{ frameId: 0, result: null }], undefined), null);
});

test('applyMediaState: an ambient entry yields to any non-ambient frame with media, playing or paused', () => {
  const R = (entry, ambient, forward) => ({ entry, ambient, forward });
  assert.deepEqual(applyMediaState(3, 5, { hasMedia: true, playing: false }, true), R(5, false, true));
  assert.deepEqual(applyMediaState(3, 5, { hasMedia: true, playing: true }, true), R(5, false, true));
  assert.deepEqual(applyMediaState(3, 5, { hasMedia: true, playing: true, ambient: true }, true), R(3, true, false)); // ambient vs ambient: first wins
  assert.deepEqual(applyMediaState(undefined, 3, { hasMedia: true, ambient: true }), R(3, true, true));
  assert.deepEqual(applyMediaState(3, 3, { hasMedia: false }, true), R(undefined, false, true));
});

test('noteState: ambient frame entry (persisted) is replaced by a paused real player in another frame', async () => {
  _resetForTests();
  const c = fakeChrome({ tabs: {}, handler: async () => okReply });
  const tab = { id: 4, active: true };
  await noteState(tab, 1, { hasMedia: true, playing: true, ambient: true }, c);
  assert.equal(await getMediaFrame(4, c), 1);
  assert.deepEqual(c.store.mediaAmbient, { 4: true });
  _resetForTests(); // SW restart: reloads both maps from storage.session
  const out = await noteState(tab, 2, { hasMedia: true, playing: false }, c);
  assert.ok(out);
  assert.equal(await getMediaFrame(4, c), 2);
  assert.deepEqual(c.store.mediaAmbient, {});
});

function fakeChrome({ tabs = {}, handler, scripting } = {}) {
  const store = {};
  const calls = [];
  const c = {
    calls, store,
    storage: { session: { get: async (k) => Object.fromEntries([].concat(k).map((x) => [x, store[x]])), set: async (o) => Object.assign(store, o) } },
    tabs: {
      query: async (q) => {
        if (q.audible && q.lastFocusedWindow) return tabs.audibleFocused ?? [];
        if (q.audible) return tabs.audibleAny ?? [];
        return tabs.active ?? [];
      },
      get: async (id) => tabs.byId?.[id] ?? { id, url: 'https://x.test/', title: 'T' },
      sendMessage: async (tabId, msg, opts) => { calls.push({ tabId, msg, frameId: opts?.frameId }); return handler(tabId, msg, opts?.frameId); },
    },
    scripting: { executeScript: async (o) => { calls.push({ inject: o }); return scripting ? scripting(o) : []; } },
    windows: { update: async (id, o) => { calls.push({ win: id, ...o }); } },
  };
  return c;
}
const okReply = { ok: true };
const act = (url = 'https://x.test/') => ({ active: [{ id: 1, url, windowId: 9 }] });

test('route: restricted page, needs_permission, injection then retry', async () => {
  _resetForTests();
  let c = fakeChrome({ tabs: act('chrome://extensions') });
  assert.deepEqual(await route({ action: 'media.play', args: {} }, c), { ok: false, error: 'restricted_page' });
  assert.equal(c.calls.length, 0);

  _resetForTests();
  c = fakeChrome({ tabs: act(undefined), handler: async () => { throw new Error('Could not establish connection. Receiving end does not exist.'); },
    scripting: () => { throw new Error('Cannot access contents of the page. Extension manifest must request permission to access the respective host.'); } });
  assert.deepEqual(await route({ action: 'media.play', args: {} }, c), { ok: false, error: 'needs_permission' });

  _resetForTests();
  c = fakeChrome({ tabs: act(undefined), handler: async () => { throw new Error('Receiving end does not exist.'); },
    scripting: () => { throw new Error('Cannot access a chrome:// URL'); } });
  assert.deepEqual(await route({ action: 'scroll.page', args: { to: 'top' } }, c), { ok: false, error: 'restricted_page' });

  _resetForTests();
  let injected = false;
  c = fakeChrome({ tabs: act(), handler: async () => { if (!injected) throw new Error('Receiving end does not exist.'); return okReply; },
    scripting: () => { injected = true; return []; } });
  assert.deepEqual(await route({ action: 'media.play', args: {} }, c), okReply);
  const inj = c.calls.find((x) => x.inject).inject;
  assert.deepEqual(inj.files, CONTENT_FILES);
  assert.equal(inj.target.allFrames, true);
});

test('route: media goes to the remembered frame, falls back to 0, probes other frames', async () => {
  _resetForTests();
  const c = fakeChrome({
    tabs: act(),
    handler: async (tabId, msg, frame) => {
      if (frame === 5) throw new Error('Could not establish connection. Receiving end does not exist.');
      if (frame === 0) return { ok: false, error: 'no_media' };
      if (frame === 2) return { ok: true, info: 'frame2' };
      return okReply;
    },
    scripting: () => [{ frameId: 0, result: null }, { frameId: 2, result: 1e9 }],
  });
  await setMediaFrame(1, 5, c);
  // frame 5 vanished -> mapping dropped, frame 0 has no media -> probe finds frame 2
  assert.deepEqual(await route({ action: 'media.toggle', args: {} }, c), { ok: true, info: 'frame2' });
  assert.equal(await getMediaFrame(1, c), 2);
  assert.deepEqual(c.store.mediaFrames, { 1: 2 }); // mirrored to storage.session
  // next command goes straight to frame 2
  c.calls.length = 0;
  await route({ action: 'media.pause', args: {} }, c);
  assert.equal(c.calls[0].frameId, 2);
});

test('route: no media anywhere -> no_media; media tab prefers the audible tab', async () => {
  _resetForTests();
  const c = fakeChrome({
    tabs: { audibleFocused: [], audibleAny: [{ id: 7, url: 'https://music.test/', windowId: 2 }], active: [{ id: 1, url: 'https://x.test/' }] },
    handler: async () => ({ ok: false, error: 'no_media' }),
    scripting: () => [{ frameId: 0, result: null }],
  });
  assert.deepEqual(await route({ action: 'media.play', args: {} }, c), { ok: false, error: 'no_media' });
  assert.equal(c.calls[0].tabId, 7);
});

test('route: key.* broadcasts; silence means no_focused_field; scroll uses frame 0', async () => {
  _resetForTests();
  let c = fakeChrome({ tabs: act(), handler: async () => { throw new Error('The message port closed before a response was received.'); } });
  assert.deepEqual(await route({ action: 'key.text', args: { text: 'a' } }, c), { ok: false, error: 'no_focused_field' });
  assert.equal(c.calls[0].frameId, undefined);
  c = fakeChrome({ tabs: act(), handler: async () => okReply });
  await route({ action: 'scroll.by', args: { dx: 0, dy: 1 } }, c);
  assert.equal(c.calls[0].frameId, 0);
});

test('route: key.* with the window unfocused: all frames silent, the most recently focused editable frame is picked', async () => {
  _resetForTests();
  const silent = () => { throw new Error('The message port closed before a response was received.'); };
  const handler = async (tabId, msg, frameId) => (msg.args && msg.args._pick ? { ok: true, info: `f${frameId}` } : silent());
  const scripting = (o) => (o.func ? [
    { frameId: 0, result: { editable: false, at: 0 } },
    { frameId: 3, result: { editable: true, at: 100 } }, // stale activeElement in an older frame
    { frameId: 5, result: { editable: true, at: 900 } },
    { frameId: 6, result: null },
  ] : []);
  const c = fakeChrome({ tabs: act(), handler, scripting });
  const r = await route({ action: 'key.text', args: { text: 'a' } }, c);
  assert.deepEqual(r, { ok: true, info: 'f5' });
  const sends = c.calls.filter((x) => x.msg);
  assert.equal(sends.at(-1).frameId, 5);
  assert.equal(sends.filter((x) => x.msg.args._pick).length, 1);
  const none = fakeChrome({ tabs: act(), handler, scripting: () => [{ frameId: 0, result: { editable: false, at: 0 } }] });
  assert.deepEqual(await route({ action: 'key.text', args: { text: 'a' } }, none), { ok: false, error: 'no_focused_field' });
  assert.equal(pickKeyFrame([{ frameId: 1, result: { editable: true, at: 1 } }, { frameId: 2, result: { editable: true, at: 2 } }]), 2);
  assert.equal(pickKeyFrame([]), null);
});

test('route: fullscreen also toggles the browser window', async () => {
  _resetForTests();
  let info = 'enter';
  const c = fakeChrome({ tabs: act(), handler: async () => ({ ok: true, info }) });
  await route({ action: 'media.fullscreen', args: {} }, c);
  assert.deepEqual(c.calls.find((x) => x.win), { win: 9, state: 'fullscreen' });
  info = 'exit';
  await route({ action: 'media.fullscreen', args: {} }, c);
  assert.equal(c.calls.filter((x) => x.win).at(-1).state, 'normal');
});

test('route: malformed reply -> unsupported; never throws', async () => {
  _resetForTests();
  assert.deepEqual(await route({ action: 'scroll.stop', args: {} }, fakeChrome({ tabs: act(), handler: async () => 'junk' })), { ok: false, error: 'unsupported' });
  assert.equal((await route({ action: 'scroll.stop', args: {} }, {})).ok, false);
  assert.deepEqual(await route({ action: 'scroll.stop', args: {} }, fakeChrome({ tabs: {}, handler: async () => okReply })), { ok: false, error: 'no_media' });
});

test('noteState: tracks the media frame, filters inactive/background noise, adds tabTitle', async () => {
  _resetForTests();
  const c = fakeChrome({ handler: async () => okReply });
  const tab = { id: 3, active: true, title: 'Video page' };
  const s1 = await noteState(tab, 4, { hasMedia: true, playing: true }, c);
  assert.deepEqual(s1, { hasMedia: true, playing: true, tabTitle: 'Video page' });
  assert.equal(await getMediaFrame(3, c), 4);
  assert.equal(await noteState(tab, 0, { hasMedia: false }, c), null);
  assert.equal(await noteState({ id: 3, active: false }, 4, { hasMedia: true, playing: false }, c), null); // background + paused
  assert.notEqual(await noteState({ id: 3, active: false }, 4, { hasMedia: true, playing: true }, c), null); // background but playing
  assert.notEqual(await noteState(tab, 4, { hasMedia: false }, c), null);
  assert.equal(await getMediaFrame(3, c), undefined);
  assert.equal(await noteState(null, 0, {}, c), null);
});

test('pullState: asks the media frame; falls back to a no-content-script state', async () => {
  _resetForTests();
  const c = fakeChrome({ handler: async (id, msg, frame) => ({ ok: true, state: { hasMedia: true, frame } }) });
  await setMediaFrame(1, 6, c);
  assert.deepEqual(await pullState(1, c), { hasMedia: true, frame: 6, tabTitle: 'T' });
  const bad = fakeChrome({ handler: async () => { throw new Error('no receiver'); } });
  assert.deepEqual(await pullState(1, bad), { hasMedia: false, site: 'none', needsPermission: true });
  const restricted = fakeChrome({ handler: async () => okReply });
  restricted.tabs.get = async () => ({ id: 1, url: 'chrome://settings', title: 'S' });
  assert.equal((await pullState(1, restricted)).restricted, true);
});

test('route: injection also covers the manifest adapters and MAIN-world scripts for the tab URL', async () => {
  _resetForTests();
  const manifest = JSON.parse((await import('node:fs')).readFileSync(new URL('../../extension/manifest.json', import.meta.url), 'utf8'));
  let injected = false;
  const c = fakeChrome({ tabs: act('https://www.youtube.com/watch?v=1'),
    handler: async () => { if (!injected) throw new Error('Receiving end does not exist.'); return okReply; },
    scripting: () => { injected = true; return []; } });
  c.runtime = { getManifest: () => manifest };
  assert.deepEqual(await route({ action: 'media.play', args: {} }, c), okReply);
  const inj = c.calls.filter((x) => x.inject && x.inject.files).map((x) => x.inject);
  assert.deepEqual(inj[0].files, CONTENT_FILES);
  assert.ok(inj.some((i) => i.files.includes('content/adapters/youtube.js') && !i.world));
  assert.ok(inj.some((i) => i.files.includes('main-world/youtube-main.js') && i.world === 'MAIN'));
  assert.ok(!inj.some((i) => i.files.some((f) => /netflix|spotify|prime/.test(f))));
});

test('route: injection is chosen per frame url (YouTube embeds on a third-party page, nocookie embeds)', async () => {
  _resetForTests();
  const manifest = JSON.parse((await import('node:fs')).readFileSync(new URL('../../extension/manifest.json', import.meta.url), 'utf8'));
  let injected = false;
  const c = fakeChrome({ tabs: act('https://blog.example.com/post'),
    handler: async () => { if (!injected) throw new Error('Receiving end does not exist.'); return okReply; },
    scripting: (o) => {
      injected = true;
      return o.func ? [
        { frameId: 0, result: 'https://blog.example.com/post' },
        { frameId: 4, result: 'https://www.youtube.com/embed/abc' },
        { frameId: 7, result: 'https://www.youtube-nocookie.com/embed/abc' },
        { frameId: 9, result: 'about:blank' },
      ] : [];
    } });
  c.runtime = { getManifest: () => manifest };
  assert.deepEqual(await route({ action: 'media.play', args: {} }, c), okReply);
  const inj = c.calls.filter((x) => x.inject && x.inject.files && x.inject.files !== CONTENT_FILES).map((x) => x.inject);
  const adapter = inj.find((i) => i.files.includes('content/adapters/youtube.js'));
  const main = inj.find((i) => i.files.includes('main-world/youtube-main.js'));
  assert.deepEqual(adapter.target.frameIds, [4, 7]);
  assert.deepEqual(main.target.frameIds, [4, 7]);
  assert.equal(main.world, 'MAIN');
  assert.ok(!inj.some((i) => i.files.some((f) => /netflix|spotify|prime/.test(f))));
});

test('manifest: YouTube adapter and its MAIN-world bridge also run in embed iframes (all_frames)', async () => {
  const m = JSON.parse((await import('node:fs')).readFileSync(new URL('../../extension/manifest.json', import.meta.url), 'utf8'));
  for (const e of m.content_scripts.filter((x) => x.matches.includes('*://*.youtube.com/*') && x.js.some((f) => /youtube/.test(f))))
    { assert.equal(e.all_frames, true, e.js.join()); assert.ok(e.matches.includes('*://*.youtube-nocookie.com/*'), e.js.join()); }
  assert.ok(m.host_permissions.includes('*://*.youtube-nocookie.com/*'));
});

// Fake content script for point.*: selection c3 at (10, 20).
const pointPage = (sel = { id: 'c3', role: 'link', label: 'L'.repeat(80) }) => async (tabId, msg) => {
  if (msg.action === 'point.state') return { ok: true, info: { selected: sel } };
  if (msg.action === 'point.locate') return { ok: true, info: { x: 10, y: 20 } };
  return { ok: true, info: { id: 'c3', role: 'link', label: 'synthetic' } };
};
function trustedChrome(handler, { attach = async () => {}, sendCommand } = {}) {
  const c = fakeChrome({ tabs: act(), handler });
  c.storage.local = { get: async () => ({ trustedInput: true }), set: async () => {} };
  c.permissions = { contains: async () => true };
  const cdp = [];
  c.debugger = { attach, detach: async () => {}, sendCommand: sendCommand ?? (async (t, m, p) => { cdp.push(p.type); }) };
  return { c, cdp };
}
const actions = (c) => c.calls.filter((x) => x.msg).map((x) => x.msg.action);

test('route point.click: synthetic click through the content script when trusted input is off', async () => {
  _resetForTests();
  const c = fakeChrome({ tabs: act(), handler: pointPage() });
  assert.deepEqual(await route({ action: 'point.click', args: {} }, c), { ok: true, info: { id: 'c3', role: 'link', label: 'synthetic' } });
  assert.deepEqual(actions(c), ['point.click']);
  assert.equal(c.calls[0].frameId, 0);
});

test('route point.click: trusted input clicks the located centre and reports the item', async () => {
  _resetForTests(); resetTrusted();
  const { c, cdp } = trustedChrome(pointPage());
  assert.deepEqual(await route({ action: 'point.click', args: {} }, c), { ok: true, info: { id: 'c3', role: 'link', label: 'L'.repeat(60) } });
  assert.deepEqual(actions(c), ['point.state', 'point.locate']);
  assert.deepEqual(cdp, ['mouseMoved', 'mousePressed', 'mouseReleased']);
  resetTrusted();
});

test('route point.click: trusted fallbacks (no selection, cannot attach) and a failed click is not repeated', async () => {
  _resetForTests(); resetTrusted();
  let t = trustedChrome(pointPage(null));
  await route({ action: 'point.click', args: {} }, t.c);
  assert.deepEqual(actions(t.c), ['point.state', 'point.click']);

  resetTrusted();
  t = trustedChrome(pointPage(), { attach: async () => { throw new Error('Another debugger is attached'); } });
  await route({ action: 'point.click', args: {} }, t.c);
  assert.deepEqual(actions(t.c), ['point.state', 'point.click']);

  resetTrusted();
  t = trustedChrome(pointPage(), { sendCommand: async () => { throw new Error('boom'); } });
  assert.deepEqual(await route({ action: 'point.click', args: {} }, t.c), { ok: false, error: 'unsupported', info: 'click_ignored' });
  assert.deepEqual(actions(t.c), ['point.state', 'point.locate']);
  resetTrusted();
});

test('route point.click: attaches before locating; a covered item gets one synthetic click instead', async () => {
  _resetForTests(); resetTrusted();
  const order = [];
  const page = pointPage();
  const t = trustedChrome(async (id, msg) => {
    order.push(msg.action);
    return msg.action === 'point.locate' ? { ok: false, error: 'unsupported', info: 'covered' } : page(id, msg);
  }, { attach: async () => { order.push('attach'); } });
  assert.equal((await route({ action: 'point.click', args: {} }, t.c)).info.label, 'synthetic');
  assert.deepEqual(order, ['point.state', 'attach', 'point.locate', 'point.click']);
  assert.deepEqual(t.cdp, []);
  resetTrusted();
});

test('route point.click: a missing content script is injected, then clicked once', async () => {
  _resetForTests();
  let n = 0;
  const c = fakeChrome({ tabs: act(), handler: async () => { if (n++ === 0) throw new Error('Receiving end does not exist.'); return okReply; } });
  assert.deepEqual(await route({ action: 'point.click', args: {} }, c), okReply);
  assert.ok(c.calls.some((x) => x.inject?.files?.includes('content/point.js')));
  assert.equal(n, 2);
});

test('route: a given tabId wins over the active tab; a closed tab is no_media', async () => {
  const sent = [];
  const api = { tabs: {
    get: async (id) => { if (id !== 7) throw new Error('No tab'); return { id: 7, url: 'https://a.test/' }; },
    query: async () => assert.fail('must not pick a tab'), sendMessage: async (id) => { sent.push(id); return { ok: true }; },
  } };
  assert.equal((await route({ action: 'point.state', args: {}, tabId: 7 }, api)).ok, true);
  assert.deepEqual(await route({ action: 'point.state', args: {}, tabId: 8 }, api), { ok: false, error: 'no_media' });
  assert.deepEqual(sent, [7]);
});
