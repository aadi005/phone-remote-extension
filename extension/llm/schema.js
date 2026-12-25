// Voice LLM output schema and validation. No imports besides the protocol; runs in the SW and Node.
import { validateCmd } from '../shared/protocol.js';

// Explicit allow-list: a new protocol action is never callable by the LLM unless added here on purpose.
// tab.activate is opt-in for the tab feature: validateVoiceReply accepts it only with an id from the tabs sent.
export const VOICE_ACTIONS = Object.freeze([
  'media.toggle', 'media.play', 'media.pause', 'media.seekBy', 'media.seekTo', 'media.volumeSet',
  'media.volumeBy', 'media.muteToggle', 'media.rateBy', 'media.rateSet', 'media.skipAd', 'media.next',
  'media.prev', 'media.fullscreen', 'scroll.stop', 'scroll.page', 'key.text', 'key.special',
  'tab.next', 'tab.prev', 'tab.activate', 'nav.back', 'nav.forward', 'nav.reload', 'zoom.in', 'zoom.out', 'zoom.reset', 'zoom.set',
]);
export const MAX_RAW_CHARS = 4096;
export const MAX_REPLY_CHARS = 200;
export const MAX_COMMANDS = 5;

const ARG_TYPES = Object.freeze({
  seconds: 'number', value: 'number', delta: 'number', dir: 'number', rate: 'number',
  to: 'string', text: 'string', key: 'string', count: 'integer', factor: 'number', id: 'integer',
});

// Strict json_schema providers (OpenAI style) need every property in `required` and no optional fields, so
// every arg is required and nullable: the model sends null for args an action does not use. Gemini accepts
// the same shape. validateVoiceReply drops nulls and lets validateCmd decide; validation is the source of truth.
export const VOICE_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    reply: { type: 'string', maxLength: MAX_REPLY_CHARS },
    commands: {
      type: 'array',
      maxItems: MAX_COMMANDS,
      items: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: VOICE_ACTIONS },
          args: {
            type: 'object',
            properties: Object.fromEntries(Object.entries(ARG_TYPES).map(([k, t]) => [k, { type: [t, 'null'] }])),
            required: Object.keys(ARG_TYPES),
            additionalProperties: false,
          },
        },
        required: ['action', 'args'],
        additionalProperties: false,
      },
    },
  },
  required: ['reply', 'commands'],
  additionalProperties: false,
});

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const bad = (error) => ({ ok: false, error });
// Echoed model output in errors is cut so a retry prompt stays small.
const cut = (v) => String(v).slice(0, 80);

// text -> {ok:true, reply, commands:[{action,args}]} | {ok:false, error}. The error is meant to be sent back to the model.
// allowedIds: ids of the tabs sent with this request; tab.activate is valid only with one of them.
export function validateVoiceReply(text, allowedIds = []) {
  if (typeof text !== 'string' || text.trim() === '') return bad('output is empty; reply with one JSON object');
  if (text.length > MAX_RAW_CHARS) return bad('output too long');
  let o;
  try {
    o = JSON.parse(text);
  } catch (e) {
    return bad(`output is not valid JSON (${cut(e.message)})`);
  }
  if (!isPlain(o)) return bad('output must be a JSON object with "reply" and "commands"');
  const extra = Object.keys(o).filter((k) => k !== 'reply' && k !== 'commands');
  if (extra.length) return bad(`unexpected top-level key(s): ${cut(extra.join(', '))}; only "reply" and "commands" are allowed`);
  if (typeof o.reply !== 'string') return bad('"reply" must be a string');
  if (o.reply.length > MAX_REPLY_CHARS) return bad(`"reply" is ${o.reply.length} chars; the limit is ${MAX_REPLY_CHARS}`);
  if (!Array.isArray(o.commands)) return bad('"commands" must be an array');
  if (o.commands.length > MAX_COMMANDS) return bad(`"commands" has ${o.commands.length} items; the limit is ${MAX_COMMANDS}`);
  const commands = [];
  for (const [i, c] of o.commands.entries()) {
    const at = `commands[${i}]`;
    if (!isPlain(c)) return bad(`${at} must be an object with "action" and "args"`);
    const extraKeys = Object.keys(c).filter((k) => k !== 'action' && k !== 'args');
    if (extraKeys.length) return bad(`${at} has unexpected key(s): ${cut(extraKeys.join(', '))}`);
    if (typeof c.action !== 'string' || !VOICE_ACTIONS.includes(c.action)) {
      return bad(`${at}.action ${cut(JSON.stringify(c.action))} is not an allowed action; use one of: ${VOICE_ACTIONS.join(', ')}`);
    }
    if (c.args !== undefined && !isPlain(c.args)) return bad(`${at}.args must be an object`);
    const args = Object.fromEntries(Object.entries(c.args ?? {}).filter(([, v]) => v !== null));
    const v = validateCmd({ type: 'cmd', payload: { action: c.action, args } });
    if (!v.ok) return bad(`${at} (${c.action}) failed validation: ${v.error}; check its args ${cut(JSON.stringify(args))}`);
    if (v.action === 'tab.activate' && !allowedIds.includes(v.args.id)) {
      return bad(allowedIds.length
        ? `${at} tab.activate id ${cut(v.args.id)} is not in the open tabs list; use one of: ${allowedIds.join(', ')}, or return no command`
        : `${at} tab.activate is not available: no open tabs list was given; return no command`);
    }
    commands.push({ action: v.action, args: v.args });
  }
  return { ok: true, reply: o.reply, commands };
}
