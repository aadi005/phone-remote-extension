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

// One string field out of the tool's JSON, which the wire may have cut short.
function field(json, key) {
  const m = json.match(new RegExp(`"${key}":"((?:[^"\\\\]|\\\\.)*)"`));
  try { return m ? JSON.parse(`"${m[1]}"`) : ''; } catch { return ''; }
}

// A successful tool result as a short sentence, never the JSON itself. call: that tool call's arguments.
function doneText(tool, s, call) {
  let r = null;
  try { r = JSON.parse(s); } catch { /* cut short */ }
  const label = field(s, 'label'), where = field(s, 'title') || field(s, 'path');
  const count = (list, noun) => `Found ${Array.isArray(list) ? `${list.length} ` : ''}${noun}`;
  if (tool === 'type_text' && field(call, 'text')) return `Typed "${field(call, 'text')}"${s.includes('"submitted":true') ? ' and submitted' : ''}`;
  if (tool === 'click_selected' && label) return `Clicked ${label}`;
  if (tool === 'move_selector' && label) return `Selected ${label}`;
  if (tool === 'navigate' && where) return `Opened ${where}`;
  if (tool === 'list_results') return count(r?.results, 'results');
  if (tool === 'find_clickable') return count(r?.matches, 'matches');
  if (tool === 'list_clickables') return `Found ${s.match(/"total":(\d+)/)?.[1] ?? 'some'} items`;
  return 'done';
}

// Card line for one agent step; '' = no card.
export function stepText({ kind, text, tool, ok } = {}, call = '') {
  const s = typeof text === 'string' ? text : '';
  if (kind === 'call') return `${tool ?? 'tool'} ${argsText(s)}`.trim();
  if (kind === 'result') return (ok === true ? `✓ ${doneText(tool, s, String(call))}` : `✗ ${s.startsWith('{') ? 'failed' : s}`).slice(0, 160);
  if (kind === 'confirm') return `? ${s}`;
  if (kind === 'error') return agentErrorText(s);
  return s;
}
