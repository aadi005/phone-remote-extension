// Scroll handlers (PLAN 6.5). Classic script; plugs into content/core.js. Registered only in the frame
// that receives scroll.* (frame 0, see background/targets.js frameStrategy).
(() => {
  'use strict';
  const PR = globalThis.PR;
  if (!PR || PR.scroll) return;

  const FLING_DECAY = 0.95;       // per 16.67 ms frame
  const FLING_MIN_SPEED = 20;     // px/s, below this a fling ends
  const FRAME_MS = 1000 / 60;
  const MAX_DT = 100;             // clamp dt so a stalled tab does not jump
  const SCROLL_OVERFLOW = ['auto', 'scroll', 'overlay'];

  const hasLen = (el, axis) => (axis === 'x' ? el.scrollWidth > el.clientWidth + 1 : el.scrollHeight > el.clientHeight + 1);

  // ---- pure helpers (unit tested) ----
  // Parent step that crosses shadow roots (host) and same-origin iframes (frameElement).
  function parentOf(el) {
    if (!el) return null;
    if (el.parentElement) return el.parentElement;
    const p = el.parentNode;
    if (p && p.host) return p.host;
    try { return el.ownerDocument?.defaultView?.frameElement ?? null; } catch { return null; }
  }

  function isScrollable(el, axis, getStyle) {
    if (!el || !hasLen(el, axis)) return false;
    if (el.ownerDocument && el.ownerDocument.scrollingElement === el) return true; // a document's own viewport scroller
    const cs = getStyle(el);
    if (!cs) return false;
    return SCROLL_OVERFLOW.includes(axis === 'x' ? cs.overflowX : cs.overflowY);
  }

  // Nearest scrollable ancestor-or-self of el on axis, else root (document.scrollingElement), else null.
  function findScrollTarget(el, axis, opts = {}) {
    const getStyle = opts.getStyle ?? ((e) => globalThis.getComputedStyle(e));
    const root = opts.root !== undefined ? opts.root : (globalThis.document?.scrollingElement ?? null);
    const up = opts.parentOf ?? parentOf;
    for (let cur = el, n = 0; cur && n < 500; cur = up(cur), n++) {
      if (cur === root) break;
      if (isScrollable(cur, axis, getStyle)) return cur;
    }
    return root ?? null;
  }

  // Can el move further in the direction of delta on axis?
  function canScroll(el, axis, delta) {
    if (!el || !delta) return false;
    const pos = axis === 'x' ? el.scrollLeft : el.scrollTop;
    const max = axis === 'x' ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
    return delta > 0 ? pos < max - 0.5 : pos > 0.5;
  }

  // Chaining: first scrollable (self upward) that still has room in the direction of delta.
  function chainTarget(el, axis, delta, opts = {}) {
    const up = opts.parentOf ?? parentOf;
    const root = opts.root !== undefined ? opts.root : (globalThis.document?.scrollingElement ?? null);
    let cur = el;
    for (let n = 0; n < 500; n++) {
      const t = findScrollTarget(cur, axis, opts);
      if (!t) return null;
      if (canScroll(t, axis, delta)) return t;
      if (t === root) {
        // The document root can be inside an iframe: continue into the embedding page.
        const next = up(t);
        if (!next) return null;
        cur = next;
      } else {
        cur = up(t);
        if (!cur) return null;
      }
    }
    return null;
  }

  // Momentum: velocity after dt ms, and the distance covered in that step.
  const decay = (v, dtMs) => v * Math.pow(FLING_DECAY, dtMs / FRAME_MS);
  function flingStep(vx, vy, dtMs) {
    const dt = Math.max(0, Math.min(dtMs, MAX_DT));
    const dx = (vx * dt) / 1000;
    const dy = (vy * dt) / 1000;
    const nvx = decay(vx, dt);
    const nvy = decay(vy, dt);
    return { dx, dy, vx: nvx, vy: nvy, done: Math.hypot(nvx, nvy) < FLING_MIN_SPEED };
  }

  // ---- DOM side ----
  const styleOf = (e) => { try { return e.ownerDocument.defaultView.getComputedStyle(e); } catch { return null; } };
  const opts = { getStyle: styleOf };

  // Descend into same-origin iframes under (x, y).
  function deepElementAt(doc, x, y) {
    let el = doc.elementFromPoint(x, y);
    for (let n = 0; el && el.tagName === 'IFRAME' && n < 5; n++) {
      let inner = null;
      try {
        const d = el.contentDocument;
        const r = el.getBoundingClientRect();
        if (d) inner = d.elementFromPoint(x - r.left, y - r.top);
      } catch { /* cross-origin */ }
      if (!inner) break;
      el = inner;
    }
    return el;
  }

  function startElement(axis) {
    const a = document.activeElement;
    if (a && a !== document.body && a !== document.documentElement) {
      const t = findScrollTarget(a, axis, opts);
      if (t && t !== document.scrollingElement) return a;
    }
    return deepElementAt(document, innerWidth / 2, innerHeight / 2) ?? document.scrollingElement;
  }

  function scrollAxis(start, axis, delta) {
    const t = chainTarget(start, axis, delta, opts);
    if (!t) return 0;
    const before = axis === 'x' ? t.scrollLeft : t.scrollTop;
    t.scrollBy(axis === 'x' ? { left: delta, top: 0, behavior: 'instant' } : { left: 0, top: delta, behavior: 'instant' });
    const after = axis === 'x' ? t.scrollLeft : t.scrollTop;
    return after - before;
  }

  function scrollBy(dx, dy, start) {
    let moved = 0;
    if (dy) moved += Math.abs(scrollAxis(start ?? startElement('y'), 'y', dy));
    if (dx) moved += Math.abs(scrollAxis(start ?? startElement('x'), 'x', dx));
    return moved;
  }

  let fling = null; // {raf, vx, vy, last, startX, startY}
  const raf = (f) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(f) : setTimeout(() => f(Date.now()), 16));
  const caf = (id) => (typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame(id) : clearTimeout(id));

  function stopFling() {
    if (fling) { caf(fling.raf); fling = null; }
  }

  function startFling(vx, vy) {
    stopFling();
    if (Math.hypot(vx, vy) < FLING_MIN_SPEED) return;
    const f = { raf: 0, vx, vy, last: 0, sy: vy ? startElement('y') : null, sx: vx ? startElement('x') : null };
    fling = f;
    const tick = (now) => {
      if (fling !== f) return;
      const t = Number.isFinite(now) ? now : Date.now();
      const dt = f.last ? t - f.last : FRAME_MS;
      f.last = t;
      const s = flingStep(f.vx, f.vy, dt);
      let moved = 0;
      if (s.dy) moved += Math.abs(scrollAxis(f.sy ?? startElement('y'), 'y', s.dy));
      if (s.dx) moved += Math.abs(scrollAxis(f.sx ?? startElement('x'), 'x', s.dx));
      f.vx = s.vx; f.vy = s.vy;
      if (s.done || (!moved && (s.dx || s.dy))) { fling = null; return; } // end of content in every scroller
      f.raf = raf(tick);
    };
    f.raf = raf(tick);
  }

  function page(to) {
    const t = findScrollTarget(startElement('y'), 'y', opts);
    if (!t) return false;
    if (to === 'top') t.scrollTo({ top: 0, behavior: 'smooth' });
    else if (to === 'bottom') t.scrollTo({ top: t.scrollHeight, behavior: 'smooth' });
    else {
      const step = Math.max(40, t.clientHeight * 0.9) * (to === 'up' ? -1 : 1);
      const c = chainTarget(startElement('y'), 'y', step, opts) ?? t;
      c.scrollBy({ left: 0, top: step, behavior: 'smooth' });
    }
    return true;
  }

  PR.register('scroll', (action, args) => {
    switch (action) {
      case 'scroll.by':
        stopFling();
        scrollBy(args.dx || 0, args.dy || 0);
        return { ok: true };
      case 'scroll.fling':
        startFling(args.vx || 0, args.vy || 0);
        return { ok: true };
      case 'scroll.stop':
        stopFling();
        return { ok: true };
      case 'scroll.page':
        stopFling();
        return page(args.to) ? { ok: true } : { ok: false, error: 'unsupported', info: 'no scroll target' };
      default:
        return { ok: false, error: 'unsupported', info: action };
    }
  });

  PR.scroll = { findScrollTarget, isScrollable, canScroll, chainTarget, parentOf, flingStep, decay, FLING_MIN_SPEED, FLING_DECAY, stopFling };
})();
