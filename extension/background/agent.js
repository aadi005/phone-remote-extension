// Point agent goals from the phone (docs/AGENT.md §6): settings, tab, tools and per-tab memory around agent/loop.js.
// One run at a time. Keys never go into posted messages; provider error text is never posted.
import { route as realRoute } from './router.js';
import { startRun, addStep, endRun, confirmed } from './panel.js';
import { pickTarget } from './targets.js';
import { isRestricted, hasAccess } from './permissions.js';
import { overloaded } from './voice.js';
import { runAgent } from '../agent/loop.js';
import { SYSTEM_PROMPT, goalMessage } from '../agent/prompt.js';
import { TOOLS, validateCall, runTool as realRunTool, scrub } from '../agent/tools.js';
import { pagePath } from '../agent/match.js';
import { chat as geminiChat, GEMINI_DEFAULT_MODEL } from '../llm/gemini.js';
import { chat as openrouterChat, OPENROUTER_DEFAULT_MODEL } from '../llm/openrouter.js';
import { redact } from '../llm/http.js';
import { cleanVoiceSettings } from '../options/settings.js';
import { MAX_AGENT_STEPS } from '../shared/protocol.js';

export const CONFIRM_TIMEOUT_MS = 30_000;
const PROVIDER = {
  gemini: { label: 'Gemini', chat: geminiChat, model: GEMINI_DEFAULT_MODEL },
  openrouter: { label: 'DeepSeek', chat: openrouterChat, model: OPENROUTER_DEFAULT_MODEL },
};
const memory = new Map(); // tabId -> last 3 [{goal, reply}]
let current = null; // {id, stop: AbortController} of the run in progress

export const forgetAgentTab = (tabId) => memory.delete(tabId);
globalThis.chrome?.tabs?.onRemoved?.addListener(forgetAgentTab);
export function stopAgent(id) { if (current && current.id === id) current.stop.abort(); }
export function stopAllAgents() { current?.stop.abort(); }

// A link's tab may land elsewhere on the same site (trailing slash, redirect), never on another one.
const site = (u) => { try { return new URL(u).host.replace(/^www\./, ''); } catch { return ''; } };

// Posts {kind:'agent-step', id, step} per step, then one {kind:'agent-result', id, ok, reply, steps, error?}.
// confirm({label, action}, {id, n, signal}) -> Promise<boolean> is the human's answer to confirm step n.
// deps (tests): {chromeApi, route, runTool, chat: {gemini, openrouter}, confirm, timers, settle}
export async function handleAgent(port, { id, text } = {}, deps = {}) {
  const { chromeApi = globalThis.chrome, route = realRoute, runTool = realRunTool, confirm = async () => false, timers = globalThis } = deps;
  let keys = [];
  const clean = (value) => (value === undefined ? value : JSON.parse(keys.reduce(redact, JSON.stringify(value))));
  const raw = (m) => port.postMessage({ ...m, id });
  // The phone waits for a result: if one cannot be posted, try a minimal one. A second failure means offscreen is gone.
  let shown; // this run in the side panel; the panel never affects what the phone gets
  const panel = (fn) => { try { if (shown) fn(); } catch { /* panel only */ } };
  const post = (m) => { if (m.kind === 'agent-step') panel(() => addStep(shown, clean(m.step))); try { raw(clean(m)); } catch { try { if (m.kind === 'agent-result') raw({ kind: m.kind, ok: false, steps: 0, error: 'provider_error' }); } catch { /* gone */ } } };
  const done = ({ ok = false, reply = '', steps = 0, error }) => {
    panel(() => endRun(shown, clean({ ok, reply, ...(error && { error }) })));
    post({ kind: 'agent-result', ok, reply: reply.slice(0, 300), steps, ...(error && { error }) });
  };
  // Last failure for the laptop only (session storage, never posted). Keys removed, URL queries stripped, bounded.
  const store = (run) => { try { Promise.resolve(run(chromeApi.storage?.session)).catch(() => {}); } catch { /* never throw */ } };
  const note = (error, e) => store((s) => s?.set?.({ agentLastError: { at: Date.now(), error, message: scrub(keys.reduce(redact, String(e?.message ?? e)), 300) } }));
  const goalText = typeof text === 'string' ? text.trim() : '';
  if (!goalText || goalText.length > 500) return done({ error: 'bad_text' });
  if (current) return done({ error: 'busy' });
  const stop = new AbortController();
  current = { id, stop };
  try {
    const saved = cleanVoiceSettings((await chromeApi.storage.local.get('voice')).voice);
    const settings = saved.ok ? saved.value : {};
    const { provider, model } = settings;
    keys = [settings.geminiKey, settings.openrouterKey].filter(Boolean);
    // The agent asks DeepSeek first whatever Voice uses; the saved model applies only to the provider it was saved for.
    const providers = ['openrouter', 'gemini'].filter((name) => settings[`${name}Key`]).map((name) => ({
      label: PROVIDER[name].label,
      model: (name === provider && model) || PROVIDER[name].model,
      chat: async (req) => {
        const used = (name === provider && model) || PROVIDER[name].model;
        const res = await (deps.chat?.[name] ?? PROVIDER[name].chat)({ ...req, key: settings[`${name}Key`], model: used });
        panel(() => { // the header names who answered last; tokens add up over the run
          Object.assign(shown, clean({ provider: PROVIDER[name].label, model: used }));
          shown.tokens.input += res?.usage?.inputTokens ?? 0;
          shown.tokens.output += res?.usage?.outputTokens ?? 0;
        });
        return res;
      },
    }));
    if (!providers.length) return done({ error: 'no_key' });
    try { shown = startRun(clean({ id, goal: goalText, provider: providers[0].label, model: providers[0].model })); } catch { /* panel only */ }

    // The goal is for the tab that is active now; every page action of this run goes to it.
    const tab = await pickTarget('point.state', chromeApi);
    if (!tab || tab.id == null || tab.incognito || isRestricted(tab.url)) return done({ error: 'restricted_page' });
    if (!(await hasAccess(tab, chromeApi))) return done({ error: 'needs_permission' });
    let tabId = tab.id; // moves only to a tab the agent's own press opened

    let signal = stop.signal; // the run's signal once a tool runs: covers Stop, timeout and the end of the run
    // A closed tab ends the run ('stopped'): no more LLM calls for a page that is gone.
    const tabs = { get: () => chromeApi.tabs.get(tabId).catch(() => { stop.abort(); return null; }) };
    const send = async (cmd) => {
      const now = await tabs.get();
      if (signal.aborted || !now) return { ok: false, error: 'unsupported' };
      if ((cmd.action === 'point.click' || cmd.action === 'point.type' || cmd.action.startsWith('nav.')) && !now.active) return { ok: false, error: 'background_tab' };
      return route({ ...cmd, tabId }, chromeApi);
    };
    const ctx = { route: send, tabs, tabId, request: goalText, ...(deps.settle && { settle: deps.settle }) };
    // A real navigation of the bound tab, for a link whose click the page ignored.
    ctx.go = async (url, from) => {
      const now = await tabs.get();
      if (signal.aborted || !now?.active || now.url !== from) return false; // the page moved on by itself
      return chromeApi.tabs.update(tabId, { url }).then(() => true, () => false);
    };
    // Watch one press. -> (from, href, land): undefined (stay), {tab} (the run is now bound to it) or {closed} (it went
    // away first). Followed only when it is the one tab the press opened, in front, in the same window, on a host we
    // have access to and, for a link, on the link's host. land(get) waits for it to load; null when it is gone.
    ctx.watchNewTab = () => {
      const opened = [];
      const onCreated = (t) => { if (t.openerTabId === tabId) opened.push(t.id); };
      chromeApi.tabs.onCreated?.addListener(onCreated);
      return async (from, href, land) => {
        chromeApi.tabs.onCreated?.removeListener(onCreated);
        const stay = opened.length ? { opened: true } : undefined; // a press that opened a tab is never repeated
        if (!from || opened.length !== 1) return stay; // two or more: which one the press meant is a guess
        const [newId] = opened;
        const t = await land(() => chromeApi.tabs.get(newId).catch(() => null));
        if (!t) return { closed: true };
        const url = t.url || t.pendingUrl; // the page whose title and path would be reported
        if (!t.active || t.windowId !== from.windowId || t.incognito || isRestricted(url) || !(await hasAccess({ url }, chromeApi))
          || (href && site(href) !== site(url))) return stay;
        ctx.tabId = tabId = newId;
        return { tab: t };
      };
    };

    const execute = (name, args, run) => {
      signal = run.signal;
      ctx.turn = run.turn;
      ctx.confirm = (question) => new Promise((resolve) => {
        const n = run.emit({ kind: 'confirm', tool: name, args: question, text: `Confirm ${question.action}: ${question.label}` });
        if (!(n < MAX_AGENT_STEPS)) return resolve(false); // offscreen drops this step: the phone cannot see it
        const answer = (yes) => { panel(() => confirmed(shown, n)); timers.clearTimeout(timer); run.signal.removeEventListener('abort', no); resolve(yes === true && !run.signal.aborted); };
        const no = () => answer(false);
        const timer = timers.setTimeout(no, CONFIRM_TIMEOUT_MS);
        run.signal.addEventListener('abort', no);
        Promise.resolve().then(() => confirm(question, { id, n, signal: run.signal })).then(answer, no);
      });
      return runTool(name, args, ctx);
    };

    const goal = async () => {
      const state = await send({ action: 'point.state', args: {} });
      const item = state?.ok ? state.info?.selected : null;
      return goalMessage({ goal: goalText, page: { title: scrub(tab.title), path: pagePath(tab.url) },
        selected: item && { id: item.id, role: item.role, label: scrub(item.label) }, earlier: memory.get(tabId) });
    };

    // The true end of the run, told to the user whatever the model claims.
    const where = async () => {
      const end = await tabs.get();
      return end ? ` (Now on: ${scrub(end.title, 35)} — ${pagePath(end.url).slice(0, 50)})` : ''; // under 100: the model has 200
    };

    let cause;
    const result = await runAgent({ where, onError: (e) => { cause = e; }, providers, system: SYSTEM_PROMPT, goal, tools: TOOLS, validate: validateCall, execute, overloaded,
      signal: stop.signal, timers, onStep: (step) => post({ kind: 'agent-step', step }) });
    memory.set(tabId, [...(memory.get(tabId) ?? []), { goal: goalText, reply: scrub(keys.reduce(redact, result.reply || `failed: ${result.error}`), 300) }].slice(-3));
    if (result.ok) store((s) => s?.remove?.('agentLastError'));
    else if (cause !== undefined) note(result.error, cause);
    done(result);
  } catch (e) {
    note('provider_error', e);
    done({ error: 'provider_error' }); // e.g. storage or tabs failed
  } finally {
    current = null;
  }
}
