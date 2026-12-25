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
