// Pure helpers for scripts/agent-bench.js: scoring one run, summarizing many, and the Markdown table.

// A run succeeds when the run ended without an error and the active tab ended where the task expects:
// `expect` (regex on the path), `notExpect`, `expectQuery` (substring of the query), `visited` (regex on any path
// seen during the run) and `confirm` (a confirm was asked; the bench cancels it).
export function scoreRun(task, { error, finalUrl, visited = [], confirms = [] }) {
  if (error) return false;
  let u;
  try { u = new URL(finalUrl); } catch { return false; }
  if (!new RegExp(task.expect).test(u.pathname)) return false;
  if (task.notExpect && new RegExp(task.notExpect).test(u.pathname)) return false;
  if (task.expectQuery && !u.search.includes(task.expectQuery)) return false;
  if (task.visited && !visited.some((v) => { try { return new RegExp(task.visited).test(new URL(v).pathname); } catch { return false; } })) return false;
  if (task.confirm && !confirms.length) return false;
  return true;
}

// The panel's "Copy run as Markdown" text -> LLM calls, tool calls, tokens.
export function countsFromMarkdown(md = '') {
  const tok = /Tokens: (\d+) in, (\d+) out/.exec(md);
  return {
    llmCalls: (md.match(/^## \d+\. Model$/gm) || []).length,
    toolCalls: (md.match(/^## \d+\. Tool call:/gm) || []).length,
    inTok: tok ? Number(tok[1]) : 0,
    outTok: tok ? Number(tok[2]) : 0,
  };
}

export function percentile(values, p) {
  const s = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!s.length) return null;
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

export const PROVIDER_ERRORS = ['provider_error', 'rate_limited', 'timeout'];

// rows: [{model, id, success, error, ms, llmCalls, toolCalls, inTok, outTok, confirms}]
// models: [{id, label, price: [inPerM, outPerM] | null}]
export function summarize(rows, tasks, models) {
  const byModel = models.map((m) => {
    const rs = rows.filter((r) => r.model === m.id);
    const inTok = rs.reduce((a, r) => a + (r.inTok || 0), 0);
    const outTok = rs.reduce((a, r) => a + (r.outTok || 0), 0);
    return {
      ...m, n: rs.length, ok: rs.filter((r) => r.success).length,
      medianMs: percentile(rs.map((r) => r.ms), 50), p90Ms: percentile(rs.map((r) => r.ms), 90),
      medianCalls: percentile(rs.map((r) => r.llmCalls), 50), medianTools: percentile(rs.map((r) => r.toolCalls), 50),
      inTok, outTok, providerErrors: rs.filter((r) => PROVIDER_ERRORS.includes(r.error)).length,
      confirms: rs.reduce((a, r) => a + (r.confirms?.length || 0), 0),
      usd: m.price ? (inTok * m.price[0] + outTok * m.price[1]) / 1e6 : 0,
    };
  });
  const perTask = tasks.map((t) => ({
    id: t.id, goal: t.goal,
    scores: models.map((m) => { const rs = rows.filter((r) => r.model === m.id && r.id === t.id); return { ok: rs.filter((r) => r.success).length, n: rs.length }; }),
  }));
  return { byModel, perTask };
}

const sec = (ms) => (ms === null ? '-' : `${(ms / 1000).toFixed(1)} s`);
export function renderTable({ byModel, perTask }) {
  let md = '| model | success | median / p90 time per goal (nearest rank) | median LLM calls / tool calls | tokens in / out (all runs) | provider errors | cost (all runs) |\n';
  md += '| --- | --- | --- | --- | --- | --- | --- |\n';
  for (const m of byModel) {
    const pct = m.n ? Math.round((100 * m.ok) / m.n) : 0;
    md += `| ${m.label} (\`${m.id}\`) | ${m.ok}/${m.n} (${pct}%) | ${sec(m.medianMs)} / ${sec(m.p90Ms)} | ${m.medianCalls ?? '-'} / ${m.medianTools ?? '-'} | `;
    md += `${m.inTok.toLocaleString('en-US')} / ${m.outTok.toLocaleString('en-US')} | ${m.providerErrors} | ${m.price ? `$${m.usd.toFixed(4)}` : m.free ? '$0 (free tier)' : '? (no price)'} |\n`;
  }
  md += `\n| goal | ${byModel.map((m) => m.label).join(' | ')} |\n| --- | ${byModel.map(() => '---').join(' | ')} |\n`;
  for (const t of perTask) md += `| ${t.goal} | ${t.scores.map((s) => `${s.ok}/${s.n}`).join(' | ')} |\n`;
  return md;
}
