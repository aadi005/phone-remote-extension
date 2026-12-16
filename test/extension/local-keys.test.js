import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedLocalKeys } from '../../extension/background/local-keys.js';
import { createHash } from 'node:crypto';
import { writeLocalKeys } from '../../scripts/local-keys.js';

const G = 'fake-gemini-' + 'a'.repeat(12), O = 'fake-router-' + 'b'.repeat(12);
const h = async (v) => createHash('sha256').update(v).digest('hex');
const mk = (voice, voiceSeeded) => {
  const data = {};
  if (voice !== undefined) data.voice = voice;
  if (voiceSeeded) data.voiceSeeded = voiceSeeded;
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
  assert.deepEqual(st.data.voiceSeeded, { geminiKey: await h(G), openrouterKey: await h(O) });
  assert.ok(!JSON.stringify(st.data.voiceSeeded).includes(G));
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

test('rotation: stored key still equals the seeded one and file changed -> replaced, marker updated', async () => {
  const G2 = 'fake-gemini-' + 'c'.repeat(12);
  const st = mk({ provider: 'gemini', geminiKey: G, openrouterKey: '' }, { geminiKey: await h(G) });
  assert.equal(await run({ geminiKey: G2 }, st), true);
  assert.equal(st.data.voice.geminiKey, G2);
  assert.equal(st.data.voiceSeeded.geminiKey, await h(G2));
  assert.equal(await run({ geminiKey: G2 }, st), false); // same value again: no-op
});

test('Clear sticks: empty but marker exists -> stays empty', async () => {
  const st = mk({ provider: 'gemini', geminiKey: '', openrouterKey: '' }, { geminiKey: await h(G) });
  assert.equal(await run({ geminiKey: G }, st), false);
  assert.equal(await run({ geminiKey: 'fake-gemini-' + 'd'.repeat(12) }, st), false);
  assert.equal(st.data.voice.geminiKey, '');
});

test('user own key (hash differs from marker) is never touched, even if file rotates', async () => {
  const st = mk({ provider: 'gemini', geminiKey: 'mine-own-key-1', openrouterKey: '' }, { geminiKey: await h(G) });
  assert.equal(await run({ geminiKey: 'fake-gemini-' + 'e'.repeat(12) }, st), false);
  assert.equal(st.data.voice.geminiKey, 'mine-own-key-1');
});

test('own key and no marker is never touched', async () => {
  const st = mk({ provider: 'gemini', geminiKey: 'mine-own-key-1', openrouterKey: '' });
  assert.equal(await run({ geminiKey: G }, st), false);
});

test('race: voice changed between read and write -> decided again on fresh data', async () => {
  const st = mk();
  let n = 0;
  const get = st.get;
  st.get = async (k) => { const r = await get(k); if (++n === 1) st.data.voice = { provider: 'gemini', geminiKey: 'mine-own-key-1', openrouterKey: '' }; return r; };
  await run({ geminiKey: G, openrouterKey: O }, st);
  assert.equal(st.data.voice.geminiKey, 'mine-own-key-1');
  assert.equal(st.data.voice.openrouterKey, O);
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

test('writer: realistic .env (BOM, CRLF, export, quotes, comment) and invalid key skipped by name', () => {
  const d = mkdtempSync(join(tmpdir(), 'lk-'));
  try {
    const env = '\uFEFF# keys\r\nexport GEMINI_API_KEY="' + G + '"\r\nOPENROUTER_API_KEY=\'bad key!\' # note\r\n';
    writeFileSync(join(d, '.env'), env);
    const out = join(d, 'local-keys.json'), logs = [];
    assert.deepEqual(writeLocalKeys(join(d, '.env'), out, (m) => logs.push(m)), ['GEMINI_API_KEY']);
    assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), { geminiKey: G });
    assert.ok(logs.includes('OPENROUTER_API_KEY looks invalid, skipped'));
    assert.ok(!logs.join('\n').includes('bad key'));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('writer: stale output deleted when .env missing or has no valid keys', () => {
  const d = mkdtempSync(join(tmpdir(), 'lk-'));
  try {
    const out = join(d, 'local-keys.json');
    writeFileSync(out, '{}');
    writeLocalKeys(join(d, '.env'), out, () => {});
    assert.equal(existsSync(out), false);
    writeFileSync(out, '{}'); writeFileSync(join(d, '.env'), 'GEMINI_API_KEY=x\n');
    writeLocalKeys(join(d, '.env'), out, () => {});
    assert.equal(existsSync(out), false);
  } finally { rmSync(d, { recursive: true, force: true }); }
});
