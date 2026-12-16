import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedLocalKeys } from '../../extension/background/local-keys.js';
import { writeLocalKeys } from '../../scripts/local-keys.js';

const G = 'fake-gemini-' + 'a'.repeat(12), O = 'fake-router-' + 'b'.repeat(12);
const mk = (voice) => {
  const data = voice === undefined ? {} : { voice };
  return { data, get: async () => ({ ...data }), set: async (o) => { Object.assign(data, o); } };
};
const run = (file, st, status = 200) =>
  seedLocalKeys({ fetchFn: async () => ({ ok: status === 200, json: async () => file }), url: 'x', storage: st });

test('missing file (404 or fetch throws): no change, no throw', async () => {
  const st = mk();
  assert.equal(await run({}, st, 404), false);
  assert.equal(await seedLocalKeys({ fetchFn: async () => { throw new Error('nope'); }, url: 'x', storage: st }), false);
  assert.deepEqual(st.data, {});
});

test('bad file shapes are ignored', async () => {
  for (const f of [null, [], 'x', 5, {}, { geminiKey: 5 }]) { const st = mk(); assert.equal(await run(f, st), false); assert.deepEqual(st.data, {}); }
});

test('fills empty storage, provider gemini when gemini key present', async () => {
  const st = mk();
  assert.equal(await run({ geminiKey: G, openrouterKey: O }, st), true);
  assert.deepEqual(st.data.voice, { provider: 'gemini', geminiKey: G, openrouterKey: O });
});

test('openrouter only: provider openrouter', async () => {
  const st = mk();
  await run({ openrouterKey: O }, st);
  assert.deepEqual(st.data.voice, { provider: 'openrouter', openrouterKey: O });
});

test('never overwrites a saved key or provider; fills only empty ones', async () => {
  const st = mk({ provider: 'openrouter', geminiKey: '', openrouterKey: 'saved-key-123', model: 'm/x' });
  assert.equal(await run({ geminiKey: G, openrouterKey: O }, st), true);
  assert.deepEqual(st.data.voice, { provider: 'openrouter', geminiKey: G, openrouterKey: 'saved-key-123', model: 'm/x' });
  assert.equal(await run({ geminiKey: 'other-key-9999', openrouterKey: O }, st), false);
  assert.equal(st.data.voice.geminiKey, G);
});

test('invalid key in file is ignored, valid sibling still used', async () => {
  const st = mk();
  await run({ geminiKey: 'bad key!', openrouterKey: O }, st);
  assert.deepEqual(st.data.voice, { provider: 'openrouter', openrouterKey: O });
  const st2 = mk();
  assert.equal(await run({ geminiKey: 'short' }, st2), false);
  assert.deepEqual(st2.data, {});
});

test('never logs', async () => {
  const seen = [];
  const orig = {};
  for (const m of ['log', 'info', 'warn', 'error', 'debug']) { orig[m] = console[m]; console[m] = (...a) => seen.push(a); }
  try { await run({ geminiKey: G }, mk()); await run({ geminiKey: 'bad key' }, mk()); } finally { Object.assign(console, orig); }
  assert.deepEqual(seen, []);
});

test('writer: only non-empty keys, mode 0600, names only in output', () => {
  const d = mkdtempSync(join(tmpdir(), 'lk-'));
  try {
    writeFileSync(join(d, '.env'), `GEMINI_API_KEY=${G}\nOPENROUTER_API_KEY=\nOTHER=zzz\n`);
    const out = join(d, 'local-keys.json'), logs = [];
    assert.deepEqual(writeLocalKeys(join(d, '.env'), out, (m) => logs.push(m)), ['GEMINI_API_KEY']);
    assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), { geminiKey: G });
    assert.equal(statSync(out).mode & 0o777, 0o600);
    assert.match(logs.join('\n'), /GEMINI_API_KEY/);
    assert.ok(!logs.join('\n').includes(G));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('writer: no .env or no known keys -> no file', () => {
  const d = mkdtempSync(join(tmpdir(), 'lk-'));
  try {
    const out = join(d, 'local-keys.json');
    assert.deepEqual(writeLocalKeys(join(d, '.env'), out, () => {}), []);
    writeFileSync(join(d, '.env'), 'OTHER=1\nGEMINI_API_KEY=\n');
    assert.deepEqual(writeLocalKeys(join(d, '.env'), out, () => {}), []);
    assert.equal(existsSync(out), false);
  } finally { rmSync(d, { recursive: true, force: true }); }
});
