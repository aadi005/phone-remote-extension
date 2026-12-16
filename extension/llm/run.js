// Runs one voice request against a provider: stream, validate, retry once on invalid output.
import { SYSTEM_PROMPT, retryMessages } from './prompt.js';
import { VOICE_SCHEMA, validateVoiceReply } from './schema.js';

export const MAX_INPUT_CHARS = 500;

// API keys must never leak through error text: redact common key shapes and key= query params.
const redact = (s) => String(s).replace(/(key=|Bearer\s+)[^\s&"']+/gi, '$1[redacted]').replace(/\b(sk-|AIza)[\w-]{8,}/g, '[redacted]');

export async function runVoice({ text, provider, onDelta, now = () => performance.now(), signal } = {}) {
  const out = {
    ok: false, reply: '', commands: [], attempts: 0, firstTryValid: false,
    usage: { inputTokens: 0, outputTokens: 0 }, timings: { firstTokenMs: null, totalMs: 0 }, raw: [],
  };
  const t0 = now();
  const finish = (error) => {
    out.timings.totalMs = now() - t0;
    if (error !== undefined) out.error = error;
    return out;
  };
  if (typeof text !== 'string' || text.trim().length < 1 || text.trim().length > MAX_INPUT_CHARS) {
    return finish(`text must be a string of 1..${MAX_INPUT_CHARS} characters`);
  }
  if (!provider || typeof provider.stream !== 'function') return finish('provider is missing a stream function');
  let messages = [{ role: 'user', content: text.trim() }];
  let lastError = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    out.attempts = attempt;
    let raw = '';
    try {
      for await (const ev of provider.stream({ system: SYSTEM_PROMPT, messages, schema: VOICE_SCHEMA, signal })) {
        if (ev.type === 'delta' && typeof ev.text === 'string') {
          if (out.timings.firstTokenMs === null) out.timings.firstTokenMs = now() - t0;
          raw += ev.text;
          if (onDelta) onDelta(ev.text, attempt);
        } else if (ev.type === 'done' && ev.usage) {
          out.usage.inputTokens += Number(ev.usage.inputTokens) || 0;
          out.usage.outputTokens += Number(ev.usage.outputTokens) || 0;
        }
      }
    } catch (e) {
      out.raw.push(raw);
      return finish(redact(e?.message ?? e));
    }
    out.raw.push(raw);
    const v = validateVoiceReply(raw);
    if (v.ok) {
      out.ok = true;
      out.reply = v.reply;
      out.commands = v.commands;
      out.firstTryValid = attempt === 1;
      return finish();
    }
    lastError = v.error;
    if (attempt === 1) messages = retryMessages(messages, raw, v.error);
  }
  return finish(lastError);
}
