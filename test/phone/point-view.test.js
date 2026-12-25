import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pointLabel } from '../../phone/point-logic.js';

test('pointLabel: role and label, edge, and junk from the wire', () => {
  assert.equal(pointLabel({ id: 'c1', role: 'link', label: 'Home' }), 'link · Home');
  assert.equal(pointLabel({ id: 'c2', role: 'button', label: '' }), 'button');
  assert.equal(pointLabel({ edge: true }), 'nothing further that way');
  for (const x of [undefined, null, 'trusted_click', 5, {}, { role: 7, label: {} }]) assert.equal(pointLabel(x), '');
});

test('the page loads the Point tab', () => {
  assert.match(readFileSync(new URL('../../phone/index.html', import.meta.url), 'utf8'), /src="point\.js"/);
});

test('Back / Forward / Reload: rows, then point.show again only after a success', async () => {
  const src = readFileSync(new URL('../../phone/point.js', import.meta.url), 'utf8').replace(/^import .*$/gm, '');
  const el = () => ({ kids: [], attrs: {}, on: {}, append(...k) { this.kids.push(...k); }, setAttribute(n, v) { this.attrs[n] = v; }, addEventListener(t, f) { this.on[t] = f; } });
  const sent = [];
  let tab, ok = true;
  new Function('registerTab', 'sendCmd', 'haptic', 'pointLabel', 'document', src)(
    (t) => { tab = t; }, async (a) => { sent.push(a); return { ok }; }, () => {}, () => '', { createElement: el });
  const root = el();
  tab.mount(root);
  const buttons = root.kids[0].kids;
  assert.deepEqual(buttons.map((b) => [b.textContent, b.attrs['aria-label']]), [['←', 'Back'], ['→', 'Forward'], ['↻', 'Reload']]);
  const tap = async (b) => { sent.length = 0; b.on.click(); await new Promise((r) => setImmediate(r)); return [...sent]; };
  tab.enter();
  assert.deepEqual(await tap(buttons[0]), ['nav.back', 'point.show']);
  assert.deepEqual(await tap(buttons[2]), ['nav.reload', 'point.show']);
  ok = false;
  assert.deepEqual(await tap(buttons[1]), ['nav.forward']);
  ok = true;
  tab.leave();
  assert.deepEqual(await tap(buttons[0]), ['nav.back']);
});
