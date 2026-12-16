// Pure helpers for the voice benchmark: match answers, compute stats, render the results table.
import { validateCmd } from '../shared/protocol.js';
import { PRICES } from '../extension/llm/prices.js';

const DEFAULT_TOL = Object.freeze({ seconds: 1, value: 0.05, delta: 0.05 });

// [{action, args?}] -> [{action, args}] as validateCmd normalizes them. Throws on an invalid command.
export function normalize(cmds) {
  return cmds.map((c) => {
    const v = validateCmd({ type: 'cmd', payload: { action: c.action, args: c.args ?? {} } });
    if (!v.ok) throw new Error(`invalid command ${JSON.stringify(c)}: ${v.error}`);
    return { action: v.action, args: v.args };
  });
}

const sameArgs = (a, b, tol) => {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => (
    typeof a[k] === 'number' && typeof b[k] === 'number' ? Math.abs(a[k] - b[k]) <= (tol[k] ?? 0) + 1e-9 : a[k] === b[k]
  ));
};

// Order-sensitive. expect = list of alternative command lists, already normalized; any one matching is a hit.
export function matches(got, expect, tol) {
  const t = { ...DEFAULT_TOL, ...tol };
  return expect.some((want) => want.length === got.length && want.every((w, i) => w.action === got[i].action && sameArgs(w.args, got[i].args, t)));
}

// Nearest-rank percentile of numbers (nulls ignored); null when there are none.
export function percentile(xs, p) {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  return s.length ? s[Math.max(0, Math.ceil((p / 100) * s.length) - 1)] : null;
}

// Paid-tier price of one run in USD; null (unpriced) when the model has no price or the token counts are not numbers.
function runCost(model, usage, useReported) {
  if (useReported && Number.isFinite(usage.costUsd)) return usage.costUsd;
  const p = PRICES[model];
  return p && Number.isFinite(usage.inputTokens) && Number.isFinite(usage.outputTokens) ? (usage.inputTokens * p.inputPerM + usage.outputTokens * p.outputPerM) / 1e6 : null;
}

// runs: [{model, taskId, result}] with result = runVoice output. Provider errors and timeouts (errorKind
// 'provider' | 'aborted') are counted in their own column and left out of the percentages and the latency figures.
export function stats(runs, tasks) {
  const byId = new Map(tasks.map((t) => [t.id, { ...t, expect: t.expect.map(normalize) }]));
  const models = {};
  for (const { model, taskId, result: r } of runs) {
    const s = (models[model] ??= { model, runs: 0, providerErrors: 0, success: 0, firstTry: 0, afterRetry: 0, first: [], total: [], cost: 0, unpriced: 0, failed: [] });
    s.runs++;
    if (r.errorKind === 'provider' || r.errorKind === 'aborted') {
      s.providerErrors++;
      s.failed.push(`${taskId} (${r.errorKind === 'aborted' ? 'timeout' : 'provider error'})`);
    } else {
      const task = byId.get(taskId);
      if (!task) throw new Error(`unknown task id ${taskId}`);
      const hit = r.ok && matches(r.commands, task.expect, task.tol);
      if (r.ok) s.afterRetry++;
      if (r.ok && r.attempts === 1) s.firstTry++;
      if (hit) s.success++;
      else s.failed.push(`${taskId} (${r.ok ? 'wrong commands' : r.errorKind ?? 'failed'})`);
      if (r.timings) {
        s.first.push(r.timings.firstTokenMs);
        s.total.push(r.timings.totalMs);
      }
    }
    const c = r.usage ? runCost(model, r.usage, !PRICES[model]?.freeTier) : null;
    if (c === null) s.unpriced++;
    else s.cost += c;
  }
  return Object.values(models).map((s) => {
    const n = s.runs - s.providerErrors;
    const pct = (k) => (n ? (100 * k) / n : null);
    return {
      model: s.model, runs: s.runs, providerErrors: s.providerErrors, successPct: pct(s.success), firstTryPct: pct(s.firstTry),
      afterRetryPct: pct(s.afterRetry), firstTokenMs: [percentile(s.first, 50), percentile(s.first, 90)],
      totalMs: [percentile(s.total, 50), percentile(s.total, 90)], costUsd: s.cost, unpriced: s.unpriced,
      freeTier: !!PRICES[s.model]?.freeTier, failed: s.failed,
    };
  });
}

const f = (x, d = 0) => (x === null ? '-' : x.toFixed(d));
const pair = (a) => `${f(a[0])} / ${f(a[1])}`;
const usd = (x) => `$${x.toFixed(4)}`;

// meta: {date, sha}. Returns markdown.
export function renderResults(runs, tasks, meta) {
  const rows = stats(runs, tasks);
  const out = [
    `Date: ${meta.date}  `, `Git sha: ${meta.sha}  `, `Tasks: ${tasks.length}`, '',
    '| model | success % | schema-valid first try % | schema-valid after retry % | provider errors | median / p90 first-token ms | median / p90 total ms | cost USD |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const r of rows) {
    const cost = r.freeTier ? `$0 (paid tier ${usd(r.costUsd)})` : usd(r.costUsd);
    out.push(`| ${r.model} | ${f(r.successPct, 1)} | ${f(r.firstTryPct, 1)} | ${f(r.afterRetryPct, 1)} | ${r.providerErrors} | ${pair(r.firstTokenMs)} | ${pair(r.totalMs)} | ${cost}${r.unpriced ? ` (${r.unpriced} runs unpriced)` : ''} |`);
  }
  out.push('', 'Schema-valid = the reply passed validation (JSON, allowed actions, valid args), on the first attempt or on either attempt. Provider errors include timeouts and are excluded from every percentage and latency figure.');
  out.push('', '## Failed tasks', '');
  for (const r of rows) out.push(`- ${r.model}: ${r.failed.length ? r.failed.join(', ') : 'none'}`);
  return `${out.join('\n')}\n`;
}
