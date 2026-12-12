// Phone Scroll tab (PLAN 6.5, 7): touch pad (drag -> scroll.by per animation frame, flick -> scroll.fling),
// a vertical wheel strip, page/top/bottom buttons and an optional horizontal mode.
import { registerTab, sendCmd, haptic } from './app.js';

const SENS = 2.5;            // pad sensitivity
const WHEEL_SENS = 5;        // wheel strip sensitivity
const FLING_MIN = 150;       // px/s on the phone before a fling is sent
const VEL_WINDOW = 100;      // ms of history used for the release velocity
const TAP_MS = 250;
const TAP_PX = 8;
const MIN_SEND_GAP_MS = 1000 / 60; // cap scroll.by at ~60 sends/s (the host rate-limits commands); deltas accumulate
const TICK_PX = 48;          // haptic tick spacing while dragging

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

// True when a scroll.by may be sent now (>= the minimum gap since the last send).
export const paceOk = (now, last, gap = MIN_SEND_GAP_MS) => last === null || now - last >= gap - 0.5;

// Velocity (px/s) from [{t, x, y}] samples inside the last windowMs.
export function releaseVelocity(samples, now, windowMs = VEL_WINDOW) {
  const recent = samples.filter((s) => now - s.t <= windowMs);
  if (recent.length < 2) return { vx: 0, vy: 0 };
  const a = recent[0];
  const b = recent[recent.length - 1];
  const dt = (b.t - a.t) / 1000;
  return dt > 0 ? { vx: (b.x - a.x) / dt, vy: (b.y - a.y) / dt } : { vx: 0, vy: 0 };
}

registerTab({
  id: 'scroll', label: 'Scroll', icon: '↕',
  mount(root) {
    let natural = true;
    let horizontal = false;
    let gesture = 0;
    let pend = { dx: 0, dy: 0 };
    let rafId = 0;

    let lastSent = null;
    const flush = (force = false) => {
      rafId = 0;
      const t = performance.now();
      if (force !== true && !paceOk(t, lastSent)) { rafId = requestAnimationFrame(flush); return; } // keep accumulating
      const dx = Math.round(pend.dx);
      const dy = Math.round(pend.dy);
      if (!dx && !dy) return;
      pend.dx -= dx; pend.dy -= dy;
      lastSent = t;
      sendCmd('scroll.by', { dx: horizontal ? dx : 0, dy, g: gesture });
    };
    const queue = (dx, dy) => {
      pend.dx += dx; pend.dy += dy;
      if (!rafId) rafId = requestAnimationFrame(flush);
    };
    const dirSign = () => (natural ? -1 : 1);

    const pad = el('div', 'spad');
    pad.append(el('span', 'spad-hint', 'Drag to scroll, flick to fling, tap to stop'));
    const wheel = el('div', 'swheel');
    wheel.setAttribute('aria-label', 'Scroll wheel');
    wheel.append(el('span', 'swheel-hint', '↕'));

    // Shared drag controller for pad and wheel.
    const drag = (node, sens, allowFling) => {
      let id = null;
      let last = null;
      let start = null;
      let samples = [];
      let acc = 0;
      node.addEventListener('pointerdown', (e) => {
        if (id !== null) return;
        id = e.pointerId;
        try { node.setPointerCapture(id); } catch { /* ignore */ }
        last = { x: e.clientX, y: e.clientY };
        start = { x: e.clientX, y: e.clientY, t: performance.now() };
        samples = [{ t: start.t, x: e.clientX, y: e.clientY }];
        acc = 0;
        gesture += 1;
        pend = { dx: 0, dy: 0 };
        node.classList.add('active');
        sendCmd('scroll.stop');
        haptic(5);
        e.preventDefault();
      });
      node.addEventListener('pointermove', (e) => {
        if (e.pointerId !== id) return;
        const dx = e.clientX - last.x;
        const dy = e.clientY - last.y;
        last = { x: e.clientX, y: e.clientY };
        samples.push({ t: performance.now(), x: e.clientX, y: e.clientY });
        if (samples.length > 40) samples.shift();
        queue(dx * sens * dirSign(), dy * sens * dirSign());
        acc += Math.abs(dy) + (horizontal ? Math.abs(dx) : 0);
        if (acc >= TICK_PX) { acc %= TICK_PX; haptic(4); }
        e.preventDefault();
      });
      const end = (e) => {
        if (e.pointerId !== id) return;
        const now = performance.now();
        id = null;
        node.classList.remove('active');
        try { node.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
        if (rafId) { cancelAnimationFrame(rafId); flush(true); }
        if (e.type === 'pointercancel') { sendCmd('scroll.stop'); return; }
        const moved = Math.hypot(last.x - start.x, last.y - start.y);
        if (moved < TAP_PX && now - start.t < TAP_MS) return; // tap: the pointerdown already stopped any fling
        if (!allowFling) return;
        const v = releaseVelocity(samples, now);
        const vy = v.vy * sens * dirSign();
        const vx = horizontal ? v.vx * sens * dirSign() : 0;
        if (Math.hypot(vx, vy) > FLING_MIN) sendCmd('scroll.fling', { vx, vy, g: gesture });
      };
      node.addEventListener('pointerup', end);
      node.addEventListener('pointercancel', end);
      node.addEventListener('contextmenu', (e) => e.preventDefault());
    };
    drag(pad, SENS, true);
    drag(wheel, WHEEL_SENS, true);

    const btn = (label, to) => {
      const b = el('button', 'btn sbtn', label);
      b.type = 'button';
      b.addEventListener('click', () => { haptic(); sendCmd('scroll.page', { to }); });
      return b;
    };
    const toggle = (label, init, on) => {
      const l = el('label', 'stoggle');
      const c = el('input');
      c.type = 'checkbox'; c.checked = init;
      c.addEventListener('change', () => { haptic(5); on(c.checked); });
      l.append(c, el('span', '', label));
      return l;
    };

    const main = el('div', 'smain');
    main.append(pad, wheel);
    const row1 = el('div', 'mrow');
    row1.append(btn('⤒ Top', 'top'), btn('⤓ Bottom', 'bottom'));
    const row2 = el('div', 'mrow');
    row2.append(btn('▲ Page up', 'up'), btn('▼ Page down', 'down'));
    const opts = el('div', 'sopts');
    opts.append(
      toggle('Natural scrolling', true, (v) => { natural = v; }),
      toggle('Horizontal', false, (v) => { horizontal = v; pad.classList.toggle('horiz', v); }),
    );
    root.append(main, row1, row2, opts);
  },
});
