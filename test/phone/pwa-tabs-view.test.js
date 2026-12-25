// T18: Tabs tab helpers, PWA manifest/icons/CSP, and the service worker's caching rules (run in a vm with fakes).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fmtZoom, parseTabList } from '../../phone/tabs-view.js';

const read = (p) => readFileSync(new URL(`../../phone/${p}`, import.meta.url));

test('fmtZoom / parseTabList', () => {
  assert.equal(fmtZoom(1.25), '125%');
  assert.equal(fmtZoom(0.33), '33%');
  assert.equal(fmtZoom(undefined), '100%');
  assert.deepEqual(parseTabList(null), { zoom: 1, tabs: [] });
  const r = parseTabList({ zoom: 1.5, tabs: [{ id: 1, title: 'A', active: true, audible: false }, { id: 'x' }, null, { id: 2, active: 'yes' }] });
  assert.equal(r.zoom, 1.5);
  assert.deepEqual(r.tabs, [{ id: 1, title: 'A', active: true, audible: false }, { id: 2, title: 'Untitled', active: false, audible: false }]);
});

test('manifest, icons, CSP', () => {
  const m = JSON.parse(read('manifest.webmanifest'));
  assert.equal(m.name, 'Phone Remote');
  assert.equal(m.display, 'standalone');
  assert.equal(m.start_url, '/');
  assert.ok(!m.start_url.includes('#'));
  assert.deepEqual(m.icons.map((i) => i.sizes), ['192x192', '512x512', '512x512']);
  assert.ok(m.icons.some((i) => i.purpose === 'maskable'));
  for (const i of m.icons) {
    const b = read(i.src);
    assert.deepEqual([...b.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    assert.equal(b.readUInt32BE(16), Number(i.sizes.split('x')[0]));
  }
  const css = read('styles.css').toString();
  assert.ok(css.includes(`--bg: ${m.background_color}`));
  const html = read('index.html').toString();
  assert.match(html, /rel="manifest" href="manifest.webmanifest"/);
  assert.ok(html.includes(`content="${m.theme_color}"`));
  assert.match(read('_headers').toString(), /manifest-src 'self'; worker-src 'self'/);
});

function loadSw() {
  const listeners = {};
  const store = new Map();
  const cache = { put: async (k, v) => store.set(k, v), match: async (k) => store.get(k), add: async () => {} };
  const ctx = {
    self: { location: { origin: 'https://r.test' }, addEventListener: (t, f) => { listeners[t] = f; }, skipWaiting: async () => {}, clients: { claim: async () => {} } },
    caches: { open: async () => cache, keys: async () => [], delete: async () => true },
    Request: class { constructor(u) { this.url = u; } },
    URL, fetch: async () => { throw new Error('offline'); },
  };
  ctx.self.self = ctx.self;
  vm.runInNewContext(`${read('sw.js')}\nthis.__fn = { cacheKeyFor };`, { ...ctx, self: ctx.self });
  return { listeners, store, ctx };
}

test('sw: only same-origin GET without a query is cacheable', () => {
  const { ctx } = loadSw();
  const sandbox = { ...ctx }; sandbox.self = ctx.self;
  const run = vm.runInNewContext(`${read('sw.js')};cacheKeyFor`, sandbox);
  const k = (url, method = 'GET') => run({ url, method });
  assert.equal(k('https://r.test/app.js'), '/app.js');
  assert.equal(k('https://r.test/'), '/');
  assert.equal(k('https://r.test/?env=dev'), null);
  assert.equal(k('https://r.test/x.js?k=secret'), null);
  assert.equal(k('https://other.test/app.js'), null);
  assert.equal(k('https://r.test/app.js', 'POST'), null);
  assert.equal(k('https://r.test/dev/spike.js'), null);
  assert.ok(!/#/.test(read('sw.js').toString().match(/const SHELL[\s\S]*?\];/)[0]));
});

test('sw: network-first, falls back to cache offline, ignores cross-origin', async () => {
  const { listeners, store, ctx } = loadSw();
  const fire = (req) => { let p; listeners.fetch({ request: req, respondWith: (x) => { p = x; } }); return p; };
  assert.equal(fire({ url: 'https://other.test/x', method: 'GET', mode: 'cors' }), undefined);
  store.set('/app.js', 'CACHED');
  assert.equal(await fire({ url: 'https://r.test/app.js', method: 'GET', mode: 'cors' }), 'CACHED');
  store.set('/', 'SHELL');
  assert.equal(await fire({ url: 'https://r.test/?x=1#k', method: 'GET', mode: 'navigate' }), 'SHELL');
  assert.equal(ctx.self.location.origin, 'https://r.test');
});

test('sw: /index.html is not precached (redirected response) and offline navigation to it gets the cached /', async () => {
  const sw = read('sw.js').toString();
  assert.ok(!/'\/index\.html'/.test(sw.match(/const SHELL = \[([\s\S]*?)\];/)[1]));
  assert.match(sw, /VERSION = 'v10'/);
  for (const f of ['help.html', 'privacy.html']) assert.ok(!/href="index\.html"/.test(read(f).toString()), f);
  const { listeners, store } = loadSw();
  const fire = (req) => { let p; listeners.fetch({ request: req, respondWith: (x) => { p = x; } }); return p; };
  store.set('/', 'SHELL'); store.set('/index.html', 'REDIRECTED');
  assert.equal(await fire({ url: 'https://r.test/index.html', method: 'GET', mode: 'navigate' }), 'SHELL');
});

test('sw SHELL covers the static import graph of every module the page loads', () => {
  const shell = new Set(read('sw.js').toString().match(/const SHELL = \[([\s\S]*?)\];/)[1].match(/'[^']+'/g).map((s) => s.slice(1, -1)));
  const seen = new Set();
  const walk = (path) => {
    if (seen.has(path)) return;
    seen.add(path);
    const src = read(path.slice(1)).toString();
    for (const m of src.matchAll(/^\s*(?:import|export)\s[^;]*?from\s+'(\.[^']+)'/gm)) walk(new URL(m[1], `http://x${path}`).pathname);
    for (const m of src.matchAll(/^import\s+'(\.[^']+)'/gm)) walk(new URL(m[1], `http://x${path}`).pathname);
  };
  for (const m of read('index.html').toString().matchAll(/<script[^>]*\ssrc="([^"]+)"/g)) walk(`/${m[1]}`);
  assert.ok(seen.size > 15);
  for (const p of seen) assert.ok(shell.has(p), `${p} is imported but missing from SHELL in phone/sw.js`);
});

test('_headers: one CSP for /* allows same-origin connect (sw precache); /dev/ rule has no second CSP', () => {
  const h = read('_headers').toString();
  assert.equal((h.match(/Content-Security-Policy:/g) || []).length, 1);
  assert.match(h, /connect-src 'self' /);
});
