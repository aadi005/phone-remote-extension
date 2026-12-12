// Small phone-UI logic: wake lock races, keyboard send remainder, scroll pacing, forget button, scroll.by toasts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWakeLock } from '../../phone/wakelock.js';
import { afterSend, sendChunks, failureNote } from '../../phone/keyboard.js';
import { createRefresher } from '../../phone/tabs-view.js';
import { paceOk } from '../../phone/scroll.js';
import { renderScreen } from '../../phone/screens.js';

const mkLock = () => { const l = { released: 0, release: async () => { l.released++; }, addEventListener(t, f) { l.on = f; } }; return l; };

test('wake lock: released when no longer wanted by the time request() resolves; no overlapping requests', async () => {
  let want = true; let calls = 0; const locks = []; let resolve;
  const w = createWakeLock({ request: () => { calls++; return new Promise((r) => { resolve = (l) => r(l); }); }, wanted: () => want });
  const a = w.acquire(); const b = w.acquire();
  assert.equal(calls, 1);
  want = false; // screen left 'connected' while the request was pending
  const l = mkLock(); locks.push(l); resolve(l);
  await a; await b;
  assert.equal(l.released, 1);
  assert.equal(w.held, false);
  want = true;
  const p = w.acquire(); const l2 = mkLock(); resolve(l2); await p;
  assert.equal(w.held, true);
  l2.on(); assert.equal(w.held, false); // the browser released it
  const p3 = w.acquire(); const l3 = mkLock(); resolve(l3); await p3;
  w.release(); assert.equal(l3.released, 1); assert.equal(w.held, false);
});

test('keyboard: only the text that was sent is cleared', () => {
  assert.equal(afterSend('hello', 'hello'), '');
  assert.equal(afterSend('hello wor', 'hello'), ' wor');
  assert.equal(afterSend('changed', 'hello'), 'changed');
});

test('keyboard: a partial send removes the delivered part so a resend does not type it twice', async () => {
  const text = 'aaaa bbbb cccc';
  const parts = [];
  const flaky = async (p) => { parts.push(p); return parts.length >= 2 ? { ok: false, error: 'timeout' } : { ok: true }; };
  const r = await sendChunks(text, flaky, () => ['aaaa ', 'bbbb ', 'cccc']);
  assert.deepEqual(r, { ok: false, delivered: 'aaaa ' });
  assert.equal(afterSend(text, r.delivered), 'bbbb cccc'); // what stays in the textarea
  const all = await sendChunks(text, async () => ({ ok: true }), () => ['aaaa ', 'bbbb ', 'cccc']);
  assert.deepEqual(all, { ok: true, delivered: text });
  assert.deepEqual(await sendChunks('x', async () => undefined), { ok: false, delivered: '' });
  assert.match(failureNote(5, false), /first 5 characters/);
  assert.match(failureNote(0, false), /Nothing was sent/);
  assert.match(failureNote(9, true), /Enter failed/);
});

test('tabs: a refresh requested while one is in flight queues exactly one more', async () => {
  let calls = 0;
  let release;
  const load = () => { calls++; return calls === 1 ? new Promise((r) => { release = r; }) : Promise.resolve(); };
  const refresh = createRefresher(load);
  const first = refresh();
  refresh(); refresh(); // activate / next fired while the first list request was pending
  assert.equal(calls, 1);
  release();
  await first;
  assert.equal(calls, 2); // one extra, not two
  await refresh();
  assert.equal(calls, 3);
});

test('scroll: scroll.by is paced to about 60 per second', () => {
  assert.equal(paceOk(100, null), true);
  assert.equal(paceOk(105, 100), false);
  assert.equal(paceOk(117, 100), true);
  const sends = []; let last = null;
  for (let t = 0; t < 1000; t += 8.3) if (paceOk(t, last)) { sends.push(t); last = t; } // 120 Hz display
  assert.ok(sends.length <= 62 && sends.length >= 50, String(sends.length));
});

test('screens: "Forget this laptop" calls forget() without the click event', () => {
  const mk = (tag) => { const n = { tag, kids: [], attrs: {}, listeners: {}, append(...k) { n.kids.push(...k); }, replaceChildren(...k) { n.kids = k; },
    setAttribute(k, v) { n.attrs[k] = v; }, addEventListener(t, f) { n.listeners[t] = f; } }; return n; };
  globalThis.document = { createElement: mk, createTextNode: (t) => t };
  const root = mk('root');
  const calls = [];
  renderScreen(root, { name: 'host_absent', remembered: true }, { retry() {}, forget: (...a) => calls.push(a) });
  const forget = root.kids.find((n) => n && n.kids && n.kids.includes('Forget this laptop'));
  forget.listeners.click({ type: 'click' });
  assert.deepEqual(calls, [[]]);
  delete globalThis.document;
});
