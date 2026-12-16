// Voice requests from the phone (docs/VOICE.md): text -> LLM -> reply streamed back, commands run through the router.
// One request at a time. The API key, the user's text and provider error text are never logged or posted.
import { route as realRoute } from './router.js';
import { runVoice as realRun } from '../llm/run.js';
import { createGemini } from '../llm/gemini.js';
import { createOpenRouter } from '../llm/openrouter.js';
import { createReplyStream } from '../llm/reply-stream.js';
import { ERRORS } from '../shared/protocol.js';
import { cleanVoiceSettings } from '../options/settings.js';

export const VOICE_TIMEOUT_MS = 30_000; // Gemini was seen taking 125 s under load
const KIND_TO_ERROR = { input: 'bad_text', provider: 'provider_error', invalid: 'invalid_output', aborted: 'timeout' };
let busy = false;

// deps (tests): {chromeApi, route, runVoice, makeProvider, timeoutMs}
export async function handleVoice(port, { id, text } = {}, deps = {}) {
  const { chromeApi = globalThis.chrome, route = realRoute, runVoice = realRun, timeoutMs = VOICE_TIMEOUT_MS } = deps;
  const post = (m) => { try { port.postMessage({ ...m, id }); } catch { /* offscreen gone */ } };
  const fail = (error) => post({ kind: 'voice-result', ok: false, reply: '', ran: [], error });
  if (busy) return fail('busy');
  busy = true;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const clean = cleanVoiceSettings((await chromeApi.storage.local.get('voice')).voice);
    const key = clean.ok && clean.value[`${clean.value.provider}Key`];
    if (!key) return fail('no_key');
    const { provider: name, model } = clean.value;
    const make = deps.makeProvider ?? (name === 'gemini' ? createGemini : createOpenRouter);
    const provider = make({ apiKey: key, ...(model ? { model } : {}) });
    const ex = createReplyStream();
    let last = 1;
    const res = await runVoice({
      text, provider, signal: ctl.signal,
      onDelta: (chunk, attempt) => {
        if (attempt !== last) { last = attempt; ex.reset(); }
        const t = ex.feed(chunk);
        if (t) post({ kind: 'voice-delta', text: t, attempt });
      },
    });
    if (!res.ok) return fail(ctl.signal.aborted ? 'timeout' : (KIND_TO_ERROR[res.errorKind] ?? 'provider_error'));
    const ran = [];
    for (const c of res.commands) { // same path as a phone 'cmd'; stop at the first failure
      const r = await route({ action: c.action, args: c.args });
      ran.push(r.ok ? { action: c.action, ok: true } : { action: c.action, ok: false, ...(ERRORS.includes(r.error) ? { error: r.error } : {}) });
      if (!r.ok) break;
    }
    post({ kind: 'voice-result', ok: ran.every((r) => r.ok), reply: res.reply, ran });
  } catch {
    fail(ctl.signal.aborted ? 'timeout' : 'provider_error');
  } finally {
    clearTimeout(timer);
    busy = false;
  }
}
