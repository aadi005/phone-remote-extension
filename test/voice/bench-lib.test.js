import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalize, matches as rawMatches, percentile, stats, renderResults } from '../../scripts/voice-bench-lib.js';
import { VOICE_ACTIONS } from '../../extension/llm/schema.js';

const tasks = JSON.parse(readFileSync(new URL('./tasks.json', import.meta.url), 'utf8'));
const CATS = ['simple', 'multi', 'words', 'ambiguous', 'nonsense', 'tabs'];

test('tasks: 29, unique ids, known categories, every expect valid and allowed', () => {
  assert.equal(tasks.length, 29);
  assert.equal(new Set(tasks.map((t) => t.id)).size, 29);
  for (const t of tasks) {
    assert.ok(CATS.includes(t.category), t.id);
    assert.ok(typeof t.text === 'string' && t.text.length >= 1 && t.text.length <= 500, t.id);
    assert.ok(t.expect.length >= 1, t.id);
    for (const alt of t.expect) {
      assert.ok(alt.length <= 5, t.id);
      for (const c of normalize(alt)) assert.ok(VOICE_ACTIONS.includes(c.action), `${t.id}: ${c.action}`);
    }
  }
  assert.deepEqual(new Set(tasks.map((t) => t.category)), new Set(CATS));
  for (const t of tasks.filter((x) => x.category === 'nonsense')) assert.deepEqual(t.expect, [[]]);
});

test('tab tasks: every expected tab.activate id is in its own tabs list', () => {
  for (const t of tasks.filter((x) => x.category === 'tabs')) {
    for (const c of t.expect.flat().filter((x) => x.action === 'tab.activate')) assert.ok(t.tabs.some((b) => b.id === c.args.id), t.id);
  }
});

test('normalize fills defaults and rejects invalid commands', () => {
  assert.deepEqual(normalize([{ action: 'key.special', args: { key: 'Enter' } }]), [{ action: 'key.special', args: { key: 'Enter', count: 1 } }]);
  assert.deepEqual(normalize([{ action: 'media.pause' }]), [{ action: 'media.pause', args: {} }]);
  assert.throws(() => normalize([{ action: 'media.seekBy', args: {} }]), /invalid command/);
  assert.throws(() => normalize([{ action: 'tab.close' }]), /invalid command/);
});

const matches = (got, expect, tol) => rawMatches(got, expect.map(normalize), tol);

test('matches: order, tolerance, alternatives, empty', () => {
  const seek = (s) => ({ action: 'media.seekBy', args: { seconds: s } });
  const vol = (v) => ({ action: 'media.volumeSet', args: { value: v } });
  assert.ok(matches([seek(-30)], [[seek(-30)]]));
  assert.ok(matches([seek(-29.5)], [[seek(-30)]]));
  assert.ok(!matches([seek(-28)], [[seek(-30)]]));
  assert.ok(matches([seek(-28)], [[seek(-30)]], { seconds: 2 }));
  assert.ok(matches([vol(0.54)], [[vol(0.5)]]));
  assert.ok(!matches([vol(0.6)], [[vol(0.5)]]));
  assert.ok(matches([vol(0.5), { action: 'media.fullscreen', args: {} }], [[vol(0.5), { action: 'media.fullscreen' }]]));
  assert.ok(!matches([{ action: 'media.fullscreen', args: {} }, vol(0.5)], [[vol(0.5), { action: 'media.fullscreen' }]]));
  assert.ok(!matches([vol(0.5)], [[vol(0.5), { action: 'media.fullscreen' }]]));
  assert.ok(matches([{ action: 'media.pause', args: {} }], [[{ action: 'media.toggle' }], [{ action: 'media.pause' }]]));
  assert.ok(matches([], [[]]));
  const down = tasks.find((t) => t.id === 'amb-down-a-bit');
  const dv = (d) => [{ action: 'media.volumeBy', args: { delta: d } }];
  for (const d of [-0.1, -0.12, -0.2]) assert.ok(matches(dv(d), down.expect, down.tol), String(d));
  for (const d of [0, 0.1, -0.5]) assert.ok(!matches(dv(d), down.expect, down.tol), String(d));
  const fast = tasks.find((t) => t.id === 'amb-speed-up');
  assert.ok(matches([{ action: 'media.rateSet', args: { rate: 1.5 } }], fast.expect));
  assert.ok(!matches([seek(1)], [[]]));
  assert.ok(!matches([], [[seek(1)]]));
});

test('percentile: nearest rank, nulls ignored, empty is null', () => {
  const xs = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
  assert.equal(percentile(xs, 50), 50);
  assert.equal(percentile(xs, 90), 90);
  assert.equal(percentile([null, 5, null], 90), 5);
  assert.equal(percentile([], 50), null);
});

const T = (id) => tasks.find((t) => t.id === id);
const good = (id, extra = {}) => ({ ok: true, attempts: 1, commands: normalize(T(id).expect[0]), usage: { inputTokens: 1000, outputTokens: 100 }, timings: { firstTokenMs: 100, totalMs: 200 }, ...extra });
const fake = [
  { model: 'gemini-3.8-flash', taskId: 'simple-pause', result: good('simple-pause') },
  { model: 'gemini-3.8-flash', taskId: 'simple-back30', result: good('simple-back30', { attempts: 2, timings: { firstTokenMs: 300, totalMs: 900 } }) },
  { model: 'gemini-3.8-flash', taskId: 'simple-bottom', result: { ok: false, attempts: 2, commands: [], errorKind: 'invalid', usage: { inputTokens: 0, outputTokens: 0 }, timings: { firstTokenMs: null, totalMs: 50 } } },
  { model: 'gemini-3.8-flash', taskId: 'none-pizza', result: good('simple-pause') },
  { model: 'gemini-3.8-flash', taskId: 'simple-next-tab', result: { ok: false, attempts: 1, commands: [], errorKind: 'provider', error: 'HTTP 429', usage: { inputTokens: 0, outputTokens: 0 }, timings: { firstTokenMs: 5000, totalMs: 6000 } } },
  { model: 'gemini-3.8-flash', taskId: 'simple-zoom150', result: { ok: false, attempts: 1, commands: [], errorKind: 'aborted', error: 'aborted', usage: { inputTokens: 0, outputTokens: 0 }, timings: { firstTokenMs: 125000, totalMs: 130000 } } },
  { model: 'deepseek/deepseek-v4.1-flash-1017', taskId: 'simple-pause', result: good('simple-pause', { usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.002 } }) },
  { model: 'unpriced/model', taskId: 'simple-pause', result: good('simple-pause') },
  { model: 'unpriced/model', taskId: 'simple-back30', result: good('simple-back30', { usage: {} }) },
];

test('stats: provider errors counted separately, percentages, cost', () => {
  const [g, d, u] = stats(fake, tasks);
  assert.equal(g.runs, 6);
  assert.equal(g.providerErrors, 2); // provider error + timeout
  assert.equal(g.successPct, 50); // 2 of 4 non-provider runs
  assert.equal(g.firstTryPct, 50);
  assert.equal(g.afterRetryPct, 75);
  assert.deepEqual(g.firstTokenMs, [100, 300]);
  assert.deepEqual(g.totalMs, [200, 900]);
  assert.ok(g.freeTier);
  assert.ok(Math.abs(g.costUsd - (3 * (1000 * 0.75 + 100 * 3.75)) / 1e6) < 1e-12);
  assert.equal(d.costUsd, 0.002); // reported cost wins
  assert.equal(u.unpriced, 2); // no price, and usage {} must not give NaN
  assert.equal(u.costUsd, 0);
  assert.ok(Number.isFinite(g.costUsd));
  assert.deepEqual(g.failed, ['simple-bottom (invalid)', 'none-pizza (wrong commands)', 'simple-next-tab (provider error)', 'simple-zoom150 (timeout)']);
  assert.throws(() => stats([{ model: 'm', taskId: 'nope', result: good('simple-pause') }], tasks), /unknown task id/);
});

test('renderResults: table, failed tasks, meta', () => {
  const md = renderResults(fake, tasks, { date: '2026-12-16', sha: 'abc1234' });
  assert.match(md, /^Date: 2026-12-16 {2}\nGit sha: abc1234 {2}\nTasks: 29\n/);
  assert.match(md, /\| model \| success % \| schema-valid first try % \| schema-valid after retry % \| provider errors \| median \/ p90 first-token ms \| median \/ p90 total ms \| cost USD \|/);
  assert.match(md, /\| gemini-3.8-flash \| 50.0 \| 50.0 \| 75.0 \| 2 \| 100 \/ 300 \| 200 \/ 900 \| \$0 \(paid tier \$0\.0\d+\) \|/);
  assert.match(md, /\| deepseek\/deepseek-v4.1-flash-1017 \| 100.0 \| 100.0 \| 100.0 \| 0 \| 100 \/ 100 \| 200 \/ 200 \| \$0.0020 \|/);
  assert.match(md, /\(2 runs unpriced\)/);
  assert.match(md, /## Failed tasks\n\n- gemini-3.8-flash: simple-bottom \(invalid\), none-pizza \(wrong commands\), simple-next-tab \(provider error\), simple-zoom150 \(timeout\)\n/);
  assert.match(md, /- deepseek\/deepseek-v4.1-flash-1017: none\n/);
});

test('renderResults: definitions note, and zero runs gives an empty table', () => {
  assert.match(renderResults(fake, tasks, { date: 'd', sha: 's' }), /Schema-valid = .*Provider errors include timeouts and are excluded from every percentage and latency figure\./);
  assert.deepEqual(stats([], tasks), []);
  const md = renderResults([], tasks, { date: 'd', sha: 's' });
  assert.match(md, /\| --- \|.*\n\nSchema-valid/);
  assert.match(md, /## Failed tasks\n\n$/);
});
