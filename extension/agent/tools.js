// The six page tools of the Point agent (docs/AGENT.md §4): declarations, validation and executors.
// ctx = {route, tabs, tabId, request, confirm, settle?: {sleep, now}}; one ctx per run (the tools keep scan state on it).
// ctx.route must act on tab ctx.tabId. ctx.confirm({label}) resolves true only on a human yes (false after its timeout).
import { rankMatches, orderResults, isRisky, unsaidWord, normalize, pagePath } from './match.js';

const str = (maxLength) => ({ type: 'string', minLength: 1, maxLength });
const int = (maximum) => ({ type: 'integer', minimum: 1, maximum });
const oneOf = (...values) => ({ type: 'string', enum: values });
const ID = { type: 'string', pattern: '^c[0-9]{1,5}$' };
const tool = (name, description, properties, required = []) => ({ name, description, parameters: { type: 'object', properties, required } });

export const TOOLS = [
  tool('list_clickables', 'List clickable items on the page (by default only those on screen).',
    { filter: { type: 'string', maxLength: 60 }, region: oneOf('main', 'nav', 'side', 'any'), in_view: { type: 'boolean' }, limit: int(60) }),
  tool('find_clickable', 'Find up to 5 items whose label matches a query, best first. Use for "go to the search bar".',
    { query: str(80), role: oneOf('link', 'button', 'textbox', 'tab', 'menuitem', 'checkbox', 'option', 'any') }, ['query']),
  tool('list_results', 'Numbered content results in reading order, without ads. Use for "the 3rd result".',
    { kind: oneOf('any', 'video'), limit: int(20) }),
  tool('move_selector', 'Highlight an item by id, or move the highlight one step. Give exactly one of id or direction. Does not click.',
    { id: ID, direction: oneOf('up', 'down', 'left', 'right') }),
  tool('click_selected', 'Click the highlighted item, or the item with this id.', { id: ID }),
  tool('type_text', "Type the user's own words into a text field (highlighted, or by id). submit presses Enter.",
    { text: str(200), submit: { type: 'boolean' }, id: ID }, ['text']),
];

const NAMES = TOOLS.map((t) => t.name).join(', ');
const cut = (s, n) => String(s).slice(0, n);
const summary = ({ properties, required }) => `{${Object.entries(properties).map(([k, s]) => `${k}${required.includes(k) ? '' : '?'}: ${
  s.enum?.join('|') ?? s.pattern ?? (s.maxLength ? `${s.type} ${s.minLength ?? 0}..${s.maxLength} chars` : s.maximum ? `1..${s.maximum}` : s.type)}`).join(', ')}}`;

function problem(value, s) {
  if (s.type === 'integer') return Number.isInteger(value) && value >= 1 && value <= s.maximum ? null : `must be a whole number 1..${s.maximum}`;
  if (typeof value !== s.type) return `must be a ${s.type}`;
  if (s.enum && !s.enum.includes(value)) return `must be one of ${s.enum.join('|')}`;
  if (s.pattern && !new RegExp(s.pattern).test(value)) return 'is not an item id like c12';
  if (value.length < (s.minLength ?? 0)) return 'is too short';
  if (value.length > s.maxLength) return 'is too long';
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u001f\u007f]/.test(value) ? 'has control characters' : null;
}

// -> null when the call is well formed, else the message for the model.
export function validateCall(name, args = {}) {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) return `Unknown tool "${cut(name, 40)}". Use one of: ${NAMES}.`;
  const bad = (field, why, got) => `Invalid arguments for ${name}: ${field} ${why} (got ${cut(JSON.stringify(got) ?? 'nothing', 40)}). Schema: ${summary(t.parameters)}.`;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return bad('arguments', 'must be an object', args);
  const { properties, required } = t.parameters;
  const missing = required.find((k) => args[k] === undefined);
  if (missing) return bad(missing, 'is required', undefined);
  for (const [k, v] of Object.entries(args)) {
    const why = Object.hasOwn(properties, k) ? problem(v, properties[k]) : 'is not a known field';
    if (why) return bad(cut(k, 40), why, v);
  }
  if (name === 'move_selector' && (args.id === undefined) === (args.direction === undefined)) return 'move_selector needs exactly one of "id" or "direction".';
  return null;
}

const NO_SELECTION = 'Nothing is selected. Call move_selector with an id first, or pass "id".';
const PASSWORD = 'Refusing to type into a password field.';
const CHANGED = 'The page changed (navigation). Ids from before are gone; call list_clickables again.';
const RESTRICTED = 'This page (browser or Web Store page) cannot be controlled.';
const NO_ACCESS = 'No access to this site. Tell the user: on the laptop, click the extension icon and choose "Enable on all sites".';

class ToolError extends Error {}
const stop = (message) => { throw new ToolError(message); };

// Page text that may reach the model: URLs inside it lose their query and hash, then it is cut.
const scrub = (s, n = 80) => cut(String(s ?? '').replace(/((?:https?:\/\/|www\.|[^\s?#/]*\/)[^\s?#]*)[?#]\S*/gi, '$1'), n);
const quoted = (s) => scrub(s).replaceAll('"', "'"); // a label must not close the quotes around it
const view = (it) => ({ id: it.id, role: it.role, label: scrub(it.label), region: it.region, in_view: !!it.inView });
const short = ({ id, label }) => ({ id, label: scrub(label) });

// Content error -> the §4 string. -> the content script's info on success.
const send = async (ctx, action, args = {}) => unwrap(ctx, await ctx.route({ action, args }), args);
function unwrap(ctx, r, args = {}) {
  if (r?.ok) return r.info;
  if (r?.info === 'stale_id') {
    stop(`Id ${args.id ?? ctx.current} is not on the page any more or never existed (last scan had ${ctx.range ?? 'none'}). Call list_clickables or find_clickable again.`);
  }
  if (r?.info === 'no_selection') stop(NO_SELECTION);
  if (r?.info === 'password') stop(PASSWORD);
  if (r?.info === 'not_field') stop(`${ctx.current} ("${ctx.label}") is not a text field. Call find_clickable with role "textbox" first.`);
  if (r?.error === 'needs_permission' || r?.error === 'no_receiver') stop(NO_ACCESS);
  if (r?.error === 'restricted_page' || r?.error === 'no_media') stop(RESTRICTED);
  stop(CHANGED); // no reply: the page went away under the command
}

async function scan(ctx) {
  const info = await send(ctx, 'point.scan');
  const nums = info.items.map((it) => Number(it.id.slice(1)));
  ctx.range = nums.length ? `c${Math.min(...nums)}–c${Math.max(...nums)}` : null;
  return info;
}

// The highlighted item (after highlighting `id` when given); null when there is none or it is a password field.
async function current(ctx, id) {
  if (id !== undefined) await send(ctx, 'point.select', { id });
  const item = (await send(ctx, 'point.state')).selected;
  if (item) Object.assign(ctx, { current: item.id, label: quoted(item.label) });
  return item;
}

async function target(ctx, id) {
  const item = await current(ctx, id);
  if (!item) stop(id === undefined ? NO_SELECTION : PASSWORD); // a selected id with no state is a password field
  return item;
}

// Human yes, then make sure the thing they agreed to is still the thing that gets pressed.
async function confirmed(ctx, item) {
  const url = (await ctx.tabs.get(ctx.tabId)).url;
  let yes = false;
  try { yes = await ctx.confirm({ label: scrub(item.label) }); } catch { /* no answer is a no */ }
  if (yes !== true) stop(`The user declined clicking "${quoted(item.label)}". Do not retry; tell the user.`);
  const now = await current(ctx, item.id);
  if ((await ctx.tabs.get(ctx.tabId)).url !== url || !now || ['id', 'role', 'label', 'href'].some((k) => now[k] !== item[k])) stop(CHANGED);
}

// Wait for a click or submit to land: 400 ms, then until the tab is complete and its URL has held for 500 ms (4 s cap).
async function settle(ctx) {
  const { sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now } = ctx.settle ?? {};
  const start = now();
  await sleep(400);
  let url, since;
  for (;;) {
    const tab = await ctx.tabs.get(ctx.tabId);
    if (tab.url !== url) { url = tab.url; since = now(); }
    if ((tab.status === 'complete' && now() - since >= 500) || now() - start >= 4000) return tab;
    await sleep(250);
  }
}

function outcome(ctx, before, tab) {
  const navigated = tab.url !== before.url;
  if (navigated) ctx.moved = true; // a new document restarts at c1: old ids must not be reused
  return { navigated, page: { title: scrub(tab.title), path: pagePath(tab.url) } };
}

const RUN = {
  async list_clickables({ filter, region = 'any', in_view = true, limit = 30 }, ctx) {
    const tab = await ctx.tabs.get(ctx.tabId);
    const { items, frames_skipped } = await scan(ctx);
    ctx.moved = false;
    const want = normalize(filter);
    const all = items.filter((it) => (!in_view || it.inView) && (region === 'any' || it.region === region) && normalize(it.label).includes(want));
    const shown = all.slice(0, limit).map(view);
    return { page: { title: scrub(tab.title), path: pagePath(tab.url) }, total: all.length, shown: shown.length, items: shown,
      truncated: all.length > shown.length, frames_skipped };
  },
  async find_clickable({ query, role }, ctx) {
    const { items } = await scan(ctx);
    ctx.moved = false;
    return { matches: rankMatches(items, query, role).map((m) => ({ ...view(m.item), score: m.score })) };
  },
  async list_results({ kind, limit = 10 }, ctx) {
    const { items } = await scan(ctx);
    ctx.moved = false;
    return { results: orderResults(items, kind).slice(0, limit).map((it, i) => ({ n: i + 1, ...short(it) })) };
  },
  async move_selector({ id, direction }, ctx) {
    if (id !== undefined) {
      const before = (await scan(ctx)).items.find((it) => it.id === id);
      const info = await send(ctx, 'point.select', { id });
      return { selected: { ...short(info), role: info.role }, scrolled: !!before && !before.inView };
    }
    const from = await current(ctx);
    if (!from) stop(NO_SELECTION);
    const info = await send(ctx, 'point.move', { dir: direction });
    if (info.edge) stop(`No clickable item to the ${direction} of ${from.id} within one screen. Try another direction or find_clickable.`);
    return { selected: { ...short(info), role: info.role }, scrolled: !!info.scrolled };
  },
  async click_selected({ id }, ctx) {
    const item = await target(ctx, id);
    if (isRisky(item)) await confirmed(ctx, item);
    const before = await ctx.tabs.get(ctx.tabId);
    await send(ctx, 'point.click');
    return { clicked: short(item), ...outcome(ctx, before, await settle(ctx)) };
  },
  async type_text({ text, submit = false, id }, ctx) {
    const word = unsaidWord(text, ctx.request);
    if (word !== null) stop(`type_text may only type words the user said; "${cut(word || text, 40)}" is not in the request.`);
    const item = await target(ctx, id);
    if (submit && (isRisky(item) || item.form_risky)) await confirmed(ctx, item);
    const before = await ctx.tabs.get(ctx.tabId);
    const r = await ctx.route({ action: 'point.type', args: { text, submit } });
    // A submit can unload the page before the reply arrives: that is success if the URL then changed.
    const lost = submit && !r?.ok && r?.error === 'unsupported' && !r.info;
    if (!lost) unwrap(ctx, r);
    const after = outcome(ctx, before, submit ? await settle(ctx) : await ctx.tabs.get(ctx.tabId));
    if (lost && !after.navigated) stop(CHANGED);
    return { typed_into: short(item), submitted: lost || !!r.info?.submitted, ...after };
  },
};

// Never throws. -> {ok:true, …} | {ok:false, error}
export async function runTool(name, args = {}, ctx) {
  const invalid = validateCall(name, args);
  if (invalid) return { ok: false, error: invalid };
  try {
    if (args.id !== undefined && ctx.moved) stop(CHANGED);
    return { ok: true, ...(await RUN[name](args, ctx)) };
  } catch (e) {
    return { ok: false, error: e instanceof ToolError ? e.message : CHANGED }; // e.g. the tab closed mid-call
  }
}
