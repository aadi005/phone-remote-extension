// The seven page tools of the Point agent (docs/AGENT.md §4). ctx = {route, tabs, tabId, request, confirm, settle?: {sleep, now}}; one ctx per run (the tools keep scan state on it).
// ctx.route must act on tab ctx.tabId. ctx.confirm({label, action}) resolves true only on a human yes (false on timeout).
// ctx.request must be the user's raw request text only, never the goal message with page text.
import { rankMatches, orderResults, isRisky, unsaidWord, normalize, pagePath } from './match.js';

const str = (maxLength, description) => ({ type: 'string', minLength: 1, maxLength, description });
const int = (maximum, description) => ({ type: 'integer', minimum: 1, maximum, description });
const oneOf = (description, ...values) => ({ type: 'string', enum: values, description });
const ID = { type: 'string', pattern: '^c[0-9]{1,5}$', description: 'Item id from a list or find result' };
const tool = (name, description, properties, required = []) => ({ name, description, parameters: { type: 'object', properties, required } });

export const TOOLS = [
  tool('list_clickables', 'List clickable items on the page (by default only those on screen).',
    { filter: { type: 'string', maxLength: 60, description: 'Keep labels containing this text' }, region: oneOf('Page area', 'main', 'nav', 'side', 'any'),
      in_view: { type: 'boolean', description: 'Only items on screen' }, limit: int(60, 'Most items to return') }),
  tool('find_clickable', 'Find up to 5 items whose label matches a query, best first. Use for "go to the search bar".', { query: str(80, 'Words from the label'),
      role: oneOf('Kind of item', 'link', 'button', 'textbox', 'tab', 'menuitem', 'checkbox', 'option', 'any') }, ['query']),
  tool('list_results', 'Numbered content results in reading order, without ads. Use for "the 3rd result".',
    { kind: oneOf('Result type', 'any', 'video'), limit: int(20, 'Most results to return') }),
  tool('move_selector', 'Highlight an item by id, or move the highlight one step. Give exactly one of id or direction. Does not click.',
    { id: ID, direction: oneOf('Way to step', 'up', 'down', 'left', 'right') }),
  tool('click_selected', 'Click the highlighted item, or the item with this id.', { id: ID }),
  tool('type_text', "Type the user's own words into a text field (highlighted, or by id). submit presses Enter.",
    { text: str(200, "The user's words to type"), submit: { type: 'boolean', description: 'Press Enter after typing' }, id: ID }, ['text']),
  tool('navigate', 'Browser back, forward or reload on this page. Ids from before are gone afterwards.',
    { to: oneOf('Where to go', 'back', 'forward', 'reload') }, ['to']),
];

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
  return /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value) ? 'has control characters' : null;
}

// -> null when the call is well formed, else the message for the model.
export function validateCall(name, args = {}) {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) return `Unknown tool "${cut(name, 40)}". Use one of: ${TOOLS.map((x) => x.name).join(', ')}.`;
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

const NO_MATCH = 'No visible match. It may be inside a closed menu: open a menu button and search again.';
const SNAPSHOT = 25;

class ToolError extends Error {}
const stop = (message) => { throw new ToolError(message); };

// Page text that may reach the model: URLs inside it lose their query and hash, then it is cut.
export const scrub = (s, n = 80) => cut(String(s ?? '').replace(/((?:https?:\/\/|www\.|[^\s?#/]*\/)[^\s?#]*)[?#]\S*/gi, '$1'), n);
const quoted = (s) => scrub(s).replaceAll('"', "'"); // a label must not close the quotes around it
const view = (it) => ({ id: it.id, role: it.role, label: scrub(it.label), region: it.region, in_view: !!it.inView });
const short = ({ id, label }) => ({ id, label: scrub(label) });
const pageOf = (tab) => ({ title: scrub(tab.title), path: pagePath(tab.url) });

// Content error -> the §4 string. -> the content script's info on success.
const send = async (ctx, action, args = {}) => unwrap(ctx, await ctx.route({ action, args }), args);
function unwrap(ctx, r, args = {}) {
  if (r?.ok) return r.info;
  if (r?.info === 'stale_id' || r?.info === 'bad_id') stop(`Id ${args.id ?? ctx.current} is not on the page any more or never existed (last scan had ${ctx.range ?? 'none'}). Call list_clickables or find_clickable again.`);
  if (r?.info === 'no_selection') stop(NO_SELECTION);
  if (r?.info === 'covered') {
    const id = args.id ?? ctx.current;
    const label = ctx.labels?.get(id) ?? (id === ctx.current ? ctx.label : undefined);
    stop(`${id}${label === undefined ? '' : ` ("${label}")`} is covered by a popup or drawer. Close it first or pick another item.`);
  }
  if (r?.info === 'password') stop(PASSWORD);
  if (r?.info === 'not_field' || r?.error === 'no_focused_field') stop(`${ctx.current} ("${ctx.label}") is not a text field. Call find_clickable with role "textbox" first.`);
  if (r?.info === 'no_items') stop('There are no clickable items on this page.');
  if (r?.error === 'needs_permission' || r?.error === 'no_receiver') stop('No access to this site. Tell the user: on the laptop, click the extension icon and choose "Enable on all sites".');
  if (r?.error === 'background_tab') stop('The tab is no longer in front; tell the user to switch back to it.');
  if (r?.error === 'restricted_page') stop('This page (browser or Web Store page) cannot be controlled.');
  if (r?.error === 'no_media') stop('There is no active tab to control. Tell the user to open a web page.');
  stop(CHANGED); // no reply: the page went away under the command
}

async function scan(ctx, fresh) {
  const { url, title } = await ctx.tabs.get(ctx.tabId);
  ctx.scanUrl = url; // ids belong to this page
  const info = await send(ctx, 'point.scan', fresh ? { settle: { url, title } } : {});
  for (const it of info.items) if (it.covered) it.inView = false; // behind a drawer, popup or bar: not on screen to the user
  const nums = info.items.map((it) => Number(it.id.slice(1)));
  ctx.labels = new Map(info.items.map((it) => [it.id, quoted(it.label)]));
  ctx.range = nums.length ? `c${Math.min(...nums)}–c${Math.max(...nums)}` : null;
  return info;
}

// After a page change the next targets come with the result, so the model need not list first.
async function snapshot(ctx) {
  ctx.changedTurn = ctx.turn; // calls still queued in this turn were planned on the old page
  try {
    const { items } = await scan(ctx, true); // covered items are no longer inView
    return { items: items.filter((it) => it.inView && it.label).slice(0, SNAPSHOT).map(({ id, role, label, region }) => ({ id, role, label: scrub(label), region })) };
  } catch {
    ctx.scanUrl = null;
    return {}; // the action itself happened: report it without items
  }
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
async function confirmed(ctx, item, action) {
  const url = (await ctx.tabs.get(ctx.tabId)).url;
  const yes = await Promise.resolve().then(() => ctx.confirm({ label: scrub(item.label), action })).catch(() => false); // no answer is a no
  if (yes !== true) stop(`The user declined ${action === 'submit' ? 'submitting' : 'clicking'} "${quoted(item.label)}". Do not retry; tell the user.`);
  const now = await current(ctx, item.id);
  if ((await ctx.tabs.get(ctx.tabId)).url !== url || !now || ['id', 'role', 'label', 'href'].some((k) => now[k] !== item[k])) stop(CHANGED);
}

// A link to another web page (not just another #part of this one).
const leads = (href, url) => /^https?:/.test(href ?? '') && href.split('#')[0] !== url.split('#')[0];

// The URL to open ourselves if a pressed link is ignored: a plain same-origin http(s) link, not cut off by the scan.
function directUrl({ plain, href }, url) {
  if (!plain || !(href?.length < 300) || !leads(href, url)) return null;
  try { return new URL(href).origin === new URL(url).origin ? href : null; } catch { return null; }
}

// Wait for a click or submit to land: 400 ms, then until the tab is complete and its URL has held for 500 ms (4 s cap).
// `from`: a link was pressed on this URL, so it must change first (in-page routers change it late).
// `patience`: stop waiting this early when nothing at all has started to load.
async function settle(ctx, get = () => ctx.tabs.get(ctx.tabId), from, patience = 4000) {
  const { sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now } = ctx.settle ?? {};
  const start = now(); await sleep(400);
  let url, since;
  for (;;) {
    const tab = await get();
    if (!tab) return null; // closed
    if (tab.url !== url) { url = tab.url; since = now(); }
    if ((tab.status === 'complete' && tab.url !== from && now() - since >= 500) || now() - start >= 4000) return tab;
    if (tab.url === from && tab.status === 'complete' && !tab.pendingUrl && now() - start >= patience) return tab;
    await sleep(250);
  }
}

function outcome(ctx, before, tab) {
  const navigated = tab.url !== before.url;
  if (navigated) ctx.scanUrl = null; // a new document restarts at c1: no id is good until the next scan
  return { navigated, page: pageOf(tab) };
}

// Id of the modal that is up (null when none), undefined when the page cannot say.
async function modalNow(ctx) {
  const r = await ctx.route({ action: 'point.state', args: { modal: true } });
  return r?.ok ? r.info.modal ?? null : undefined;
}

// Click or type. It can unload the page before the reply arrives (`lost`): success only if the URL then changed.
async function press(ctx, action, args, unloads, href, direct) {
  const before = await ctx.tabs.get(ctx.tabId);
  const follow = unloads ? ctx.watchNewTab?.() : undefined;
  let r, lost, tab, moved;
  const modal = direct ? await modalNow(ctx) : undefined;
  try {
    r = await ctx.route({ action, args });
    lost = unloads && !r?.ok && r?.error === 'unsupported' && !r.info;
    if (!lost) unwrap(ctx, r, args);
    tab = unloads ? await settle(ctx, undefined, direct ? before.url : undefined, direct ? 1500 : undefined) : await ctx.tabs.get(ctx.tabId);
  } finally { moved = await follow?.(tab ? before : null, href, (get) => settle(ctx, get)); } // only a press that went through may move the run
  // The page ignored the click (seen after in-app navigation): open the link for real, which also makes a history entry.
  // Not when the click opened a modal: then the page chose to answer in place.
  if (direct && !moved && tab?.url === before.url && tab.status === 'complete' && !tab.pendingUrl) {
    const now = await modalNow(ctx);
    if ((now === null || (now && now === modal)) && await ctx.go?.(direct, before.url)) tab = await settle(ctx, undefined, before.url);
  }
  if (moved?.tab) { // ids from the old tab are no good here
    ctx.scanUrl = null;
    return { r, lost, after: { navigated: true, new_tab: true, page: pageOf(moved.tab), ...(await snapshot(ctx)) } };
  }
  const after = { ...outcome(ctx, before, tab), ...(moved?.closed && { new_tab: false }) };
  if (lost && !after.navigated) stop(CHANGED);
  if (after.navigated) Object.assign(after, await snapshot(ctx));
  return { r, lost, after };
}

const RUN = {
  async list_clickables({ filter, region = 'any', in_view = true, limit = 30 }, ctx) {
    const tab = await ctx.tabs.get(ctx.tabId);
    const { items, frames_skipped } = await scan(ctx);
    const want = normalize(filter);
    const all = items.filter((it) => (!in_view || it.inView) && (region === 'any' || it.region === region) && normalize(it.label).includes(want));
    const shown = all.slice(0, limit).map(view);
    return { page: pageOf(tab), total: all.length, shown: shown.length, items: shown, truncated: all.length > shown.length, frames_skipped };
  },
  async find_clickable({ query, role }, ctx) {
    const { items } = await scan(ctx);
    const matches = rankMatches(items, query, role).map((m) => ({ ...view(m.item), score: m.score }));
    return { matches, ...(!matches.length && { hint: NO_MATCH }) };
  },
  async list_results({ kind, limit = 10 }, ctx) {
    const { items } = await scan(ctx);
    return { results: orderResults(items.filter((it) => !it.covered), kind).slice(0, limit).map((it, i) => ({ n: i + 1, ...short(it) })) };
  },
  async move_selector({ id, direction }, ctx) {
    let info = id === undefined ? null : await send(ctx, 'point.select', { id });
    if (!info) {
      const from = await current(ctx);
      if (!from) stop(NO_SELECTION);
      info = await send(ctx, 'point.move', { dir: direction });
      if (info.edge) stop(`No clickable item to the ${direction} of ${from.id} within one screen. Try another direction or find_clickable.`);
    }
    return { selected: { ...short(info), role: info.role }, scrolled: !!info.scrolled };
  },
  async click_selected({ id }, ctx) {
    const item = await target(ctx, id);
    if (isRisky(item)) await confirmed(ctx, item, 'click');
    const direct = isRisky(item) ? null : directUrl(item, (await ctx.tabs.get(ctx.tabId)).url); // never repeat a risky press
    return { clicked: short(item), ...(await press(ctx, 'point.click', { id: item.id }, true, item.href, direct)).after };
  },
  async type_text({ text, submit = false, id }, ctx) {
    const word = unsaidWord(text, ctx.request);
    if (word !== null) stop(`type_text may only type words the user said; "${cut(word || text, 40)}" is not in the request.`);
    const item = await target(ctx, id);
    if (submit && (!item.search || isRisky(item) || item.form_risky)) await confirmed(ctx, item, 'submit'); // Enter can post
    const { r, lost, after } = await press(ctx, 'point.type', { text, submit, id: item.id }, submit);
    return { typed_into: short(item), submitted: lost || !!r.info?.submitted, ...after };
  },
  async navigate({ to }, ctx) {
    const r = await ctx.route({ action: `nav.${to}`, args: {} });
    if (r?.info === 'no_history') stop(`There is no page to go ${to} to.`);
    unwrap(ctx, r);
    ctx.scanUrl = null; // a new document, even when the URL is the same (reload)
    const page = pageOf(await settle(ctx));
    return { page, ...(await snapshot(ctx)) };
  },
};

// Never throws. -> {ok:true, …} | {ok:false, error}
export async function runTool(name, args = {}, ctx) {
  const invalid = validateCall(name, args);
  if (invalid) return { ok: false, error: invalid };
  try {
    if (args.id !== undefined && ctx.turn !== undefined && ctx.changedTurn === ctx.turn) stop(CHANGED);
    if (args.id !== undefined && ctx.scanUrl !== undefined && (await ctx.tabs.get(ctx.tabId)).url !== ctx.scanUrl) stop(CHANGED); // unseen navigation
    return { ok: true, ...(await RUN[name](args, ctx)) };
  } catch (e) {
    return { ok: false, error: e instanceof ToolError ? e.message : CHANGED }; // e.g. the tab closed mid-call
  }
}
