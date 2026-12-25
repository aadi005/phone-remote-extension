// Pure helpers of the side panel: run -> Markdown log, and the answer to a pending confirm step.
import { scrub } from '../agent/tools.js';
import { redact } from '../llm/http.js';
import { MAX_AGENT_STEPS } from '../shared/protocol.js';

// The confirm step waiting for an answer: only the newest step of a live run. 160 and up is declined by the SW.
export function pendingConfirm(run) {
  const step = run.done ? null : run.steps.at(-1);
  return step?.kind === 'confirm' && step.n < MAX_AGENT_STEPS && step.n !== run.answered ? step : null;
}
export const confirmMessage = (run, step, ok) => ({ kind: 'agent-confirm', id: run.id, n: step.n, ok: ok === true });

export const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;

// Keys, emails and long numbers are removed and every URL loses its query and hash, in every string of the run (values
// and object names).
function cleaner(keys) {
  const text = (s) => scrub(keys.filter(Boolean).reduce(redact, String(s)), Infinity)
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[email]').replace(/\b\d{6,}\b/g, '[number]');
  const deep = (v) => {
    if (typeof v === 'string') return text(v);
    if (Array.isArray(v)) return v.map(deep);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [text(k), deep(x)]));
    return v;
  };
  return deep;
}

// A code fence longer than any backtick run inside, so page or model text cannot break out of it.
function fence(body, lang = 'text') {
  const ticks = '`'.repeat(Math.max(3, ...(body.match(/`+/g) ?? []).map((t) => t.length + 1)));
  return `${ticks}${lang}\n${body}\n${ticks}`;
}
const json = (v) => fence(JSON.stringify(v ?? {}, null, 2), 'json');

// A tool name comes from the model: inside a heading it gets no newline or backtick, and a length cap.
const heading = (tool) => String(tool).replace(/[\r\n`]/g, '').slice(0, 60);

function section(s) {
  if (s.kind === 'model') return ['Model', s.text ? fence(s.text) : '(no text)'];
  if (s.kind === 'call') return [`Tool call: ${heading(s.tool)}`, s.args === undefined ? fence(s.text ?? '') : json(s.args)];
  if (s.kind === 'result') return [`Result${s.tool ? `: ${heading(s.tool)}` : ''}`, json(s.result)];
  if (s.kind === 'confirm') return [`Confirm asked: ${heading(s.tool)}`, json(s.args)];
  return [s.kind === 'final' ? 'Final reply' : 'Error', fence(s.text ?? '')];
}

export function toMarkdown(run, keys = []) {
  const r = cleaner(keys)(run);
  const tokens = r.tokens?.input || r.tokens?.output ? `${r.tokens.input} in, ${r.tokens.output} out` : 'not available';
  const out = [
    '# Agent run', '## Goal', fence(r.goal),
    [`- Provider: ${r.provider}`, `- Model: ${r.model}`, `- Started: ${new Date(r.startedAt).toISOString()}`,
      `- Total time: ${r.done ? seconds(r.ms) : 'still running'}`, `- Tokens: ${tokens}`, `- Steps: ${r.steps.length}`].join('\n'),
  ];
  for (const s of r.steps) { const [title, body] = section(s); out.push(`## ${s.n}. ${title}`, body); }
  // A run that failed before the loop started has no final or error step.
  if (r.done && !r.steps.some((s) => s.kind === 'final' || s.kind === 'error')) out.push(r.ok ? '## Final reply' : '## Error', fence(r.ok ? r.reply : r.error ?? ''));
  return `${out.join('\n\n')}\n`;
}
