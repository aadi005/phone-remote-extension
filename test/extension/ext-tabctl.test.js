// T18: tab.* / zoom.* handling in the service worker with a fake chrome.tabs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { route, _resetForTests } from '../../extension/background/router.js';
import { stepZoom, summarizeTabs, ZOOM_PRESETS } from '../../extension/background/tabctl.js';
import { encode } from '../../shared/protocol.js';

function fake(tabs, zoom = 1) {
  const calls = [];
  const z = { v: zoom };
  return {
    calls,
    tabs: {
      query: async (q) => (q.active ? tabs.filter((t) => t.active) : tabs),
      update: async (id, o) => { calls.push(['update', id, o]); const t = tabs.find((x) => x.id === id); if (!t) throw new Error('No tab'); return t; },
      getZoom: async () => z.v,
      setZoom: async (id, f) => { calls.push(['setZoom', id, f]); z.v = f === 0 ? 1 : f; },
    },
    scripting: { executeScript: async () => { throw new Error('should not inject'); } },
    storage: { session: { get: async () => ({}), set: async () => {} } },
  };
}
const T = () => [
  { id: 1, index: 0, title: 'One', active: false, audible: true },
  { id: 2, index: 1, title: 'Two', active: true, audible: false },
  { id: 3, index: 2, active: false, audible: false },
];

test('tab.list returns compact tabs and zoom; missing titles become Untitled', async () => {
  _resetForTests();
  const r = await route({ action: 'tab.list', args: {} }, fake(T(), 1.25));
  assert.equal(r.ok, true);
  assert.deepEqual(r.info.tabs.map((t) => [t.id, t.title, t.active, t.audible]),
    [[1, 'One', false, true], [2, 'Two', true, false], [3, 'Untitled', false, false]]);
  assert.equal(r.info.zoom, 1.25);
});

test('tab.activate / next / prev (wrap-around)', async () => {
  _resetForTests();
  let c = fake(T());
  assert.deepEqual(await route({ action: 'tab.activate', args: { id: 3 } }, c), { ok: true });
  assert.deepEqual(c.calls[0], ['update', 3, { active: true }]);
  assert.equal((await route({ action: 'tab.activate', args: { id: 99 } }, c)).ok, false);
  c = fake(T());
  await route({ action: 'tab.next', args: {} }, c);
  assert.deepEqual(c.calls[0], ['update', 3, { active: true }]);
  const ts = T(); ts[1].active = false; ts[0].active = true;
  c = fake(ts);
  await route({ action: 'tab.prev', args: {} }, c);
  assert.deepEqual(c.calls[0], ['update', 3, { active: true }]); // wraps to last
  c = fake([{ id: 1, index: 0, active: true }]);
  assert.deepEqual(await route({ action: 'tab.next', args: {} }, c), { ok: true });
  assert.equal(c.calls.length, 0);
});

test('zoom in/out/reset/set', async () => {
  _resetForTests();
  let c = fake(T(), 1);
  assert.deepEqual(await route({ action: 'zoom.in', args: {} }, c), { ok: true, info: { zoom: 1.1 } });
  c = fake(T(), 1);
  assert.deepEqual(await route({ action: 'zoom.out', args: {} }, c), { ok: true, info: { zoom: 0.9 } });
  c = fake(T(), 2);
  assert.deepEqual(await route({ action: 'zoom.reset', args: {} }, c), { ok: true, info: { zoom: 1 } });
  assert.deepEqual(c.calls[0], ['setZoom', 2, 0]);
  assert.deepEqual(await route({ action: 'zoom.set', args: { factor: 1.5 } }, c), { ok: true, info: { zoom: 1.5 } });
  // pages that cannot be zoomed
  c = fake(T());
  c.tabs.setZoom = async () => { throw new Error('Cannot zoom chrome://'); };
  assert.deepEqual(await route({ action: 'zoom.in', args: {} }, c), { ok: false, error: 'restricted_page' });
});

test('stepZoom stays within 0.25..5', () => {
  assert.equal(stepZoom(5, 1), 5);
  assert.equal(stepZoom(0.25, -1), 0.25);
  assert.equal(stepZoom(1.2, 1), 1.25);
  assert.equal(stepZoom(1.2, -1), 1.1);
  assert.equal(ZOOM_PRESETS[0], 0.25);
});

test('summarizeTabs keeps the ack under the size cap and keeps the active tab', () => {
  const many = Array.from({ length: 200 }, (_, i) => ({ id: i + 1, title: '日本語のタイトル'.repeat(10), active: i === 199, audible: false }));
  const s = summarizeTabs(many, 1);
  assert.ok(s.tabs.length < 200 && s.tabs.some((t) => t.active));
  assert.doesNotThrow(() => encode('ack', { ok: true, info: s }, 'abc'));
  assert.ok(s.tabs.every((t) => t.title.length <= 40));
});

test('summarizeTabs keeps long titles when they fit, and shortens before dropping tabs', () => {
  const long = 'Blinkit System Design | Zepto System Design | Quick commerce architecture explained';
  const few = summarizeTabs([{ id: 1, title: long, active: true }, { id: 2, title: '' }], 1);
  assert.equal(few.tabs[0].title, long);
  assert.equal(few.tabs[1].title, 'Untitled');
  const mid = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, title: 'x'.repeat(100), active: i === 0 }));
  const s = summarizeTabs(mid, 1);
  assert.equal(s.tabs.length, 30, 'all 30 tabs kept by shortening titles');
  assert.ok(s.tabs[0].title.length < 100);
});

test('nav.*: SW only, on the active or given tab; no history and restricted pages are clean errors', async () => {
  _resetForTests();
  const api = (url = 'https://a.test/') => {
    const c = fake([{ id: 1, index: 0, active: false, url }, { id: 2, index: 1, active: true, url }]);
    const nav = (name) => async (id) => { c.calls.push([name, id]); };
    Object.assign(c.tabs, { get: async (id) => ({ id, url, status: 'complete' }), goBack: nav('goBack'), goForward: nav('goForward'), reload: nav('reload') });
    return c;
  };
  const c = api();
  for (const action of ['nav.back', 'nav.forward', 'nav.reload']) assert.deepEqual(await route({ action, args: {} }, c), { ok: true });
  assert.deepEqual(await route({ action: 'nav.reload', args: {}, tabId: 1 }, c), { ok: true });
  assert.deepEqual(c.calls, [['goBack', 2], ['goForward', 2], ['reload', 2], ['reload', 1]]);
  c.tabs.goForward = async () => { throw new Error('Cannot find a next page in history.'); };
  assert.deepEqual(await route({ action: 'nav.forward', args: {} }, c), { ok: false, error: 'unsupported', info: 'no_history' });
  c.tabs.goBack = async () => { throw new Error('No tab with id: 2.'); };
  assert.deepEqual(await route({ action: 'nav.back', args: {} }, c), { ok: false, error: 'unsupported' });
  const r = api('chrome://settings');
  assert.deepEqual(await route({ action: 'nav.reload', args: {} }, r), { ok: false, error: 'restricted_page' });
  assert.equal(r.calls.length, 0);
  // back/forward need no page access: Forward still works after Back lands on the New Tab page
  for (const action of ['nav.back', 'nav.forward']) assert.deepEqual(await route({ action, args: {} }, r), { ok: true });
  assert.deepEqual(r.calls, [['goBack', 2], ['goForward', 2]]);
});
