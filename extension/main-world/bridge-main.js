// MAIN-world RPC bridge (PLAN 6.2). Classic script, runs at document_start in the page's own JS world.
// Site files (youtube-main.js, netflix-main.js...) call window.__prRegister(namespace, {method: fn}). The isolated-world
// content script then sends CustomEvent('__pr_req', {detail: JSON '{id, ns, method, args}'}) on `document` and gets
// CustomEvent('__pr_res', {detail: JSON '{id, ok, result? | error?}'}) back. Only registered namespace/method pairs can
// run (a fixed table, own properties only); there is no eval, no dynamic code, no property-path lookup.
(() => {
  'use strict';
  const g = globalThis;
  if (g.__prRegister) return; // idempotent (static + dynamic injection)
  const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/;
  const MAX_ARGS = 4;
  const MAX_STR = 200;
  const MAX_RES = 8192;
  const registry = new Map(); // ns -> frozen null-prototype table {method: fn}

  const okArg = (a) => a === null || typeof a === 'boolean' || (typeof a === 'number' && Number.isFinite(a))
    || (typeof a === 'string' && a.length <= MAX_STR);

  function register(ns, methods) {
    if (typeof ns !== 'string' || !NAME_RE.test(ns) || !methods || typeof methods !== 'object') return false;
    if (registry.has(ns)) return false; // first registration wins; the page cannot swap a table afterwards
    const table = Object.create(null);
    for (const k of Object.keys(methods)) if (NAME_RE.test(k) && typeof methods[k] === 'function') table[k] = methods[k];
    registry.set(ns, Object.freeze(table));
    return true;
  }

  const reply = (obj) => {
    let s;
    try { s = JSON.stringify(obj); } catch { s = JSON.stringify({ id: obj && obj.id, ok: false, error: 'bad_result' }); }
    if (s.length > MAX_RES) s = JSON.stringify({ id: obj.id, ok: false, error: 'too_large' });
    try { g.document.dispatchEvent(new g.CustomEvent('__pr_res', { detail: s })); } catch { /* document gone */ }
    return s;
  };

  // Pure-ish request handler (exported for tests). detail = the JSON string from the request event.
  function handle(detail) {
    let req;
    try { req = JSON.parse(detail); } catch { return null; }
    if (!req || typeof req !== 'object' || typeof req.id !== 'string' || req.id.length > 64) return null;
    const id = req.id;
    const fail = (error) => reply({ id, ok: false, error });
    const { ns, method, args } = req;
    if (typeof ns !== 'string' || typeof method !== 'string' || !NAME_RE.test(ns) || !NAME_RE.test(method)) return fail('bad_request');
    if (ns === '__pr' && method === 'ping') return reply({ id, ok: true, result: [...registry.keys()] });
    const table = registry.get(ns);
    if (!table || !Object.hasOwn(table, method)) return fail('not_allowed');
    const list = args === undefined ? [] : args;
    if (!Array.isArray(list) || list.length > MAX_ARGS || !list.every(okArg)) return fail('bad_args');
    try {
      const result = table[method](...list);
      return reply({ id, ok: true, result: result === undefined ? null : result });
    } catch (e) {
      return fail(String((e && e.message) || 'error').slice(0, 80));
    }
  }

  Object.defineProperty(g, '__prRegister', { value: register, configurable: false, writable: false });
  try {
    g.document.addEventListener('__pr_req', (ev) => { handle(ev && ev.detail); }, true);
  } catch { /* no document */ }
  // Test hook (harmless: handle() only reaches the allowlisted table).
  Object.defineProperty(g, '__prBridge', { value: Object.freeze({ handle, namespaces: () => [...registry.keys()] }), configurable: false });
})();
