// Pure helpers for the Point tab; unit-tested without a DOM. Never trusts the ack.info wire shape.
import { errorText } from './voice-logic.js';

export function pointLabel(info) {
  if (info?.edge === true) return 'nothing further that way';
  return [info?.role, info?.label].filter((s) => typeof s === 'string' && s).join(' · ');
}

const AGENT_ERROR_TEXT = {
  invalid_output: 'The AI gave an unusable answer. Try rephrasing.',
  stopped: 'Stopped.',
  max_steps: 'Gave up: too many steps. Try a smaller goal.',
  needs_permission: 'On the laptop, click the extension icon and choose Enable on all sites.',
  restricted_page: "The laptop's current page can't be controlled. Open a normal web page.",
};
export const agentErrorText = (code) => (Object.hasOwn(AGENT_ERROR_TEXT, code) ? AGENT_ERROR_TEXT[code] : errorText(code));

// The tool arguments (JSON, possibly cut at the wire limit) as 'key: value, ...'; anything else stays as it is.
function argsText(text) {
  try {
    const args = JSON.parse(text);
    if (args && typeof args === 'object' && !Array.isArray(args)) {
      return Object.entries(args).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join(', ');
    }
  } catch { /* show it as sent */ }
  return text;
}

// Card line for one agent step; '' = no card.
export function stepText({ kind, text, tool, ok } = {}) {
  const s = typeof text === 'string' ? text : '';
  if (kind === 'call') return `${tool ?? 'tool'} ${argsText(s)}`.trim();
  if (kind === 'result') return `${ok === true ? '✓' : '✗'} ${s}`;
  if (kind === 'confirm') return `? ${s}`;
  if (kind === 'error') return agentErrorText(s);
  return s;
}
