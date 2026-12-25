// Voice requests from the phone (docs/VOICE.md): text -> LLM -> reply streamed back, commands run through the router.
// One request at a time. The API key, the user's text and provider error text are never logged or posted.
import { route as realRoute } from './router.js';
import { sortTabs } from './tabctl.js';
import { isRestrictedUrl } from './targets.js';
import { runVoice as realRun } from '../llm/run.js';
import { createGemini, GEMINI_DEFAULT_MODEL } from '../llm/gemini.js';
import { createOpenRouter, OPENROUTER_DEFAULT_MODEL } from '../llm/openrouter.js';
import { createReplyStream } from '../llm/reply-stream.js';
import { ERRORS } from '../shared/protocol.js';
import { cleanVoiceSettings } from '../options/settings.js';
import { redact } from '../llm/http.js';

export const VOICE_TIMEOUT_MS = 30_000; // Gemini was seen taking 125 s under load
// retry/fallback only for these; the status words are case-sensitive so a 404 "model unavailable" is final
export const overloaded = (e) => /HTTP (429|503)|high demand|overloaded/i.test(e) || /UNAVAILABLE|RESOURCE_EXHAUSTED/.test(e);
const DEFAULT_MODEL = { gemini: GEMINI_DEFAULT_MODEL, openrouter: OPENROUTER_DEFAULT_MODEL };
const LABEL = { gemini: 'Gemini', openrouter: 'DeepSeek' };
const KIND_TO_ERROR = { input: 'bad_text', provider: 'provider_error', invalid: 'invalid_output', aborted: 'timeout' };
export const MAX_VOICE_TABS = 30;
let busy = false;

// Current window's tabs for the model: {id, title (80 chars), site (hostname only)}; active first, then tab order.
// The allowedIds check in validateVoiceReply is the only scope guard for voice: tabctl's tab.activate just calls tabs.update.
// No URLs or page content; restricted/internal pages and anything without a parseable URL are skipped.
export function voiceTabs(rawTabs) {
  const list = sortTabs(rawTabs).flatMap((t) => {
    let site;
    try { if (!t?.incognito && !isRestrictedUrl(t?.url)) site = new URL(t.url).hostname; } catch { /* unparseable: skip */ }
    if (!site || !Number.isSafeInteger(t.id)) return [];
    return [{ id: t.id, title: (typeof t.title === 'string' ? t.title : '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Untitled', site, active: t.active ? 1 : 0 }];
  });
  return list.sort((a, b) => b.active - a.active).slice(0, MAX_VOICE_TABS).map(({ id, title, site }) => ({ id, title, site }));
}

// deps (tests): {chromeApi, route, runVoice, makeProvider, timeoutMs, retryDelayMs}
export async function handleVoice(port, { id, text } = {}, deps = {}) {
  const { chromeApi = globalThis.chrome, route = realRoute, runVoice = realRun, timeoutMs = VOICE_TIMEOUT_MS, retryDelayMs = 1500 } = deps;
  const post = (m) => { try { port.postMessage({ ...m, id }); } catch { /* offscreen gone */ } };
  let key = '', otherKey = '', primaryErr = '';
  // Last failure reason for the options page (session storage, cleared with the browser). Key removed, bounded.
  const note = (error, detail) => {
    let d = String(detail ?? '');
    for (const k of [key, otherKey]) if (k) d = redact(d, k);
    try { Promise.resolve(chromeApi.storage?.session?.set?.({ voiceLastError: { at: Date.now(), error, detail: d.slice(0, 300) } })).catch(() => {}); } catch { /* never throw */ }
  };
  const fail = (error, detail) => { if (detail !== undefined) note(error, detail); post({ kind: 'voice-result', ok: false, reply: '', ran: [], error }); };
  if (busy) return fail('busy');
  busy = true;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const wait = (ms) => new Promise((r) => { const done = () => { clearTimeout(t); ctl.signal.removeEventListener('abort', done); r(); }; const t = setTimeout(done, ms); ctl.signal.addEventListener('abort', done); });
  try {
    const clean = cleanVoiceSettings((await chromeApi.storage.local.get('voice')).voice);
    key = (clean.ok && clean.value[`${clean.value.provider}Key`]) || '';
    if (!key) return fail('no_key', clean.ok ? `no ${clean.value.provider} key saved` : clean.error);
    const { provider: name, model } = clean.value;
    const otherName = name === 'gemini' ? 'openrouter' : 'gemini';
    otherKey = clean.value[`${otherName}Key`] || '';
    const make = (n, apiKey, m) => (deps.makeProvider ?? (n === 'gemini' ? createGemini : createOpenRouter))({ apiKey, model: m || DEFAULT_MODEL[n] }, n);
    // The saved model belongs to the chosen provider; the fallback uses its own default.
    const tries = [[name, key, model], [name, key, model], ...(otherKey ? [[otherName, otherKey, '']] : [])];
    let tabs = [];
    try { tabs = voiceTabs(await chromeApi.tabs.query({ lastFocusedWindow: true })); } catch { /* no tab context: tab.activate stays invalid */ }
    const ex = createReplyStream();
    let posted = false, sealed = false, res, via = '';
    for (let i = 0; i < tries.length; i++) {
      const [n, k, m] = tries[i];
      if (i === 1) { await wait(retryDelayMs); if (ctl.signal.aborted) return fail('timeout', 'aborted while waiting to retry'); }
      if (i === 2) via = n;
      const before = posted, mute = sealed; // a phone already showing text from an earlier try must reset: post as attempt 2
      let last = 1;
      ex.reset();
      res = await runVoice({
        text, tabs, provider: make(n, k, m), signal: ctl.signal,
        onDelta: (chunk, attempt) => {
          if (attempt !== last) { last = attempt; ex.reset(); }
          if (mute) return; // attempt-2 text is already on the phone; the final result carries the reply
          const t = ex.feed(chunk);
          if (t) { const a = before || attempt > 1 ? 2 : 1; posted = true; sealed = a === 2; post({ kind: 'voice-delta', text: t, attempt: a }); }
        },
      });
      if (res.ok || res.errorKind !== 'provider' || res.attempts > 1 || !overloaded(String(res.error)) || ctl.signal.aborted) break;
      if (i === 0) primaryErr = String(res.error);
    }
    if (!res.ok) return fail(ctl.signal.aborted ? 'timeout' : (KIND_TO_ERROR[res.errorKind] ?? 'provider_error'), String(res.error ?? res.errorKind));
    const ran = [];
    for (const c of res.commands) { // same path as a phone 'cmd'; stop at the first failure
      const r = await route({ action: c.action, args: c.args });
      ran.push(r.ok ? { action: c.action, ok: true } : { action: c.action, ok: false, ...(ERRORS.includes(r.error) ? { error: r.error } : {}), ...(r.info === 'no_history' && { info: r.info }) });
      if (!r.ok) break;
    }
    if (via) note('fallback', `${name} overloaded (${primaryErr}); answered by ${via}`);
    else try { Promise.resolve(chromeApi.storage?.session?.remove?.('voiceLastError')).catch(() => {}); } catch { /* never throw */ }
    post({ kind: 'voice-result', ok: ran.every((r) => r.ok), reply: via ? `(via ${LABEL[via]}) ${res.reply}`.slice(0, 200) : res.reply, ran });
  } catch (e) {
    fail(ctl.signal.aborted ? 'timeout' : 'provider_error', `exception: ${e?.name}: ${e?.message}`);
  } finally {
    clearTimeout(timer);
    busy = false;
  }
}
