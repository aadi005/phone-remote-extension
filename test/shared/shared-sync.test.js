import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';

const root = new URL('../../', import.meta.url);
const files = readdirSync(new URL('shared/', root)).filter((f) => f.endsWith('.js'));

test('extension/shared and phone/shared match shared/', () => {
  assert.ok(files.length >= 3);
  for (const dest of ['extension/shared/', 'phone/shared/']) {
    if (!existsSync(new URL(dest.replace('shared/', ''), root))) continue; // folder not ported yet
    for (const f of files) {
      assert.equal(
        readFileSync(new URL(dest + f, root), 'utf8'),
        readFileSync(new URL('shared/' + f, root), 'utf8'),
        dest + f,
      );
    }
  }
});

test('shared files do not import each other or use DOM/Node-only APIs', () => {
  for (const f of files) {
    const src = readFileSync(new URL('shared/' + f, root), 'utf8').replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(src, /^\s*import\s/m, f);
    assert.doesNotMatch(src, /\brequire\(|\bprocess\.|\bBuffer\b|\bwindow\b|\bdocument\./, f);
  }
});
