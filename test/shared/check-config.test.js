import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { checkConfigText } from '../../scripts/check-config.js';

const SRC = new URL('../../extension', import.meta.url).pathname;

test('shipped config defaults to prod with no localhost', () => {
  checkConfigText(fs.readFileSync(path.join(SRC, 'config.js'), 'utf8'));
});

test('checkConfigText rejects dev default and localhost prod endpoints', () => {
  const good = fs.readFileSync(path.join(SRC, 'config.js'), 'utf8');
  assert.throws(() => checkConfigText(good.replace("DEFAULT_ENV = 'prod'", "DEFAULT_ENV = 'dev'")), /must be 'prod'/);
  assert.throws(() => checkConfigText(good.replace('wss://phone-remote-signal.phone-remote-extension.workers.dev', 'ws://localhost:8787')), /localhost/);
});
