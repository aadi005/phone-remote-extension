// content/scroll.js: findScrollTarget, chaining, fling math and handlers (node:vm with stub elements).
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const src = (f) => readFileSync(new URL(`../../extension/content/${f}`, import.meta.url), 'utf8');
const j = (x) => JSON.parse(JSON.stringify(x));

// Stub element: parent chain, scroll metrics, overflow style.
function box({ parent = null, sh = 100, ch = 100, sw = 100, cw = 100, top = 0, left = 0, oy = 'visible', ox = 'visible' } = {}) {
  const e = {
    parentElement: parent, scrollHeight: sh, clientHeight: ch, scrollWidth: sw, clientWidth: cw,
    scrollTop: top, scrollLeft: left, style: { overflowY: oy, overflowX: ox }, calls: [],
    scrollBy({ left: l = 0, top: t = 0 }) {
      e.calls.push({ l, t });
      e.scrollTop = Math.max(0, Math.min(e.scrollHeight - e.clientHeight, e.scrollTop + t));
      e.scrollLeft = Math.max(0, Math.min(e.scrollWidth - e.clientWidth, e.scrollLeft + l));
    },
  };
  return e;
}

function env() {
  const root = box({ sh: 5000, ch: 800, sw: 800, cw: 800 });
  root.ownerDocument = { scrollingElement: root, defaultView: { getComputedStyle: (e) => e.style } };
  const ctx = {
    console, Math, Date, Number, Object, Set, Map, Promise, Infinity, JSON, String, Array,
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
    innerWidth: 800, innerHeight: 800, navigator: {},
    chrome: { runtime: { id: 'x', sendMessage: (m, cb) => cb?.(), onMessage: { addListener() {} } } },
    getComputedStyle: (e) => e.style,
  };
  ctx.document = { scrollingElement: root, activeElement: null, body: {}, documentElement: {}, elementFromPoint: () => root };
  ctx.self = ctx; ctx.top = ctx;
  vm.createContext(ctx);
  vm.runInContext(src('core.js'), ctx);
  vm.runInContext(src('scroll.js'), ctx);
  const own = (e) => { e.ownerDocument = root.ownerDocument; return e; };
  return { ctx, PR: ctx.PR, S: ctx.PR.scroll, root, own };
}

test('findScrollTarget: nearest scrollable ancestor, overflow and size rules', () => {
  const { S, root, own } = env();
  const panel = own(box({ parent: root, sh: 500, ch: 100, oy: 'auto' }));
  const child = own(box({ parent: panel }));
  assert.equal(S.findScrollTarget(child, 'y'), panel);
  assert.equal(S.findScrollTarget(panel, 'y'), panel);
  assert.equal(S.findScrollTarget(child, 'x'), root); // panel not horizontally scrollable
  const hidden = own(box({ parent: root, sh: 500, ch: 100, oy: 'hidden' }));
  assert.equal(S.findScrollTarget(hidden, 'y'), root);
  const tiny = own(box({ parent: root, sh: 101, ch: 100, oy: 'scroll' })); // within the 1px slack
  assert.equal(S.findScrollTarget(tiny, 'y'), root);
  const ov = own(box({ parent: root, sh: 300, ch: 100, oy: 'overlay' }));
  assert.equal(S.findScrollTarget(ov, 'y'), ov);
  const h = own(box({ parent: root, sw: 900, cw: 100, ox: 'auto' }));
  assert.equal(S.findScrollTarget(h, 'x'), h);
  assert.equal(S.findScrollTarget(null, 'y'), root);
});

test('findScrollTarget: crosses shadow hosts and honours injected options', () => {
  const { S, root, own } = env();
  const host = own(box({ parent: root, sh: 400, ch: 100, oy: 'auto' }));
  const inShadow = own(box({ parent: null }));
  inShadow.parentNode = { host };
  assert.equal(S.findScrollTarget(inShadow, 'y'), host);
  const e = box({ sh: 400, ch: 100 });
  assert.equal(S.findScrollTarget(e, 'y', { getStyle: () => ({ overflowY: 'auto' }), root: null }), e);
});

test('chainTarget: skips scrollers at their boundary', () => {
  const { S, root, own } = env();
  const outer = own(box({ parent: root, sh: 600, ch: 200, oy: 'auto', top: 100 }));
  const inner = own(box({ parent: outer, sh: 400, ch: 100, oy: 'auto', top: 300 })); // at bottom
  assert.equal(S.chainTarget(inner, 'y', 50), outer);  // inner is at the end going down
  assert.equal(S.chainTarget(inner, 'y', -50), inner); // room going up
  outer.scrollTop = 400; // outer at bottom too
  assert.equal(S.chainTarget(inner, 'y', 50), root);
  root.scrollTop = 4200;
  assert.equal(S.chainTarget(inner, 'y', 50), null);   // nothing left anywhere
});

test('fling math: decay per 16.67 ms, stop threshold, dt clamp', () => {
  const { S } = env();
  assert.ok(Math.abs(S.decay(1000, 1000 / 60) - 950) < 1e-6);
  assert.ok(Math.abs(S.decay(1000, 2000 / 60) - 902.5) < 1e-6);
  const s = S.flingStep(1000, 0, 1000 / 60);
  assert.ok(Math.abs(s.dy) < 1e-9 && Math.abs(s.dx - 1000 / 60) < 1e-6 && !s.done);
  assert.equal(S.flingStep(21, 0, 1000 / 60).done, true); // 21 * .95 = 19.95 < 20
  assert.equal(S.flingStep(1000, 0, 5000).dx, 100);       // dt clamped to 100 ms
  // total distance of a decaying fling is bounded (geometric series)
  let v = 2000, d = 0, n = 0;
  for (; n < 2000; n++) { const st = S.flingStep(v, 0, 1000 / 60); d += st.dx; v = st.vx; if (st.done) break; }
  assert.ok(n < 200 && d > 0 && d < 2000 * (1 / 60) / 0.05);
});

test('handler: scroll.by chains and scroll.stop / page work', async () => {
  const { ctx, PR, root, own } = env();
  const panel = own(box({ parent: root, sh: 400, ch: 100, oy: 'auto', top: 280 }));
  ctx.document.elementFromPoint = () => panel;
  assert.deepEqual(j(await PR.dispatch('scroll.by', { dx: 0, dy: 100, g: 1 })), { ok: true });
  assert.equal(panel.scrollTop, 300);      // clamped at its end
  assert.equal(root.scrollTop, 0);         // not chained: the panel still moved this step
  await PR.dispatch('scroll.by', { dx: 0, dy: 100 });
  assert.equal(root.scrollTop, 100);       // now chained to the window
  await PR.dispatch('scroll.by', { dx: 0, dy: -50 });
  assert.equal(panel.scrollTop, 250);      // other direction goes to the panel
  assert.deepEqual(j(await PR.dispatch('scroll.stop', {})), { ok: true });
  assert.equal((await PR.dispatch('scroll.bogus', {})).ok, false);
  const c = [];
  root.scrollTo = (o) => c.push(o);
  root.scrollBy = (o) => c.push(o);
  ctx.document.elementFromPoint = () => root;
  await PR.dispatch('scroll.page', { to: 'top' });
  await PR.dispatch('scroll.page', { to: 'down' });
  assert.equal(c[0].top, 0);
  assert.equal(c[1].top, 720);
});

test('handler: fling runs on raf, stops on scroll.stop and at the end', async () => {
  const { ctx, PR, root, own } = env();
  const frames = [];
  let t = 0;
  ctx.requestAnimationFrame = (f) => { frames.push(f); return frames.length; };
  ctx.cancelAnimationFrame = (id) => { frames[id - 1] = null; };
  const run = () => { const f = frames.pop(); if (f) { t += 16.67; f(t); return true; } return false; };
  await PR.dispatch('scroll.fling', { vx: 0, vy: 3000 });
  assert.equal(root.scrollTop, 0);
  run(); run();
  assert.ok(root.scrollTop > 50);
  const mid = root.scrollTop;
  await PR.dispatch('scroll.stop', {});
  assert.equal(run(), false);
  assert.equal(root.scrollTop, mid);
  // fling into the bottom ends by itself
  root.scrollTop = 4190;
  await PR.dispatch('scroll.fling', { vx: 0, vy: 5000 });
  let n = 0;
  while (run() && n++ < 50) { /* drain */ }
  assert.equal(root.scrollTop, 4200);
  assert.ok(n < 50);
  void own;
});

test('load guard: second load keeps the first registration', () => {
  const { ctx, PR, S } = env();
  vm.runInContext(src('scroll.js'), ctx);
  assert.equal(ctx.PR.scroll, S);
  assert.equal(ctx.PR, PR);
});
