// Runs one voice request against a provider: stream, validate, retry once on invalid output.
import { SYSTEM_PROMPT, retryMessages, withTabs } from './prompt.js';
import { MAX_RAW_CHARS, VOICE_SCHEMA, validateVoiceReply } from './schema.js';

export const MAX_INPUT_CHARS = 500;

// API keys must never leak through error text: redact common key shapes and key= query params.
const redact = (s) => String(s).replace(/(key=|Bearer\s+)[^\s&"']+/gi, '$1[redacted]').replace(/\b(sk-|AIza)[\w-]{8,}/g, '[redacted]');

export async function runVoice({ text, provider, onDelta, tabs, now = () => performance.now(), signal } = {}) {
  const out = {
    ok: false, reply: '', commands: [], attempts: 0,
    usage: { inputTokens: 0, outputTokens: 0 }, timings: { firstTokenMs: null, totalMs: 0 },
    raw: [], // per-attempt model text for the benchmark; never send it to the phone

  };
  const t0 = now();
  const finish = (error, errorKind) => {
    out.timings.totalMs = now() - t0;
    if (error !== undefined) {
      out.error = error;
      out.errorKind = errorKind; // 'input' | 'provider' | 'invalid' | 'aborted'
    }
    return out;
  };
  if (typeof text !== 'string' || text.trim().length < 1 || text.trim().length > MAX_INPUT_CHARS) {
    return finish(`text must be a string of 1..${MAX_INPUT_CHARS} characters`, 'input');
  }
  if (!provider || typeof provider.stream !== 'function') return finish('provider is missing a stream function', 'provider');
  let messages = [{ role: 'user', content: withTabs(text.trim(), tabs) }];
  let lastError = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    out.attempts = attempt;
    let raw = '';
    try {
      for await (const ev of provider.stream({ system: SYSTEM_PROMPT, messages, schema: VOICE_SCHEMA, signal })) {
        if (ev.type === 'delta' && typeof ev.text === 'string') {
          if (out.timings.firstTokenMs === null) out.timings.firstTokenMs = now() - t0;
          raw += ev.text;
          // A throwing onDelta is treated like a provider error (caught below).
          if (onDelta) onDelta(ev.text, attempt);
          if (raw.length > MAX_RAW_CHARS) break; // stop reading; validation fails with 'output too long'
        } else if (ev.type === 'done' && ev.usage) {
          out.usage.inputTokens += Number(ev.usage.inputTokens) || 0;
          out.usage.outputTokens += Number(ev.usage.outputTokens) || 0;
          if (Number.isFinite(ev.usage.costUsd)) out.usage.costUsd = (out.usage.costUsd ?? 0) + ev.usage.costUsd;
        }
      }
    } catch (e) {
      out.raw.push(raw);
      return finish(redact(e?.message ?? e), 'provider');
    }
    out.raw.push(raw);
    const v = validateVoiceReply(raw, (tabs ?? []).map((t) => t.id));
    if (v.ok) {
      out.ok = true;
      out.reply = v.reply;
      out.commands = v.commands;
      return finish();
    }
    lastError = v.error;
    if (attempt === 1 && signal?.aborted) return finish('aborted', 'aborted');
    if (attempt === 1) messages = retryMessages(messages, raw, v.error);
  }
  return finish(lastError, 'invalid');
}
