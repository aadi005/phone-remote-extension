import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('../../extension/vendor/qrcode.js', import.meta.url), 'utf8');

test('vendored qrcode.js works as a classic script', () => {
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(src + '\n;globalThis.__qr = qrcode;', sandbox);
  const qrcode = sandbox.__qr;
  assert.equal(typeof qrcode, 'function');
  const qr = qrcode(0, 'M');
  qr.addData('https://phone-remote.phone-remote-extension.workers.dev/#r=abc&k=def');
  qr.make();
  assert.ok(qr.getModuleCount() > 0);
  assert.match(qr.createSvgTag({ cellSize: 4 }), /^<svg/);
  assert.match(qr.createDataURL(4), /^data:image\/gif;base64,/);
});
