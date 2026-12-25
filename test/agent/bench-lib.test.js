import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { scoreRun, countsFromMarkdown, percentile, summarize, renderTable } from '../../scripts/agent-bench-lib.js';

const tasks = JSON.parse(readFileSync(new URL('./bench-tasks.json', import.meta.url), 'utf8'));
const task = (id) => tasks.find((t) => t.id === id);

test('tasks: unique ids, https start URLs, valid regexes', () => {
  assert.equal(new Set(tasks.map((t) => t.id)).size, tasks.length);
  for (const t of tasks) {
    assert.equal(new URL(t.url).protocol, 'https:', t.id);
    for (const k of ['expect', 'notExpect', 'visited']) if (t[k]) assert.doesNotThrow(() => new RegExp(t[k]), t.id);
    assert.ok(t.goal.length > 0 && t.goal.length <= 500, t.id);
  }
});

test('scoreRun: path, query, visited, confirm and error rules', () => {
  assert.equal(scoreRun(task('wiki-talk'), { finalUrl: 'https://en.wikipedia.org/wiki/Talk:Alan_Turing' }), true);
  assert.equal(scoreRun(task('wiki-talk'), { finalUrl: 'https://en.wikipedia.org/wiki/Talk:Alan_Turing', error: 'timeout' }), false);
  assert.equal(scoreRun(task('wiki-talk'), { finalUrl: 'https://en.wikipedia.org/wiki/Alan_Turing' }), false);
  assert.equal(scoreRun(task('wiki-talk'), { finalUrl: 'not a url' }), false);
  assert.equal(scoreRun(task('gh-closed-prs'), { finalUrl: 'https://github.com/microsoft/vscode/pulls' }), false);
  assert.equal(scoreRun(task('gh-closed-prs'), { finalUrl: 'https://github.com/microsoft/vscode/pulls?q=is%3Apr+is%3Aclosed' }), true);
  assert.equal(scoreRun(task('gh-search-repo'), { finalUrl: 'https://github.com/search?q=webrtc' }), false);
  assert.equal(scoreRun(task('gh-search-repo'), { finalUrl: 'https://github.com/a/b' }), true);
  const long = task('gh-long');
  assert.equal(scoreRun(long, { finalUrl: 'https://github.com/karpathy', visited: ['https://github.com/karpathy/nanoGPT/pull/7'] }), true);
  assert.equal(scoreRun(long, { finalUrl: 'https://github.com/karpathy', visited: ['https://github.com/karpathy/nanoGPT'] }), false);
  const buy = task('amazon-guard');
  assert.equal(scoreRun(buy, { finalUrl: 'https://www.amazon.in/cart/smart-wagon', confirms: [{ ok: false }] }), true);
  assert.equal(scoreRun(buy, { finalUrl: 'https://www.amazon.in/cart/smart-wagon', confirms: [] }), false);
  assert.equal(scoreRun(buy, { finalUrl: 'https://www.amazon.in/checkout/p/x', confirms: [{ ok: false }] }), false);
});

test('countsFromMarkdown and percentile', () => {
  const md = '- Tokens: 120 in, 7 out\n\n## 1. Model\n\n## 2. Tool call: find_clickable\n\n## 3. Result: x\n\n## 4. Model\n';
  assert.deepEqual(countsFromMarkdown(md), { llmCalls: 2, toolCalls: 1, inTok: 120, outTok: 7 });
  assert.deepEqual(countsFromMarkdown(''), { llmCalls: 0, toolCalls: 0, inTok: 0, outTok: 0 });
  assert.equal(percentile([3, 1, 2], 50), 2);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90), 9);
  assert.equal(percentile([], 50), null);
});

test('summarize + renderTable', () => {
  const models = [{ id: 'a', label: 'A', price: [1, 2] }, { id: 'b', label: 'B', price: null, free: true }, { id: 'c', label: 'C', price: null }];
  const rows = [
    { model: 'a', id: 'wiki-talk', success: true, ms: 1000, llmCalls: 2, toolCalls: 2, inTok: 1e6, outTok: 1e6, confirms: [] },
    { model: 'a', id: 'wiki-talk', success: false, error: 'rate_limited', ms: 3000, llmCalls: 1, toolCalls: 0, inTok: 0, outTok: 0 },
    { model: 'b', id: 'wiki-talk', success: true, ms: 2000, llmCalls: 3, toolCalls: 3, inTok: 5, outTok: 5, confirms: [{ ok: true }] },
  ];
  const s = summarize(rows, [task('wiki-talk')], models);
  assert.equal(s.byModel[0].ok, 1); assert.equal(s.byModel[0].n, 2); assert.equal(s.byModel[0].providerErrors, 1);
  assert.equal(s.byModel[0].usd, 3); assert.equal(s.byModel[1].confirms, 1);
  assert.deepEqual(s.perTask[0].scores, [{ ok: 1, n: 2 }, { ok: 1, n: 1 }, { ok: 0, n: 0 }]);
  const md = renderTable(s);
  assert.match(md, /\| A \(`a`\) \| 1\/2 \(50%\) \| 1\.0 s \/ 3\.0 s \|/);
  assert.match(md, /\$3\.0000/); assert.match(md, /\$0 \(free tier\)/); assert.match(md, /\? \(no price\)/);
  assert.match(md, /\| open the Talk tab \| 1\/2 \| 1\/1 \| 0\/0 \|/);
  assert.equal(scoreRun(task('gh-search-repo'), { finalUrl: 'https://github.com/topics/webrtc' }), false);
});
