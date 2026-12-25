import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { TOOLS, validateCall, runTool } from '../../extension/agent/tools.js';

const item = (id, label, o = {}) => ({ id, role: 'link', label, region: 'main', inView: true, ad: false, rect: { x: 0, y: 0 }, href: 'https://shop.test/p?token=secret', ...o });

// A fake page behind route() + tabs.get() with a fake clock. o.on[action] overrides the content script's answer.
function page(items, o = {}) {
  const p = { sent: [], asked: [], selected: null, url: 'https://shop.test/s?k=secretquery#h', t: 0 };
  const byId = (id) => items.find((i) => i.id === id);
  const content = {
    'point.scan': () => ({ ok: true, info: { items, frames_skipped: 1 } }), 'point.state': () => ({ ok: true, info: { selected: p.selected?.password ? null : p.selected } }),
    'point.select': ({ id }) => (byId(id) ? { ok: true, info: { ...(p.selected = byId(id)), scrolled: !byId(id).inView } } : { ok: false, error: 'unsupported', info: 'stale_id' }),
    'point.move': () => ({ ok: true, info: { edge: true } }), 'point.click': () => ({ ok: true, info: {} }),
    'point.type': ({ submit }) => ({ ok: true, info: { submitted: submit } }),
  };
  p.ctx = {
    tabId: 1, request: 'search for red kettle', ...o.ctx, route: async ({ action, args }) => { p.sent.push(action); return (o.on?.[action] ?? content[action])(args, p); },
    tabs: { get: async () => ({ url: p.url, status: 'complete', title: 'shop.test/s?k=secretquery' }) },
    confirm: async (q) => { p.asked.push(`${q.action} ${q.label}`); return o.yes?.(p) ?? false; }, settle: { sleep: async (ms) => { p.t += ms; }, now: () => p.t },
  };
  return Object.assign(p, { run: (name, args) => runTool(name, args, p.ctx) });
}
const items = [item('c1', 'Home', { region: 'nav' }), item('c2', 'Red kettle https://shop.test/p?sid=secret', { inView: false }),
  item('c3', 'Buy now', { role: 'button' }), item('c4', 'Search', { role: 'searchbox', search: true })];
const error = async (p, name, args) => (await p.run(name, args)).error;

test('seven provider-safe tools; validation error strings', () => {
  assert.equal(TOOLS.length, 7);
  assert.ok(!JSON.stringify(TOOLS).includes('additionalProperties'));
  for (const t of TOOLS) for (const [k, s] of Object.entries(t.parameters.properties)) assert.ok(s.description, `${t.name}.${k}`);
  assert.equal(validateCall('nope', {}), 'Unknown tool "nope". Use one of: list_clickables, find_clickable, list_results, move_selector, click_selected, type_text, navigate.');
  assert.equal(validateCall('click_selected', { id: 'x'.repeat(60) }),
    `Invalid arguments for click_selected: id is not an item id like c12 (got "${'x'.repeat(39)}). Schema: {id?: ^c[0-9]{1,5}$}.`);
  for (const [name, args] of [['list_clickables', { limit: 61 }], ['list_clickables', { in_view: 'yes' }], ['find_clickable', {}],
    ['find_clickable', { query: '' }], ['list_results', { kind: 'audio' }], ['type_text', { text: 'a\nb' }], ['type_text', { text: 'a'.repeat(201) }],
    ['click_selected', { confirm: true }], ['click_selected', null]]) {
    assert.match(validateCall(name, args), new RegExp(`^Invalid arguments for ${name}: .+ \\(got .+\\)\\. Schema: \\{.*\\}\\.$`), name);
  }
  for (const args of [{}, { id: 'c1', direction: 'up' }]) assert.equal(validateCall('move_selector', args), 'move_selector needs exactly one of "id" or "direction".');
  for (const c of '\u0085\u2028\u2029') assert.match(validateCall('type_text', { text: `a${c}b` }), /has control characters/);
  assert.equal(validateCall('list_clickables'), null);
});

test('list, find, results and move: model sees no href or query string', async () => {
  const p = page(items);
  const out = [await p.run('list_clickables', {}), await p.run('find_clickable', { query: 'kettle' }), await p.run('list_results', {}),
    await p.run('move_selector', { id: 'c2' })];
  assert.ok(out.every((r) => r.ok));
  assert.doesNotMatch(JSON.stringify(out), /secret|token|href|\?/);
  assert.deepEqual([out[0].total, out[0].shown, out[0].truncated, out[0].frames_skipped, out[0].page.path], [3, 3, false, 1, 'shop.test/s']);
  assert.equal(out[1].matches[0].id, 'c2');
  assert.deepEqual(out[2].results, [{ n: 1, id: 'c2', label: 'Red kettle https://shop.test/p' }]);
  assert.equal(out[3].scrolled, true);
});

test('a covered item is not in view: left out of the list, ranked after an equal uncovered one', async () => {
  const p = page([item('c1', 'Sort', { covered: true }), item('c2', 'Sort')]);
  assert.deepEqual((await p.run('list_clickables', {})).items.map((i) => i.id), ['c2']);
  assert.deepEqual((await p.run('find_clickable', { query: 'sort' })).matches.map((m) => [m.id, m.in_view]), [['c2', true], ['c1', false]]);
});

test('a covered item: the model is told, and it is left out of results', async () => {
  const no = () => ({ ok: false, error: 'unsupported', info: 'covered' });
  const p = page([item('c1', 'Sort', { covered: true }), item('c2', 'Kettle', { href: 'https://shop.test/k' })], { on: { 'point.select': no } });
  assert.deepEqual((await p.run('list_results', {})).results.map((r) => r.id), ['c2']);
  const told = 'c1 ("Sort") is covered by a popup or drawer. Close it first or pick another item.';
  assert.equal(await error(p, 'move_selector', { id: 'c1' }), told);
  assert.equal(await error(p, 'click_selected', { id: 'c1' }), told);
  const q = page(items, { on: { 'point.click': no } });
  q.selected = items[0];
  assert.equal(await error(q, 'click_selected', {}), 'c1 ("Home") is covered by a popup or drawer. Close it first or pick another item.');
});

test('page error strings', async () => {
  const p = page(items);
  assert.equal(await error(p, 'click_selected', {}), 'Nothing is selected. Call move_selector with an id first, or pass "id".');
  assert.equal(await error(p, 'move_selector', { direction: 'up' }), 'Nothing is selected. Call move_selector with an id first, or pass "id".');
  await p.run('list_clickables', {});
  assert.equal(await error(p, 'click_selected', { id: 'c99' }),
    'Id c99 is not on the page any more or never existed (last scan had c1–c4). Call list_clickables or find_clickable again.');
  await p.run('move_selector', { id: 'c1' });
  assert.equal(await error(p, 'move_selector', { direction: 'left' }), 'No clickable item to the left of c1 within one screen. Try another direction or find_clickable.');
  const answer = (r) => page(items, { on: { 'point.type': () => ({ ok: false, ...r }), 'point.scan': () => ({ ok: false, ...r }) } });
  const type = { text: 'kettle', id: 'c1' };
  assert.equal(await error(answer({ error: 'unsupported', info: 'not_field' }), 'type_text', type), 'c1 ("Home") is not a text field. Call find_clickable with role "textbox" first.');
  assert.equal(await error(answer({ error: 'unsupported', info: 'password' }), 'type_text', type), 'Refusing to type into a password field.');
  assert.equal(await error(page([item('c1', '', { password: true })]), 'type_text', type), 'Refusing to type into a password field.');
  assert.equal(await error(answer({ error: 'needs_permission' }), 'list_results', {}),
    'No access to this site. Tell the user: on the laptop, click the extension icon and choose "Enable on all sites".');
  assert.equal(await error(answer({ error: 'restricted_page' }), 'list_results', {}), 'This page (browser or Web Store page) cannot be controlled.');
  assert.equal(await error(page(items), 'type_text', { text: 'kettle foo', id: 'c4' }), 'type_text may only type words the user said; "foo" is not in the request.');
});

test('risky click and submit need a human yes, on the same element', async () => {
  const no = page(items);
  assert.equal(await error(no, 'click_selected', { id: 'c3' }), 'The user declined clicking "Buy now". Do not retry; tell the user.');
  assert.ok(!no.sent.includes('point.click'));
  const yes = page(items, { yes: () => true });
  assert.equal((await yes.run('click_selected', { id: 'c3' })).ok, true);
  assert.deepEqual(yes.asked, ['click Buy now']);
  const swapped = page(items, { yes: (p) => { p.url = 'https://shop.test/other'; return true; } });
  assert.equal(await error(swapped, 'click_selected', { id: 'c3' }), 'The page changed (navigation). Ids from before are gone; call list_clickables again.');
  assert.ok(!swapped.sent.includes('point.click'));
  for (const flag of ['secret_submit', 'form_risky']) {
    const p = page([item('c1', 'Note', { role: 'textbox', [flag]: true })]);
    assert.equal((await p.run('type_text', { text: 'kettle', id: 'c1' })).ok, true); // no submit, no question
    assert.match(await error(p, 'type_text', { text: 'kettle', id: 'c1', submit: true }), /declined submitting "Note"/);
    assert.deepEqual(p.asked, ['submit Note']);
  }
});

test('navigation: settles, survives a lost reply on submit, and retires old ids', async () => {
  const go = (reply) => (_, p) => { p.url = 'https://shop.test/r?k=secretquery'; return reply; };
  const clicked = page(items, { on: { 'point.click': go({ ok: true }) } });
  const r = await clicked.run('click_selected', { id: 'c1' });
  assert.deepEqual([r.navigated, r.page.path], [true, 'shop.test/r']);
  assert.ok(clicked.t >= 900 && clicked.t < 4000);
  const lost = { ok: false, error: 'unsupported' };
  const sent = await page(items, { on: { 'point.type': go(lost) } }).run('type_text', { text: 'red kettle', id: 'c4', submit: true });
  assert.deepEqual([sent.ok, sent.submitted, sent.navigated], [true, true, true]);
  assert.match(await error(page(items, { on: { 'point.type': () => lost } }), 'type_text', { text: 'kettle', id: 'c4', submit: true }), /^The page changed/);
});

test('unseen navigation retires ids; content errors map; a lost click reply counts only if the URL changed', async () => {
  const p = page(items);
  await p.run('list_clickables', {}); p.url = 'https://shop.test/elsewhere';
  assert.match(await error(p, 'click_selected', { id: 'c1' }), /^The page changed/); // unseen by any tool
  assert.ok(!p.sent.includes('point.click'));
  const click = (reply, url) => page(items, { on: { 'point.click': (_, q) => { q.url = url ?? q.url; return { ok: false, ...reply }; } } });
  for (const [reply, want] of [[{ error: 'no_focused_field' }, /is not a text field/], [{ error: 'unsupported', info: 'bad_id' }, /^Id c1 is not on/],
    [{ error: 'unsupported', info: 'no_items' }, /^There are no clickable items/], [{ error: 'no_media' }, /^There is no active tab/],
    [{ error: 'unsupported' }, /^The page changed/]]) assert.match(await error(click(reply), 'click_selected', { id: 'c1' }), want);
  const r = await click({ error: 'unsupported' }, 'https://shop.test/next').run('click_selected', { id: 'c1' });
  assert.deepEqual([r.ok, r.navigated], [true, true]);
});

test('Enter needs a yes outside search boxes only; click and type name the checked item', async () => {
  const args = [], take = (a) => { args.push(a.id); return { ok: true, info: {} }; };
  const p = page([item('c1', 'Message', { role: 'textbox' }), item('c2', 'Search', { role: 'searchbox', search: true })], { on: { 'point.type': take, 'point.click': take } });
  assert.match(await error(p, 'type_text', { text: 'kettle', id: 'c1', submit: true }), /declined submitting "Message"/);
  assert.equal((await p.run('type_text', { text: 'kettle', id: 'c2', submit: true })).ok, true);
  await p.run('click_selected', { id: 'c1' });
  assert.deepEqual([p.asked, args], [['submit Message'], ['c2', 'c1']]);
});

test('navigate: validated, settles, old ids are refused even on the same URL', async () => {
  assert.match(validateCall('navigate', { to: 'home' }), /to must be one of back\|forward\|reload/);
  assert.match(validateCall('navigate', {}), /to is required/);
  const p = page(items, { on: { 'nav.reload': () => ({ ok: true }), 'nav.back': () => ({ ok: false, error: 'unsupported', info: 'no_history' }) } });
  await p.run('list_clickables', {});
  assert.equal(await error(p, 'navigate', { to: 'back' }), 'There is no page to go back to.');
  p.ctx.turn = 1;
  const reloaded = await p.run('navigate', { to: 'reload' });
  assert.deepEqual(reloaded.page, { title: 'shop.test/s', path: 'shop.test/s' });
  assert.ok(p.t >= 500, 'settled');
  assert.match(await error(p, 'click_selected', { id: 'c1' }), /^The page changed/);
  const doc = readFileSync(new URL('../../docs/AGENT.md', import.meta.url), 'utf8');
  for (const s of ['## 4. Tools (7)', '`navigate`', 'There is no page to go back to.', `${TOOLS.map((t) => t.name).join(', ')}.`]) assert.ok(doc.includes(s), s);
});

test('a page change returns the new items (no href, none covered or off screen, 25 at most); ids work from the next turn', async () => {
  const many = [item('c1', 'Hidden', { covered: true }), item('c2', 'Below', { inView: false }), item('c3', ''),
    ...Array.from({ length: 30 }, (_, i) => item(`c${i + 4}`, `Row ${i}`))];
  const p = page(many, { on: { 'point.click': (_, q) => { q.url = 'https://shop.test/next'; return { ok: true, info: {} }; },
    'point.scan': (a, q) => { q.settled = a.settle; return { ok: true, info: { items: many } }; } } });
  p.ctx.turn = 1;
  const r = await p.run('click_selected', { id: 'c4' });
  assert.equal(r.items.length, 25);
  assert.deepEqual(p.settled, { url: 'https://shop.test/next', title: 'shop.test/s?k=secretquery' });
  assert.deepEqual(r.items[0], { id: 'c4', role: 'link', label: 'Row 0', region: 'main' });
  assert.doesNotMatch(JSON.stringify(r), /secret|href|Hidden|Below/);
  assert.match(await error(p, 'click_selected', { id: 'c5' }), /^The page changed/); // planned on the old page
  p.ctx.turn = 2;
  assert.equal((await p.run('move_selector', { id: 'c5' })).ok, true);
});

test('a failed snapshot keeps the navigation result and leaves ids retired', async () => {
  const p = page(items, { on: { 'point.scan': () => ({ ok: false, error: 'needs_permission' }), 'nav.back': () => ({ ok: true }) } });
  assert.deepEqual(await p.run('navigate', { to: 'back' }), { ok: true, page: { title: 'shop.test/s', path: 'shop.test/s' } });
  assert.match(await error(p, 'click_selected', { id: 'c1' }), /^The page changed/);
});

test('find_clickable with no match hints at closed menus', async () => {
  const r = await page(items).run('find_clickable', { query: 'profile' });
  assert.deepEqual(r.matches, []);
  assert.equal(r.hint, 'No visible match. It may be inside a closed menu: open a menu button and search again.');
  assert.equal((await page(items).run('find_clickable', { query: 'home' })).hint, undefined);
});

test('only a link we may open ourselves waits for a late URL change', async () => {
  const late = (o) => {
    const p = page([item('c1', 'Pulls', { href: 'https://shop.test/pulls', plain: true, ...o })]);
    p.ctx.tabs.get = async () => ({ url: p.t >= 1200 ? 'https://shop.test/pulls' : 'https://shop.test/s', status: 'complete', title: 't' });
    return p;
  };
  assert.equal((await late().run('click_selected', { id: 'c1' })).navigated, true);
  for (const o of [{ plain: false }, { href: '' }, { href: 'https://shop.test/s#top' }]) {
    const p = late(o);
    assert.equal((await p.run('click_selected', { id: 'c1' })).navigated, false, JSON.stringify(o));
    assert.ok(p.t < 1200, JSON.stringify(o));
  }
});

test('a link the page ignores is opened by its own URL: only a plain, same-origin, not risky one, and no new modal', async () => {
  const dead = (o, yes) => {
    const p = page([item('c1', 'Pulls', { href: 'https://shop.test/pulls', plain: true, ...o })], { yes: () => yes });
    p.went = [];
    p.ctx.go = async (url) => { p.went.push(url); p.url = url; return true; };
    return p;
  };
  const p = dead();
  const r = await p.run('click_selected', { id: 'c1' });
  assert.deepEqual([p.went, r.navigated, r.page.path], [['https://shop.test/pulls'], true, 'shop.test/pulls']);
  assert.ok(p.t < 4000);
  for (const o of [{ href: 'javascript:void(0)' }, { href: 'https://other.test/x' }, { href: 'http://shop.test/pulls' }, { href: 'https://shop.test/s?k=secretquery#top' },
    { plain: false }, { href: `https://shop.test/${'a'.repeat(300)}`.slice(0, 300) }]) {
    const q = dead(o);
    assert.equal((await q.run('click_selected', { id: 'c1' })).navigated, false, o.href);
    assert.deepEqual(q.went, [], o.href);
  }
  const no = dead({ label: 'Delete' }, false);
  assert.equal((await no.run('click_selected', { id: 'c1' })).ok, false);
  assert.deepEqual([no.went, no.sent.includes('point.click')], [[], false]);
  const yes = dead({ label: 'Delete' }, true);
  await yes.run('click_selected', { id: 'c1' });
  assert.deepEqual([yes.asked.length, yes.sent.includes('point.click'), yes.went], [1, true, []]); // pressed once, never repeated
  // A modal the click opened keeps the page; one that was already up does not.
  for (const [before, after, want] of [[undefined, 'c9', 0], ['c9', 'c9', 1], ['c8', 'c9', 0]]) {
    const q = dead(), route = q.ctx.route;
    q.ctx.route = async (c) => {
      const r = await route(c);
      return c.args?.modal ? { ok: true, info: { ...r.info, modal: q.sent.includes('point.click') ? after : before } } : r;
    };
    await q.run('click_selected', { id: 'c1' });
    assert.equal(q.went.length, want, `${before} -> ${after}`);
  }
  const clicked = dead();
  clicked.ctx.route = async ({ action, args }) => { if (action === 'point.click') clicked.url = 'https://shop.test/elsewhere'; return action === 'point.scan' ? { ok: true, info: { items: [] } } : { ok: true, info: action === 'point.state' || action === 'point.select' ? { selected: { id: 'c1', role: 'link', label: 'Pulls', href: 'https://shop.test/pulls', plain: true } } : {} }; };
  await clicked.run('click_selected', { id: 'c1' });
  assert.deepEqual(clicked.went, []);
});
