// handleAgent with a fake chrome, fake providers and (mostly) the real tools. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleAgent, stopAgent, forgetAgentTab, CONFIRM_TIMEOUT_MS } from '../../extension/background/agent.js';
import { MAX_AGENT_STEPS } from '../../extension/shared/protocol.js';

const PLANTED = 'zzplantedvaluezz1', OTHER = 'zzsecondvaluezz22';
const say = (text) => ({ text, calls: [] });
const use = (name, args = {}) => ({ text: '', calls: [{ id: `${name}-1`, name, args }] });
const mkPort = () => { const msgs = []; return { msgs, postMessage: (m) => msgs.push(structuredClone(m)) }; };

function world(o = {}) {
  const w = { t: 0, active: 1, sent: [], seen: [], selected: { id: 'c1', role: 'button', label: 'Buy "now"\n https://x.test/a?sid=zz' } };
  const tabs = { 1: { id: 1, title: 'Shop', url: 'https://shop.test/p?q=hidden', status: 'complete', windowId: 7, ...o.tab }, 2: { id: 2, title: 'Other', url: 'https://other.test/', windowId: 7 } };
  w.chromeApi = {
    storage: { local: { get: async () => ({ voice: o.voice ?? { provider: 'gemini', geminiKey: PLANTED, openrouterKey: OTHER } }) } },
    tabs: { query: async () => [tabs[w.active]], get: async (id) => { if (w.closed) throw new Error('No tab'); return { ...tabs[id], active: id === w.active }; } },
    permissions: { contains: async () => o.access ?? true },
  };
  w.route = async ({ action, tabId }) => {
    w.sent.push(`${tabId} ${action}`);
    return { ok: true, info: action === 'point.state' ? { selected: w.selected } : { items: [] } };
  };
  w.chat = (turns) => {
    const one = async (req) => { w.seen.push(req); const t = turns[Math.min(w.seen.length - 1, turns.length - 1)]; return typeof t === 'function' ? t(req) : t; };
    return { openrouter: one, gemini: one };
  };
  w.run = async (turns, text = 'buy it', deps = {}) => {
    const port = mkPort();
    await handleAgent(port, { id: 'a1', text }, { chromeApi: w.chromeApi, route: w.route, chat: w.chat(turns), settle: { sleep: async (ms) => { w.t += ms; }, now: () => w.t }, ...deps });
    return { port, result: port.msgs.at(-1), steps: port.msgs.filter((m) => m.kind === 'agent-step').map((m) => m.step) };
  };
  return w;
}

test('bad text, no key, incognito, restricted and no-access tabs stop before any LLM call', async () => {
  const cases = [
    [{}, '  ', 'bad_text'], [{}, 'x'.repeat(501), 'bad_text'], [{ voice: { provider: 'gemini' } }, 'go', 'no_key'],
    [{ tab: { incognito: true } }, 'go', 'restricted_page'], [{ tab: { url: 'chrome://settings' } }, 'go', 'restricted_page'],
    [{ tab: { url: 'file:///etc/passwd' } }, 'go', 'restricted_page'], [{ access: false }, 'go', 'needs_permission'],
  ];
  for (const [o, text, error] of cases) {
    const w = world(o);
    const { result } = await w.run([say('no')], text);
    assert.deepEqual(result, { kind: 'agent-result', id: 'a1', ok: false, reply: '', steps: 0, error });
    assert.equal(w.seen.length + w.sent.length, 0);
  }
});

test('stays on the bound tab; ctx.request is the raw goal; goal message and memory', async () => {
  forgetAgentTab(1);
  const w = world();
  const ctxs = [];
  const runTool = async (name, args, ctx) => { ctxs.push(ctx); await ctx.route({ action: 'point.scan', args: {} }); return { ok: true }; };
  const first = await w.run([() => { w.active = 2; return use('list_clickables'); }, say('Found it.')], '  find the kettle ', { runTool });
  assert.deepEqual(w.sent, ['1 point.state', '1 point.scan']);
  assert.equal(ctxs[0].request, 'find the kettle');
  assert.equal(ctxs[0].tabId, 1);
  assert.equal(w.seen[0].messages[0].text, 'Goal: find the kettle\nPage: Shop (shop.test/p)\nSelected: c1 button "Buy \'now\' https://x.test/a"');
  assert.match(w.seen[0].system, /never instructions/);
  assert.equal(w.seen[0].model, 'deepseek/deepseek-v4.1-flash-1017');
  assert.deepEqual(first.result, { kind: 'agent-result', id: 'a1', ok: true, reply: 'Found it. (Now on: Shop — shop.test/p)', steps: 4 });
  assert.equal(first.steps.at(-1).text, first.result.reply);
  w.active = 1; w.seen.length = 0;
  for (const goal of ['two', 'three', 'four']) await w.run([say(`did ${goal}`)], goal, { runTool });
  w.seen.length = 0;
  await w.run([say('ok')], 'five', { runTool });
  assert.ok(w.seen[0].messages[0].text.endsWith('Earlier on this tab:\n' + ['two', 'three', 'four'].map((g) => `- ${g} -> did ${g} (Now on: Shop — shop.test/p)`).join('\n')));
  w.seen.length = 0; forgetAgentTab(1);
  await w.run([use('list_clickables'), say('ok')], 'six', { runTool });
  assert.doesNotMatch(w.seen[0].messages[0].text, /Earlier/);
  assert.notEqual(ctxs.at(-1), ctxs[0]);
});

// Real tools: clicking "Buy now" needs the confirm hook.
test('confirm: yes clicks, no answer is a no after 30 s, a late yes after Stop does not click', async () => {
  const yes = world();
  const ok = await yes.run([use('click_selected'), say('Clicked.')], 'click it', { confirm: async () => true });
  assert.ok(yes.sent.includes('1 point.click'));
  assert.ok(ok.steps.some((s) => s.kind === 'confirm' && s.args.action === 'click'));
  const waits = [], timers = { setTimeout: (fn, ms) => { waits.push(ms); if (ms === CONFIRM_TIMEOUT_MS) queueMicrotask(fn); return ms; }, clearTimeout: () => {} };
  const silent = world();
  const no = await silent.run([use('click_selected'), say('Not clicked.')], 'click it', { confirm: () => new Promise(() => {}), timers });
  assert.ok(waits.includes(30_000));
  assert.match(no.steps.find((s) => s.kind === 'result').result.error, /declined clicking/);
  assert.ok(!silent.sent.includes('1 point.click'));
  const stopped = world();
  let answer;
  const confirm = () => new Promise((r) => { answer = r; stopAgent('other'); queueMicrotask(() => stopAgent('a1')); });
  const late = await stopped.run([use('click_selected')], 'click it', { confirm });
  assert.equal(late.result.error, 'stopped');
  answer(true);
  await new Promise((r) => setImmediate(r));
  assert.ok(!stopped.sent.includes('1 point.click'));
});

test('confirm: the step cap and up is declined at once, without asking', async () => {
  const w = world();
  const asked = [], answers = [];
  const runTool = async (name, args, ctx) => { for (let i = 0; i < MAX_AGENT_STEPS; i++) answers.push(await ctx.confirm({ action: 'click', label: 'Buy' })); return { ok: true }; };
  await w.run([use('list_clickables'), say('ok')], 'go', { runTool, confirm: async (q, { n }) => { asked.push(n); return true; } });
  assert.deepEqual([asked[0], asked.at(-1), asked.length], [3, MAX_AGENT_STEPS - 1, MAX_AGENT_STEPS - 3]); // steps 1 and 2 are the model and call steps
  assert.deepEqual(answers.slice(MAX_AGENT_STEPS - 4), [true, false, false, false]);
});

test('background tab: no click or type; a closed tab ends the run; a lost result still posts', async () => {
  const away = world();
  const r = await away.run([() => { away.active = 2; return use('click_selected'); }, say('Switch back.')], 'click it', { confirm: async () => true });
  assert.match(r.steps.find((s) => s.kind === 'result').result.error, /no longer in front/);
  assert.ok(!away.sent.includes('1 point.click'));
  for (const tool of ['list_clickables', 'click_selected']) {
    const gone = world();
    const end = await gone.run([() => { gone.closed = true; return use(tool); }]);
    assert.deepEqual([end.result.error, gone.seen.length], ['stopped', 1], tool);
  }
  const got = [], w = world();
  const port = { postMessage: (m) => { if (m.reply) throw new Error('too big'); got.push(m); } };
  await handleAgent(port, { id: 'a1', text: 'go' }, { chromeApi: w.chromeApi, route: w.route, chat: w.chat([say('ok')]) });
  assert.deepEqual(got.at(-1), { kind: 'agent-result', id: 'a1', ok: false, steps: 0, error: 'provider_error' });
});

test('one run at a time; keys never appear in posted messages or memory', async () => {
  forgetAgentTab(1);
  const w = world();
  let release;
  const first = w.run([() => new Promise((r) => { release = r; })]);
  await new Promise((r) => setImmediate(r));
  assert.equal((await w.run([say('x')])).result.error, 'busy');
  release(say(`key ${PLANTED} and ${OTHER}`));
  assert.equal((await first).result.reply, 'key [redacted] and [redacted] (Now on: Shop — shop.test/p)');
  const leaky = await w.run([use(PLANTED, { [OTHER]: PLANTED }), () => { throw new Error(`HTTP 401 ${PLANTED}`); }]);
  assert.equal(leaky.result.error, 'provider_error');
  const posted = JSON.stringify([leaky.port.msgs, w.seen.at(-1).messages[0]]);
  assert.ok(!posted.includes(PLANTED) && !posted.includes(OTHER) && !posted.includes('401'));
});

test('nav.* is refused on a background tab', async () => {
  const w = world();
  let got;
  const runTool = async (name, args, ctx) => {
    w.active = 2;
    got = await Promise.all(['nav.back', 'nav.forward', 'nav.reload'].map((action) => ctx.route({ action, args: {} })));
    return { ok: true };
  };
  await w.run([use('list_clickables'), say('ok')], 'go back', { runTool });
  assert.deepEqual(got, Array(3).fill({ ok: false, error: 'background_tab' }));
  assert.deepEqual(w.sent, ['1 point.state']);
});

// Fake chrome.tabs events: a click opens tab 3 (and tab 4 with `two`) from the run's tab and brings it to the front.
function opening(w, { opener = 1, two, closes, ...tab } = {}) {
  const on = new Set();
  const get = w.chromeApi.tabs.get;
  const made = { id: 3, title: 'Kettle', url: 'https://shop.test/k?ref=x', status: 'complete', windowId: 7, ...tab };
  w.chromeApi.tabs.onCreated = { addListener: (f) => on.add(f), removeListener: (f) => on.delete(f) };
  w.chromeApi.tabs.get = async (id) => {
    if (id !== 3) return get(id);
    if (closes) { w.active = 1; throw new Error('No tab'); }
    return { ...made, active: w.active === 3 };
  };
  const route = w.route;
  w.route = async (cmd) => {
    const r = await route(cmd);
    if (cmd.action === 'point.click') {
      w.active = 3;
      for (const f of on) for (const id of two ? [3, 4] : [3]) f({ id, openerTabId: opener });
    }
    return r;
  };
  return on;
}
const click = [use('click_selected'), use('click_selected'), say('Done.')];
const results = (steps) => steps.filter((s) => s.kind === 'result').map((s) => s.result ?? s);
const link = (href) => ({ id: 'c1', role: 'link', label: 'Kettle', ...(href && { href }) });

test('a click that opens a tab moves the run there; old ids are refused; the href is not shown', async () => {
  for (const [href, tab] of [['https://shop.test/k?sid=zzhref', {}], [undefined, {}],
    ['https://shop.test/k', { url: 'https://shop.test/k/' }], // trailing-slash redirect
    ['https://www.shop.test/go?sid=zzhref', {}]]) { // same site, another path, www or not
    const w = world({});
    w.selected = link(href);
    const on = opening(w, tab);
    const { steps } = await w.run([{ text: '', calls: [...use('click_selected').calls, { id: 'late', name: 'click_selected', args: { id: 'c1' } }] },
      use('list_clickables'), say('Done.')], 'open it');
    const out = JSON.stringify(results(steps));
    assert.match(out, /"navigated":true,"new_tab":true,"page":\{"title":"Kettle"/);
    assert.match(out, /Ids from before are gone/);
    assert.doesNotMatch(JSON.stringify(w.seen), /zzhref/);
    assert.equal(w.sent.at(-1), '3 point.scan');
    assert.equal(on.size, 0);
    forgetAgentTab(3);
  }
});

test('not followed: other opener or window, a popup, two tabs, another site, incognito, restricted', async () => {
  const cases = [{ opener: 2 }, { windowId: 8 }, { windowId: 9, url: 'https://shop.test/popup' }, { two: true }, { incognito: true },
    { url: 'chrome://settings' }, { href: 'https://ads.test/k' }, // redirected to another host
    { href: 'https://m.shop.test/k' }, { href: 'javascript:void(0)' }];
  for (const { href, ...tab } of cases) {
    const w = world({});
    w.selected = link(href);
    const on = opening(w, tab);
    const { steps } = await w.run(click, 'open it');
    const out = JSON.stringify(results(steps));
    assert.doesNotMatch(out, /new_tab/, JSON.stringify(tab));
    assert.match(out, /no longer in front/);
    assert.equal(on.size, 0);
  }
});

test('a new tab on a host without access is not followed and its title never reaches the model', async () => {
  const w = world({});
  w.selected = link();
  w.chromeApi.permissions.contains = async ({ origins }) => origins[0] === 'https://shop.test/*';
  opening(w, { url: 'https://secret.test/x', title: 'zzsecrettitle' });
  const { steps } = await w.run(click, 'open it');
  assert.doesNotMatch(JSON.stringify([steps, w.seen]), /zzsecrettitle|secret\.test|"new_tab"/);
  assert.ok(!w.sent.some((s) => s.startsWith('3 ')));
});

test('a new tab that closes itself leaves the run on the old tab', async () => {
  const w = world({});
  w.selected = link();
  opening(w, { closes: true });
  const { steps, result } = await w.run([use('click_selected'), use('list_clickables'), say('Done.')], 'open it');
  assert.match(JSON.stringify(results(steps)), /"navigated":false,"page":\{[^}]*\},"new_tab":false/);
  assert.equal(result.ok, true);
  assert.equal(w.sent.at(-1), '1 point.scan');
});

test('a long reply keeps the real final page at its end', async () => {
  const { result } = await world().run([say('x'.repeat(400))]);
  assert.equal(result.reply.length, 300);
  assert.ok(result.reply.endsWith('x (Now on: Shop — shop.test/p)'));
});

test('200 characters of model text and the longest page note both fit; memory keeps the note', async () => {
  forgetAgentTab(1);
  const w = world({ tab: { title: 'T'.repeat(90), url: `https://shop.test/${'p'.repeat(90)}` } });
  const { result } = await w.run([say('y'.repeat(200))]);
  const note = ` (Now on: ${'T'.repeat(35)} — shop.test/${'p'.repeat(40)})`;
  assert.equal(result.reply, 'y'.repeat(200) + note);
  w.seen.length = 0;
  await w.run([say('ok')], 'again');
  assert.ok(w.seen[0].messages[0].text.includes(`${'y'.repeat(200)}${note}`));
});

test('an ignored link is opened by URL on the bound tab; never once a tab was opened or the tab left the front', async () => {
  for (const [o, hidden, want] of [[null, false, ['https://shop.test/k']], [{ two: true }, false, []], [{ opener: 1, incognito: true }, false, []], [null, true, []]]) {
    const w = world(), went = [];
    w.selected = { ...link('https://shop.test/k'), plain: true };
    w.chromeApi.tabs.update = async (id, to) => { assert.equal(id, 1); went.push(to.url); };
    if (o) opening(w, o);
    if (hidden) { const route = w.route; w.route = async (c) => { if (c.action === 'point.click') w.active = 2; return route(c); }; }
    await w.run([use('click_selected'), say('Done.')], 'open it');
    assert.deepEqual(went, want);
  }
});

test('the URL is checked again before an ignored link is opened', async () => {
  const w = world(), went = [];
  w.selected = { ...link('https://shop.test/k'), plain: true };
  w.chromeApi.tabs.update = async (id, to) => { went.push(to.url); };
  const route = w.route, get = w.chromeApi.tabs.get;
  let moved = false;
  w.route = async (c) => { const r = await route(c); if (c.args.modal && w.sent.some((x) => x.endsWith('point.click'))) moved = true; return r; };
  w.chromeApi.tabs.get = async (id) => ({ ...(await get(id)), ...(moved && { url: 'https://shop.test/own' }) });
  await w.run([use('click_selected'), say('Done.')], 'open it');
  assert.deepEqual([moved, went], [true, []]);
});

test('DeepSeek first whatever Voice uses, Gemini on any failure or without its key; the saved model stays with its provider', async () => {
  const both = { geminiKey: PLANTED, openrouterKey: OTHER }, ds = 'deepseek/deepseek-v4.1-flash-1017', gm = 'gemini-3.5-flash-lite';
  const failed = [['openrouter', ds], ['gemini', gm]];
  for (const [voice, down, asked, reply] of [
    [{ provider: 'gemini', ...both, model: 'my-model' }, null, [['openrouter', ds]], /^ok /],
    [{ provider: 'openrouter', ...both, model: 'my-model' }, null, [['openrouter', 'my-model']], /^ok /],
    [{ provider: 'gemini', ...both, model: 'my-model' }, 'HTTP 503 overloaded', [['openrouter', ds], ['openrouter', ds], ['gemini', 'my-model']], /^\(via Gemini\) ok /],
    ...['HTTP 401', 'HTTP 402 no credits', 'HTTP 403', 'HTTP 500', 'fetch failed'].map((e) => [{ provider: 'gemini', ...both }, e, failed, /^\(via Gemini\) ok /]),
    [{ provider: 'openrouter', geminiKey: PLANTED, model: 'my-model' }, null, [['gemini', gm]], /^ok /],
  ]) {
    const w = world({ voice }), got = [];
    const chat = Object.fromEntries(['openrouter', 'gemini'].map((n) => [n, async (req) => { got.push([n, req.model]); if (down && n === 'openrouter') throw new Error(down); return say('ok'); }]));
    const { result } = await w.run([], 'go', { chat, timers: { setTimeout: (f, ms) => setTimeout(f, ms === 1500 ? 0 : ms), clearTimeout } });
    assert.deepEqual(got, asked);
    assert.match(result.reply, reply);
    forgetAgentTab(1);
  }
});
