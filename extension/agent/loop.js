// The Point agent loop (docs/AGENT.md §6). Pure: providers, tools, validator and timers are passed in.
// History is provider-neutral and sent whole on every chat() call. Never throws: resolves {ok, reply, steps, error?}.
export const LIMITS = { llmCalls: 25, callsPerTurn: 5, toolCalls: 50, runMs: 180_000, chatMs: 30_000, retryMs: 1500, badStreak: 3 };
const TURN_LIMIT = `Only ${LIMITS.callsPerTurn} tool calls per turn; this one was skipped.`;
const RUN_LIMIT = `All ${LIMITS.toolCalls} tool calls of this run are used; this one was skipped. Reply now.`;
const MALFORMED = 'Your last tool call was malformed. Call a listed tool with a JSON object, or reply.';

// providers: [{label, chat({messages, tools, system, signal})}], the chosen one first, then an optional fallback.
// where() -> a note on the final page, appended to the reply. goal() -> the first user message. execute(name, args, {emit, signal, turn}) -> tool result. signal: the Stop button.
export async function runAgent({ providers, system, goal, tools, validate, execute, overloaded, onStep = () => {}, onError = () => {}, where, signal, timers = globalThis }) {
  const run = new AbortController();
  const abort = (why) => run.abort(why);
  const onStop = () => abort('stopped');
  if (signal?.aborted) onStop(); else signal?.addEventListener('abort', onStop);
  const timer = timers.setTimeout(() => abort('timeout'), LIMITS.runMs);
  // Stop and the run timeout end the run even while a chat or tool call ignores the signal.
  const live = (start) => new Promise((resolve, reject) => {
    if (run.signal.aborted) return reject(run.signal.reason);
    const onAbort = () => reject(run.signal.reason);
    run.signal.addEventListener('abort', onAbort);
    Promise.resolve().then(start).then(resolve, reject).finally(() => run.signal.removeEventListener('abort', onAbort));
  });

  let n = 0, over = false;
  // Returns the step's number (nothing once the run is over): a confirm is answered by it.
  const emit = (step) => { if (over) return; ++n; try { onStep({ n, ...step }); } catch { /* a listener must not end the run */ } return n; };
  const finish = (ok, reply, error) => {
    emit(ok ? { kind: 'final', text: reply } : { kind: 'error', text: error });
    over = true;
    return { ok, reply, steps: n, ...(error && { error }) };
  };
  const fail = (error) => finish(false, '', error);

  let at = 0, llmCalls = 0, toolCalls = 0, bad = 0;
  // One model turn. On overload: wait, retry once. Any provider failure: use the other provider for the rest of the run.
  async function turn(messages) {
    let retried = false;
    for (;;) {
      if (llmCalls >= LIMITS.llmCalls) return null;
      llmCalls++;
      try {
        return await live(() => providers[at].chat({ messages: [...messages], tools, system, signal: AbortSignal.any([run.signal, AbortSignal.timeout(LIMITS.chatMs)]) }));
      } catch (e) {
        if (run.signal.aborted) throw e;
        if (!retried && overloaded(String(e?.message ?? e))) {
          retried = true;
          let wait;
          try { await live(() => new Promise((r) => { wait = timers.setTimeout(r, LIMITS.retryMs); })); } finally { timers.clearTimeout(wait); }
        } else if (at + 1 < providers.length) { at++; retried = false; } else throw e;
      }
    }
  }

  try {
    const history = [{ role: 'user', text: await live(goal) }];
    for (;;) {
      const res = await turn(history);
      if (!res) return fail('max_steps');
      const { text = '', calls = [], raw } = res;
      if (!calls.length) {
        const reply = text.trim(), via = at ? `(via ${providers[at].label}) ` : '';
        if (!reply) return fail('invalid_output');
        let end = '';
        try { if (where) end = await live(where); } catch (e) { if (run.signal.aborted) throw e; }
        return finish(true, (via + reply).slice(0, 300 - end.length) + end);
      }
      emit({ kind: 'model', text });
      // A nameless call cannot be echoed back to a provider: drop the turn and say so instead.
      if (calls.some((c) => !c.name)) {
        emit({ kind: 'result', result: { ok: false, error: MALFORMED }, text: MALFORMED });
        if (++bad >= LIMITS.badStreak) return fail('invalid_output');
        // The stand-in model turn keeps two user turns (goal or tool results, then this) from touching.
        history.push({ role: 'assistant', text: '(malformed call)', calls: [] }, { role: 'user', text: MALFORMED });
        continue;
      }
      history.push({ role: 'assistant', text, calls, raw });
      for (const [i, c] of calls.entries()) {
        const report = (result) => { emit({ kind: 'result', tool: c.name, result, text: result.error ?? JSON.stringify(result) }); history.push({ role: 'tool', callId: c.id, name: c.name, result }); };
        const skip = i >= LIMITS.callsPerTurn ? TURN_LIMIT : toolCalls >= LIMITS.toolCalls ? RUN_LIMIT : null;
        if (skip) { report({ ok: false, error: skip }); continue; }
        toolCalls++;
        emit({ kind: 'call', tool: c.name, args: c.args, text: c.argsError ?? JSON.stringify(c.args ?? {}) });
        const invalid = c.argsError ? `Invalid arguments for ${c.name}: ${c.argsError}.` : validate(c.name, c.args);
        const result = invalid ? { ok: false, error: invalid } : await live(() => execute(c.name, c.args, { emit, signal: run.signal, turn: llmCalls }));
        report(result);
        bad = invalid ? bad + 1 : 0;
        if (bad >= LIMITS.badStreak) return fail('invalid_output');
      }
    }
  } catch (e) {
    if (run.signal.aborted) return fail(run.signal.reason);
    try { onError(e); } catch { /* a listener must not end the run */ }
    if (e?.name === 'TimeoutError') return fail('timeout');
    return fail(overloaded(String(e?.message ?? e)) ? 'rate_limited' : 'provider_error');
  } finally {
    over = true; timers.clearTimeout(timer);
    signal?.removeEventListener('abort', onStop);
    abort('done'); // nothing still running may touch the page after the run
  }
}
