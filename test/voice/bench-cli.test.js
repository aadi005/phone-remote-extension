import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs, makeProvider, runTask, main } from '../../scripts/voice-bench.js';
import { GEMINI_DEFAULT_MODEL } from '../../extension/llm/gemini.js';
import { OPENROUTER_DEFAULT_MODEL } from '../../extension/llm/openrouter.js';
import { PRICES } from '../../extension/llm/prices.js';

const okJson = JSON.stringify({ reply: 'ok', commands: [{ action: 'media.pause', args: {} }] });
// provider failing with `msg` for the first `fails` calls, then valid
const flaky = (fails, msg) => {
  let calls = 0;
  return { calls: () => calls, async *stream() {
    if (calls++ < fails) throw new Error(msg);
    yield { type: 'delta', text: okJson };
  } };
};
const noWait = (log = []) => async (ms) => { log.push(ms); };

test('parseArgs: defaults and flags', () => {
  const d = parseArgs([]);
  assert.deepEqual([d.models, d.delayMs, d.timeoutMs, d.out, d.dryRun, d.limit], [['gemini', 'openrouter'], 4000, 60000, 'docs/RESULTS.md', false, Infinity]);
  const o = parseArgs(['--models', 'gemini', '--limit', '3', '--delay-ms', '0', '--timeout-ms', '50', '--out', 'x.md', '--dry-run']);
  assert.deepEqual([o.models, o.limit, o.delayMs, o.timeoutMs, o.out, o.dryRun], [['gemini'], 3, 0, 50, 'x.md', true]);
});

test('parseArgs: bad flags error', () => {
  for (const a of [['--nope'], ['--models', 'gpt'], ['--models'], ['--limit', '0'], ['--limit', 'x'], ['--delay-ms', '-1'], ['--timeout-ms', '1.5'], ['--out'], ['--dry-run', '--out', 'docs/RESULTS.md']]) {
    assert.throws(() => parseArgs(a), /unknown|needs|must not/, a.join(' '));
  }
});

test('missing key: clear error, no key text', () => {
  assert.throws(() => makeProvider('gemini', { OPENROUTER_API_KEY: 'sk-secretvalue123' }), (e) => /GEMINI_API_KEY is missing/.test(e.message) && !e.message.includes('secretvalue'));
});

test('503 is retried (5 s then 15 s) and then succeeds', async () => {
  const p = flaky(2, 'gemini: HTTP 503 high demand');
  const waits = [];
  const r = await runTask({ provider: p, text: 'pause', timeoutMs: 1000, wait: noWait(waits) });
  assert.equal(r.ok, true);
  assert.equal(r.providerRetries, 2);
  assert.deepEqual(waits, [5000, 15000]);
});

test('gives up after 2 extra tries; non-retryable errors are not retried', async () => {
  const p = flaky(99, 'openrouter: HTTP 429 rate limited');
  const r = await runTask({ provider: p, text: 'pause', timeoutMs: 1000, wait: noWait() });
  assert.equal(r.ok, false);
  assert.equal(r.errorKind, 'provider');
  assert.equal(r.providerRetries, 2);
  assert.equal(p.calls(), 3);
  const q = flaky(99, 'HTTP 401 unauthorized');
  assert.equal((await runTask({ provider: q, text: 'pause', timeoutMs: 1000, wait: noWait() })).providerRetries, 0);
  assert.equal(q.calls(), 1);
});

test('timeout maps to aborted and is not retried', async () => {
  const hang = { async *stream({ signal }) {
    await new Promise((_, rej) => signal.addEventListener('abort', () => rej(new Error('HTTP 503 aborted'))));
  } };
  const r = await runTask({ provider: hang, text: 'pause', timeoutMs: 20, wait: noWait() });
  assert.equal(r.errorKind, 'aborted');
  assert.equal(r.providerRetries, 0);
});

test('--dry-run end to end: 100% success in the output file', async () => {
  const out = join(mkdtempSync(join(tmpdir(), 'vb-')), 'r.md');
  const lines = [];
  const { runs } = await main(['--dry-run', '--out', out], { log: (l) => lines.push(l) });
  const md = readFileSync(out, 'utf8');
  assert.equal(runs.length, 56);
  assert.equal(lines.length, 56);
  assert.match(md, /Per-call timeout: 60000 ms  /);
  assert.match(md, /0 tasks needed provider retries/);
  assert.equal((md.match(/\| 100\.0 \| 100\.0 \| 100\.0 \| 0 \|/g) ?? []).length, 2);
});

test('--dry-run defaults to stdout, never docs/RESULTS.md', () => {
  assert.equal(parseArgs(['--dry-run']).out, '/dev/stdout');
});

test('a key inside a provider error never reaches the output files; last-run.json is written per run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vb-'));
  const out = join(dir, 'r.md');
  const lastRunPath = join(dir, 'last.json');
  const key = 'AIzaFAKEKEY1234567890';
  const providers = { gemini: { async *stream() { throw new Error(`gemini: HTTP 500 key=${key}`); } } };
  await main(['--models', 'gemini', '--limit', '2', '--delay-ms', '0', '--out', out], { log() {}, wait: noWait(), providers, lastRunPath });
  for (const f of [out, lastRunPath]) assert.ok(!readFileSync(f, 'utf8').includes(key), f);
  assert.equal(JSON.parse(readFileSync(lastRunPath, 'utf8')).runs.length, 2);
});

test('model overrides: env GEMINI_MODEL / OPENROUTER_MODEL, defaults otherwise, bad ids rejected', () => {
  assert.deepEqual(parseArgs([], {}).ids, { gemini: GEMINI_DEFAULT_MODEL, openrouter: OPENROUTER_DEFAULT_MODEL });
  assert.deepEqual(parseArgs([], { GEMINI_MODEL: ' gemini-3.5-flash-lite ', OPENROUTER_MODEL: 'a/b:free' }).ids, { gemini: 'gemini-3.5-flash-lite', openrouter: 'a/b:free' });
  for (const v of ['', '  ', 'bad id', '-x', 'a?b=1']) {
    assert.throws(() => parseArgs([], { GEMINI_MODEL: v }), /GEMINI_MODEL must be a model id/, JSON.stringify(v));
    assert.throws(() => parseArgs([], { OPENROUTER_MODEL: v }), /OPENROUTER_MODEL must be a model id/, JSON.stringify(v));
  }
});

test('results header shows the overridden model ids', async () => {
  const out = join(mkdtempSync(join(tmpdir(), 'vb-')), 'r.md');
  await main(['--dry-run', '--limit', '1', '--out', out], { env: { GEMINI_MODEL: 'gemini-3.5-flash-lite' }, log: () => {} });
  assert.match(readFileSync(out, 'utf8'), /Models: gemini-3\.5-flash-lite, deepseek\/deepseek-v4\.1-flash-1017 \(dry run/);
});

test('PRICES entry for gemini-3.5-flash-lite has the expected shape', () => {
  const p = PRICES['gemini-3.5-flash-lite'];
  assert.deepEqual([p.inputPerM, p.outputPerM, p.freeTier], [0.3, 2.5, true]);
  assert.match(p.source, /^https:\/\/aistudio\.google\.com\//);
});
