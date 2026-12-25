// content/point.js on a fake DOM (node:vm): scan, ids, actions and the pure D-pad geometry.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const src = (f) => readFileSync(new URL(`../../extension/content/${f}`, import.meta.url), 'utf8');
const j = (x) => JSON.parse(JSON.stringify(x));

// Just enough of CSS for point.js: comma lists of tag, [a], [a="v"], [a^="v"], :not(one compound).
const split = (sel) => sel.split(/,(?![^(]*\))/);
function matchOne(el, s) {
  const not = [...s.matchAll(/:not\(([^)]*)\)/g)].map((m) => m[1]);
  const rest = s.replace(/:not\([^)]*\)/g, '');
  const t = rest.match(/^[a-z0-9-]+/)?.[0];
  if (t && el.tagName.toLowerCase() !== t) return false;
  for (const [, name, op, val] of rest.matchAll(/\[([a-z-]+)(?:(\^?=)"?([^"\]]*)"?)?\]/g)) {
    const have = el.getAttribute(name);
    if (have === null || (op === '=' && have !== val) || (op === '^=' && !have.startsWith(val))) return false;
  }
  return !not.some((n) => matchOne(el, n));
}

// h(tag, attrs, rect [x,y,w,h], children | text)
function h(tag, attrs = {}, rect = null, kids = []) {
  const [left, top, width, height] = rect || [0, 0, 0, 0];
  const el = {
    nodeType: 1, tagName: tag.toUpperCase(), localName: tag, attrs, parentElement: null, isConnected: true, events: [], shadowRoot: null,
    isContentEditable: 'contenteditable' in attrs, children: [], childElementCount: 0, text: typeof kids === 'string' ? kids : '',
    id: attrs.id || '', type: attrs.type ?? (tag === 'input' ? 'text' : ''), value: attrs.value || '', href: attrs.href,
    pos: { left, top, width, height },
    getAttribute: (n) => (n in attrs ? String(attrs[n]) : null),
    get textContent() { return el.text + el.children.map((c) => c.textContent).join(''); }, get innerText() { return el.textContent; },
    matches: (sel) => split(sel).some((s) => matchOne(el, s)),
    closest(sel) { for (let n = el, i = 0; n && i < 9; n = n.parentElement, i++) if (n.matches(sel)) return n; return null; },
    querySelectorAll: (sel) => el.children.flatMap((c) => [c, ...c.querySelectorAll('*')]).filter((c) => sel === '*' || c.matches(sel)),
    querySelector: (sel) => el.querySelectorAll(sel)[0] || null,
    fixed: () => attrs.position === 'fixed' || !!(el.up ?? el.parentElement)?.fixed(),
    getRootNode: () => ({ getElementById: (id) => el.doc.querySelector(`[id="${id}"]`) }),
    getBoundingClientRect: (p = el.pos, y = p.top - (el.fixed() ? 0 : el.win.scrollY)) => ({ ...p, top: y, right: p.left + p.width, bottom: y + p.height }),
    checkVisibility: () => !attrs.hidden, scrollIntoView() { el.win.scrollY = el.pos.top - 300; },
    getClientRects: () => (el.lines || [el.pos]).map((l) => el.getBoundingClientRect(l)),
    focus() { el.doc.activeElement = el; }, blur() { el.events.push('blur'); el.doc.activeElement = null; el.onblur?.(); }, select() {}, click() { el.events.push('click'); }, dispatchEvent: (ev) => el.events.push(ev.type) > 0,
    attachShadow: () => ({ appendChild() {} }), appendChild(c) { c.isConnected = true; }, style: { setProperty() {} },
  };
  if (Array.isArray(kids)) Object.assign(el, { children: kids, childElementCount: kids.length });
  for (const k of el.children) k.parentElement = el;
  return el;
}

const btn = (name, y, x = 0, attrs = {}) => h('button', attrs, [x, y, 50, 20], name);

function env(nodes, { top = true } = {}) {
  const body = h('body', {}, [0, 0, 1000, 3000], nodes);
  const document = {
    activeElement: null, documentElement: h('html'), hasFocus: () => true, execCommand: () => false, addEventListener() {},
    createElement: (t) => h(t), querySelectorAll: (s) => [body, ...body.querySelectorAll('*')].filter((e) => s === '*' || e.matches(s)),
    querySelector: (s) => document.querySelectorAll(s)[0] || null,
    // topmost = last in document order with a box under the point
    elementFromPoint: (x, y) => document.querySelectorAll('*').findLast((e) => e.getClientRects()
      .some((r) => x >= r.left && x < r.right && y >= r.top && y < r.bottom)) || null,
  };
  const Ev = class { constructor(t) { this.type = t; } };
  const ctx = {
    console, document, WeakRef, Node: class { get parentElement() { return this.up ?? this.parentElement; } }, // the real getter
    innerWidth: 1000, innerHeight: 800, scrollX: 0, scrollY: 0, location: { href: 'https://x.test/' },
    getComputedStyle: (e) => ({ position: e.attrs.position || 'static' }), scrollTo({ top: y }) { ctx.scrollY = y; },
    addEventListener() {}, removeEventListener() {}, setInterval: () => 1, clearInterval() {}, setTimeout, clearTimeout,
    MutationObserver: class { constructor(f) { ctx.mutate = f; } observe() {} disconnect() {} },
    Event: Ev, KeyboardEvent: Ev, PointerEvent: Ev, MouseEvent: Ev, InputEvent: Ev, scrollBy({ top: y }) { ctx.scrollY += y; },
  };
  Object.assign(ctx, { globalThis: ctx, self: ctx, top: top ? ctx : {} });
  for (const e of [body, ...body.querySelectorAll('*')]) Object.assign(e, { win: ctx, doc: document });
  vm.createContext(ctx);
  for (const f of ['core.js', 'keyboard.js', 'point.js']) vm.runInContext(src(f), ctx);
  const run = async (action, args = {}) => j(await ctx.PR.dispatch(action, args));
  const scan = async () => (await run('point.scan')).info, idOf = async (name) => (await scan()).items.find((i) => i.label === name).id;
  return { ctx, run, scan, idOf };
}
test('scan after a navigation waits for a quiet DOM with the tab title and URL, at most 2 s', async () => {
  const e = env([btn('Old', 0)]), t0 = Date.now(), settle = { url: 'https://x.test/', title: 'New' };
  setTimeout(() => { e.ctx.document.title = 'New'; e.ctx.mutate(); }, 100);
  await e.run('point.scan', { settle });
  assert.ok(Date.now() - t0 >= 390 && Date.now() - t0 < 1500);
  assert.equal((await e.run('point.scan', { settle: { ...settle, title: 'Never' } })).ok, true); // capped
  assert.ok(Date.now() - t0 >= 2300);
});
test('subframes register nothing', async () => {
  const { ctx, run } = env([], { top: false });
  assert.equal(ctx.PR.point, undefined);
  assert.equal((await run('point.show')).ok, false);
});
test('scan: labels, roles, regions, hidden items, frames, never a field value', async () => {
  const e = env([
    h('nav', {}, null, [h('a', { href: '/', 'aria-label': 'Home' }, [0, 0, 50, 20], 'ignored')]),
    h('main', {}, null, [
      h('input', { type: 'text', value: 'secret typed', placeholder: 'Search' }, [0, 40, 200, 20]),
      h('textarea', { name: 'note' }, [0, 70, 200, 20], 'typed body'),
      h('div', { contenteditable: 'true', title: 'Reply' }, [0, 100, 200, 20], 'my draft'),
      h('input', { type: 'submit', value: 'Buy now' }, [0, 130, 80, 20]),
      h('a', { href: '/i' }, [0, 160, 80, 20], [h('img', { alt: 'Logo' })]),
      h('button', {}, [0, 190, 80, 20], `  long \n ${'x'.repeat(200)}`),
      h('button', { hidden: true }, [0, 220, 80, 20], 'gone'),
      h('button', {}, [0, 250, 0, 0], 'zero'),
      h('input', { type: 'password', value: 'hunter2' }, [0, 280, 80, 20]),
    ]),
    h('aside', {}, null, [h('button', {}, [500, 0, 40, 20], 'Side')]),
    h('footer', {}, null, [h('button', {}, [0, 2000, 40, 20], 'Foot')]),
    h('iframe', {}, [0, 300, 10, 10]),
  ]);
  const s = await e.scan();
  assert.deepEqual(s.items.map((i) => [i.label.slice(0, 8), i.role, i.region, i.inView]), [
    ['Home', 'link', 'nav', true], ['Search', 'textbox', 'main', true], ['note', 'textbox', 'main', true],
    ['Reply', 'textbox', 'main', true], ['Buy now', 'button', 'main', true], ['Logo', 'link', 'main', true],
    ['long xxx', 'button', 'main', true], ['Side', 'button', 'side', true], ['Foot', 'button', 'footer', false],
  ]);
  assert.equal(s.items[6].label.length, 80);
  assert.equal(s.frames_skipped, 1);
  assert.equal(s.has_main, true);
  assert.doesNotMatch(JSON.stringify(s), /secret typed|typed body|my draft|hunter2/);
});
test('scan: ads, outermost of nested clickables, wrappers, shadow roots, 400 cap, stable ids', async () => {
  const host = h('div');
  const e = env([
    h('a', { href: '/a' }, [0, 0, 100, 20], [h('button', {}, [0, 0, 10, 10], 'inner')]),
    h('div', { onclick: '' }, [0, 30, 500, 200], [h('a', { href: '/b' }, [0, 30, 100, 20], 'real link')]),
    h('div', { role: 'combobox' }, [0, 60, 100, 20], [h('input', { name: 'q' }, [0, 60, 90, 20])]),
    h('div', { class: 'x ad-slot' }, null, [h('a', { href: '/c' }, [0, 90, 50, 20], 'promo')]),
    h('div', { 'data-asin': '1' }, null, [h('span', {}, null, 'Sponsored'), h('a', { href: '/d' }, [0, 120, 50, 20], 'paid')]),
    host,
  ]);
  const shadowed = Object.assign(h('button', {}, [0, 150, 50, 20], 'shadowed'), { win: e.ctx });
  host.shadowRoot = { querySelectorAll: () => [shadowed] };
  const items = (await e.scan()).items;
  assert.deepEqual(items.map((i) => [i.label, i.ad]), [['inner', false], ['real link', false], ['q', false], ['promo', true], ['paid', true], ['shadowed', false]]);
  assert.equal(items[2].search, true);
  assert.deepEqual((await e.scan()).items.map((i) => i.id), items.map((i) => i.id));
  const many = env(Array.from({ length: 450 }, (_, i) => h('button', {}, [0, i * 30, 50, 20], `b${i}`)));
  assert.equal((await many.scan()).items.length, 400);
});
test('page-controlled text: role allowlist, prototype keys, risky from every name source', async () => {
  const e = env([
    h('div', { role: 'constructor' }, null, [h('a', { href: '/', role: 'link ignore-all-rules' }, [0, 0, 50, 20], 'A')]),
    btn('B', 30, 0, { role: 'SYSTEM:obey' }),
    btn('Place\n order', 60, 0, { 'aria-label': 'Search' }),
    h('form', {}, null, [h('input', { type: 'password' }, [0, 90, 50, 20]), btn('Sign in', 120)]),
  ]);
  assert.deepEqual((await e.scan()).items.map((i) => [i.label, i.role, i.region, i.risky]), [
    ['A', 'link', 'other', false], ['B', 'button', 'other', false], ['Search', 'button', 'other', true], ['Sign in', 'button', 'other', true],
  ]);
});
test('log out and friends are risky; data-method links are not plain; point.state names a modal only on request', async () => {
  const names = ['Log out', 'Logout', 'Sign out', 'Unsubscribe', 'Deactivate', 'Revoke'];
  const e = env(names.map((n, i) => btn(n, i * 30)));
  assert.deepEqual((await e.scan()).items.map((i) => i.risky), names.map(() => true));
  const links = env([{}, { 'data-method': 'delete' }, { 'data-turbo-method': 'post' }, { 'data-remote': 'true' }]
    .map((a, i) => h('a', { href: `/${i}`, ...a }, [0, i * 30, 50, 20], `L${i}`)));
  assert.deepEqual((await links.scan()).items.map((i) => i.plain), [true, false, false, false]);
  const dialog = h('div', { 'aria-modal': 'true', position: 'fixed' }, [200, 100, 600, 500], [btn('Yes', 300, 300)]);
  const m = env([dialog]);
  assert.equal((await m.run('point.state')).info.modal, undefined);
  assert.match((await m.run('point.state', { modal: true })).info.modal, /^c\d+$/);
});
test('nearest: four directions, overlap preferred, nothing at the edge', () => {
  const { ctx } = env([]);
  const at = (name, left, top) => ({ name, rect: { left, top, width: 20, height: 20 } });
  const cur = at('cur', 100, 100);
  const all = [at('up', 100, 40), at('down', 100, 160), at('left', 40, 100), at('right', 160, 100), at('diag', 130, 135)];
  for (const d of ['up', 'down', 'left', 'right']) assert.equal(ctx.PR.point.nearest(cur, all, d).name, d);
  assert.equal(ctx.PR.point.nearest(cur, [at('near-off-axis', 150, 130), at('far-inline', 100, 200)], 'down').name, 'far-inline');
  assert.equal(ctx.PR.point.nearest(cur, [at('same', 101, 102)], 'right'), null);
});
test('D-pad: show, move, scroll once then edge, click, clear', async () => {
  const b = btn('B', 200);
  const e = env([btn('A', 100), b]);
  assert.equal((await e.run('point.show')).info.label, 'A');
  assert.equal((await e.run('point.move', { dir: 'down' })).info.label, 'B');
  assert.deepEqual((await e.run('point.move', { dir: 'down' })).info, { edge: true });
  assert.equal(e.ctx.scrollY, 640);
  e.ctx.scrollY = 0;
  assert.equal((await e.run('point.click')).ok, true);
  assert.deepEqual(b.events, ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']);
  await e.run('point.clear');
  assert.equal((await e.run('point.click')).info, 'no_selection');
  assert.equal((await e.run('point.state')).info.selected, null);
});
test('bad args, stale ids, non-fields and password fields are refused', async () => {
  const goBtn = btn('Go', 0);
  const field = h('input', { 'aria-label': 'Name' }, [0, 40, 50, 20]);
  const area = h('textarea', { 'aria-label': 'Note' }, [0, 80, 50, 20]);
  const e = env([goBtn, field, area]);
  for (const args of [{}, { dir: 'north' }, { dir: 'toString' }]) assert.equal((await e.run('point.move', args)).info, 'bad_dir');
  for (const id of [undefined, 5, 'x1', 'c123456']) assert.equal((await e.run('point.select', { id })).info, 'bad_id');
  assert.equal((await e.run('point.locate', { id: 'c99' })).info, 'stale_id');
  for (const args of [{}, { text: '' }, { text: 'x'.repeat(201) }, { text: 'a', submit: 'yes' }]) {
    assert.equal((await e.run('point.type', args)).info, 'bad_text');
  }
  const go = await e.idOf('Go'), name = await e.idOf('Name');
  await e.run('point.select', { id: go });
  assert.equal((await e.run('point.type', { text: 'a' })).info, 'not_field');
  await e.run('point.select', { id: await e.idOf('Note') });
  assert.equal((await e.run('point.type', { text: 'a', submit: true })).info, 'not_field');
  assert.deepEqual([area.value, area.events], ['', []]); // nothing typed, nothing pressed
  await e.run('point.select', { id: name });
  field.type = 'password'; // e.g. a "show password" toggle flipped back
  assert.equal((await e.run('point.type', { text: 'a' })).info, 'password');
  assert.equal(field.value, '');
  goBtn.isConnected = false;
  assert.equal((await e.run('point.select', { id: go })).info, 'stale_id');
});
test('type: fills the field; submit falls back to a safe button only when the URL did not change', async () => {
  const field = h('input', { 'aria-label': 'Query', value: 'old' }, [0, 0, 100, 20]);
  const risky = btn('Send search', 0, 200);
  const go = btn('Search', 0, 120);
  const e = env([h('div', {}, null, [field, risky, go])]);
  Object.assign(field, { selectionStart: 0, selectionEnd: 3, setSelectionRange() {} });
  await e.run('point.select', { id: await e.idOf('Query') });
  const r = await e.run('point.type', { text: 'tie', submit: true });
  assert.equal(r.info.submitted, true);
  assert.equal(field.value, 'tie');
  assert.ok(field.events.includes('keydown'));
  assert.ok(go.events.includes('click'));
  assert.ok(!risky.events.includes('click'));
  go.events.length = 0;
  e.ctx.addEventListener = (t, f) => t === 'pagehide' && queueMicrotask(f); // an unloading page gets no fallback click
  await e.run('point.type', { text: 'tie', submit: true });
  assert.ok(!go.events.includes('click'));
  e.ctx.addEventListener = () => {};
  // a form that handles the submit itself must not be submitted again by the button
  let onSubmit;
  field.form = { addEventListener: (_, f) => { onSubmit = f; }, removeEventListener() {}, querySelector: () => null, requestSubmit: () => onSubmit() };
  await e.run('point.type', { text: 'tie', submit: true });
  assert.ok(!go.events.includes('click'));
});

test('locate: a point that hits the item; off screen or covered scrolls first; wrapped links use a line box', async () => {
  const seen = btn('seen', 100), low = btn('low', 2000), under = btn('under', 10), half = btn('half', 790);
  const link = h('a', { href: '/' }, [0, 200, 400, 60], 'wrapped');
  link.lines = [{ left: 300, top: 200, width: 100, height: 20 }, { left: 0, top: 240, width: 80, height: 20 }];
  const e = env([seen, low, under, half, link]);
  const locate = async (name) => e.run('point.locate', { id: await e.idOf(name) });
  assert.deepEqual((await locate('seen')).info, { x: 25, y: 110 });
  assert.deepEqual((await locate('wrapped')).info, { x: 350, y: 210 }); // not the gap at the box centre (200, 230)
  assert.equal(e.ctx.scrollY, 0);
  assert.deepEqual((await locate('low')).info, { x: 25, y: 310 });
  assert.equal(e.ctx.scrollY, 1700);
  e.ctx.scrollY = 0;
  assert.deepEqual((await locate('half')).info, { x: 25, y: 310 }); // centre on the bottom edge: off screen
  // a sticky header over the top 60 px: scrolling frees 'under'; a full-page overlay never does
  const real = e.ctx.document.elementFromPoint, header = h('div');
  e.ctx.scrollY = 0;
  e.ctx.document.elementFromPoint = (x, y) => (y < 60 ? header : real(x, y));
  assert.deepEqual((await locate('under')).info, { x: 25, y: 310 });
  e.ctx.document.elementFromPoint = () => header;
  assert.deepEqual(await locate('seen'), { ok: false, error: 'unsupported', info: 'covered' });
  // the hit is inside an open shadow root below the item
  const inner = Object.assign(h('span'), { parentElement: seen });
  e.ctx.document.elementFromPoint = () => Object.assign(h('div'), { shadowRoot: { elementFromPoint: () => inner } });
  assert.equal((await locate('seen')).ok, true);
});

test('ring host has its own top z-index, else page headers paint over the ring', () => {
  const src = readFileSync(new URL('../../extension/content/point.js', import.meta.url), 'utf8');
  assert.match(src, /\['position', 'fixed'\], \['z-index', '2147483647'\]\]\) host\.style\.setProperty/);
});

test('scan flags title links and fields whose Enter presses a risky button', async () => {
  const field = h('input', {}, [0, 0, 50, 20]), order = h('button', {}, [0, 30, 50, 20], 'Place order');
  const form = h('form', {}, [0, 0, 100, 60], [field, order]);
  field.form = form; const titled = h('h3', {}, [0, 100, 100, 20], [h('a', { href: '/a' }, [0, 100, 50, 20], 'Title')]), plain = h('a', { href: '/b' }, [0, 200, 50, 20], 'Plain');
  const e = env([form, titled, plain]);
  const by = Object.fromEntries((await e.scan()).items.map((i) => [i.label || 'field', i]));
  assert.deepEqual([by.field.form_risky, by.Title.heading, by.Plain.heading, by.Plain.form_risky], [true, true, false, false]);
});

test('click and type refuse an item the D-pad moved away from; hidden characters stay risky', async () => {
  const a = btn('A', 100), b = btn('B\u200buy', 200), e = env([a, b]);
  assert.equal((await e.scan()).items[1].risky, true);
  const id = await e.idOf('A');
  await e.run('point.select', { id }); await e.run('point.move', { dir: 'down' });
  for (const action of ['point.click', 'point.type']) assert.equal((await e.run(action, { id, text: 'a' })).info, 'stale_id');
  assert.equal((await e.run('point.click', { id: 5 })).info, 'bad_id');
  assert.deepEqual([a.events, b.events], [[], []]);
});

test('point.show keeps a selection still on screen and picks a default only without one', async () => {
  const e = env([btn('A', 10), btn('B', 100)]);
  await e.run('point.select', { id: await e.idOf('B') });
  assert.equal((await e.run('point.show')).info.label, 'B');
  e.ctx.scrollY = 2000; // scrolled away: B is off screen
  assert.equal((await e.run('point.show')).info.label, 'A');
});

// A fixed right-side drawer (x >= 600) over the page; 'Sort' is mostly behind it.
const drawer = () => h('div', { position: 'fixed' }, [600, 0, 400, 800], [h('button', { position: 'fixed' }, [700, 300, 50, 20], 'Close')]);

test('covered: a button half under a fixed drawer is never the D-pad target or the default', async () => {
  const sort = btn('Sort', 100, 575), panel = drawer();
  const e = env([h('main', {}, null, [sort]), btn('Left', 100, 100), panel]);
  assert.equal((await e.run('point.show')).info.label, 'Left'); // not Sort, though it is the first main item
  assert.equal((await e.run('point.move', { dir: 'right' })).info.label, 'Close');
  const items = (await e.scan()).items;
  assert.deepEqual(items.map((i) => [i.label, !!i.covered]), [['Sort', true], ['Left', false], ['Close', false]]);
  assert.equal((await e.run('point.locate', { id: items[0].id })).info, 'covered');
});

test('covered: a selection a drawer opened over is replaced on show, and a move picks only reachable items', async () => {
  const panel = drawer(), nodes = [panel, ...panel.children];
  const sizes = nodes.map((n) => n.pos);
  const toggle = (open) => nodes.forEach((n, i) => { n.pos = open ? sizes[i] : { left: 0, top: 0, width: 0, height: 0 }; });
  const e = env([btn('Below', 200, 500), btn('Sort', 100, 575), btn('Left', 100, 400), panel]);
  const selectSortThenOpen = async () => { toggle(false); await e.run('point.select', { id: await e.idOf('Sort') }); toggle(true); };
  await selectSortThenOpen();
  assert.equal((await e.run('point.move', { dir: 'left' })).info.label, 'Left');
  await selectSortThenOpen();
  assert.equal((await e.run('point.show')).info.label, 'Below');
});

test('covered: an open aria-modal dialog owns the D-pad, a hidden one does not', async () => {
  const dialog = h('div', { 'aria-modal': 'true', position: 'fixed' }, [200, 100, 600, 500], [btn('Yes', 300, 300), btn('No', 300, 400)]);
  const e = env([btn('Page', 100), btn('Under', 600), dialog]);
  assert.equal((await e.run('point.show')).info.label, 'Yes');
  assert.equal((await e.run('point.move', { dir: 'right' })).info.label, 'No');
  assert.deepEqual((await e.run('point.move', { dir: 'down' })).info, { edge: true }); // 'Under' is reachable but outside
  assert.equal(e.ctx.scrollY, 0); // the page behind a modal is not scrolled
  assert.deepEqual((await e.scan()).items.filter((i) => i.covered).map((i) => i.label), ['Page', 'Under']);
  dialog.checkVisibility = () => false;
  e.ctx.document.elementFromPoint = () => e.ctx.document.querySelector('button');
  await e.run('point.clear');
  e.ctx.scrollY = 0;
  assert.equal((await e.run('point.show')).info.label, 'Page');
});

test('covered: off-screen items are reached by scrolling, except where the drawer would cover them', async () => {
  const e = env([btn('Top', 700, 100), btn('Hidden', 900, 700), btn('Far', 1000, 100), drawer()]);
  assert.equal((await e.run('point.show')).info.label, 'Top');
  assert.equal((await e.run('point.move', { dir: 'down' })).info.label, 'Far');
  assert.equal(e.ctx.scrollY, 700);
  e.ctx.scrollY = 0;
  await e.run('point.select', { id: await e.idOf('Top') });
  assert.equal((await e.run('point.move', { dir: 'right' })).info.label, 'Close');
});

test('covered: an item under a sticky bar is centred, not skipped', async () => {
  const bar = h('div', { position: 'fixed' }, [0, 0, 1000, 60]);
  const low = env([btn('A', 420), btn('B', 600), bar]);
  low.ctx.scrollY = 400;
  await low.run('point.select', { id: await low.idOf('B') });
  assert.equal((await low.run('point.move', { dir: 'up' })).info.label, 'A');
  assert.equal(low.ctx.scrollY, 120);
});

test('covered: shadow-root items are hit through their host, and hit-tests stay bounded', async () => {
  const hostEl = h('div', {}, [0, 100, 50, 20]), inner = h('button', {}, [0, 100, 50, 20], 'shadowed');
  const e = env([hostEl, ...Array.from({ length: 450 }, (_, i) => btn(`b${i}`, 900 + i * 30))]);
  Object.assign(inner, { win: e.ctx, getRootNode: () => ({ host: hostEl, getElementById: () => null }) });
  hostEl.shadowRoot = { querySelectorAll: () => [inner], elementFromPoint: () => inner };
  let calls = 0;
  const real = e.ctx.document.elementFromPoint;
  e.ctx.document.elementFromPoint = (x, y) => { calls++; return real(x, y); };
  assert.equal((await e.run('point.show')).info.label, 'shadowed');
  await e.run('point.move', { dir: 'down' });
  assert.ok(calls < 60, `show + move made ${calls} hit-tests`);
  calls = 0;
  await e.scan();
  assert.ok(calls <= 5 * 30, `scan made ${calls} hit-tests for the items on screen`);
});

test('covered: a closed off-screen drawer is never selected, pressed or scrolled for', async () => {
  const inside = btn('Inside', 100, -200, { position: 'fixed' }), panel = h('div', { position: 'fixed' }, [-300, 0, 300, 800], [inside]);
  const e = env([panel, btn('Page', 100, 100)]);
  assert.equal((await e.run('point.show')).info.label, 'Page');
  for (const dir of ['left', 'up', 'down']) assert.equal((await e.run('point.move', { dir })).info.edge, true);
  e.ctx.scrollY = 0;
  assert.equal((await e.run('point.select', { id: await e.idOf('Inside') })).info, 'covered');
  assert.equal(e.ctx.scrollY, 0);
  assert.equal((await e.run('point.state')).info.selected.label, 'Page');
});

test('covered: click and type refuse a selection a drawer opened over; select restores page and inner scroll', async () => {
  const sort = btn('Sort', 100, 650), field = h('input', { 'aria-label': 'Query' }, [650, 140, 100, 20]);
  const list = h('div', {}, null, [sort, field]), panel = drawer();
  const e = env([list, btn('Left', 100, 100), panel]);
  Object.assign(list, { scrollTop: 40, scrollLeft: 0, scrollHeight: 500, clientHeight: 100, scrollTo({ top }) { list.scrollTop = top; } });
  for (const el of [sort, field]) el.scrollIntoView = () => { list.scrollTop = 300; e.ctx.scrollY = 50; };
  const size = panel.pos;
  for (const [name, action] of [['Sort', 'point.click'], ['Query', 'point.type']]) {
    panel.pos = { left: 0, top: 0, width: 0, height: 0 };
    await e.run('point.select', { id: await e.idOf(name) });
    panel.pos = size;
    assert.deepEqual(await e.run(action, { text: 'a' }), { ok: false, error: 'unsupported', info: 'covered' });
  }
  assert.equal((await e.run('point.select', { id: await e.idOf('Sort') })).info, 'covered');
  assert.deepEqual([sort.events, field.events, field.value, list.scrollTop, e.ctx.scrollY], [[], [], '', 40, 0]);
  await e.run('point.select', { id: await e.idOf('Left') });
  await e.run('point.move', { dir: 'right' });
  assert.equal(list.scrollTop, 40);
});

test('covered: a slotted button belongs to the modal in the shadow root around its slot', async () => {
  const slotted = btn('Slotted', 300, 300), slot = h('slot'), dialog = h('div', { 'aria-modal': 'true' }, [200, 100, 600, 500], [slot]);
  const hostEl = h('div', {}, [200, 100, 600, 500], [slotted]);
  const e = env([hostEl, btn('Page', 700)]);
  for (const el of [slot, dialog]) Object.assign(el, { win: e.ctx, doc: e.ctx.document });
  dialog.getRootNode = () => ({ host: hostEl });
  slotted.assignedSlot = slot;
  hostEl.shadowRoot = { querySelectorAll: () => [dialog, slot], elementFromPoint: () => dialog };
  assert.equal((await e.run('point.show')).info.label, 'Slotted');
  assert.equal((await e.run('point.move', { dir: 'down' })).info.edge, true);
  assert.deepEqual((await e.scan()).items.filter((i) => i.covered).map((i) => i.label), ['Page']);
});

test('covered: a small aria-modal that blocks nothing does not trap; a fixed backdrop around it does', async () => {
  for (const [backdrop, label] of [['static', 'Page'], ['fixed', undefined]]) {
    const dialog = h('div', { 'aria-modal': 'true' }, [0, 300, 200, 100], [btn('Yes', 320)]);
    const e = env([h('div', { position: backdrop }, [0, 0, 1000, 800], [dialog]), btn('Page', 600)]);
    await e.run('point.select', { id: await e.idOf('Yes') });
    assert.equal((await e.run('point.move', { dir: 'down' })).info.label, label);
  }
});

test('clobbered form properties neither hang nor break show, move or scan', { timeout: 5000 }, async () => {
  const slotIn = h('input', { name: 'assignedSlot' }, [0, 40, 50, 20]), parentIn = h('input', { name: 'parentElement' }, [0, 70, 50, 20]);
  const form = h('form', {}, [0, 0, 100, 200], [slotIn, parentIn, btn('Go', 100)]);
  const e = env([h('nav', {}, null, [form])]);
  Object.assign(form, { up: form.parentElement, assignedSlot: slotIn, parentElement: parentIn });
  assert.equal((await e.run('point.show')).ok, true);
  assert.equal((await e.run('point.move', { dir: 'down' })).ok, true);
  assert.deepEqual((await e.scan()).items.map((i) => i.region), ['nav', 'nav', 'nav']);
});

test('search submit puts the suggestion list away; a list over the pressed item is closed once', async () => {
  const q = h('input', { type: 'search', 'aria-controls': 'sug' }, [0, 0, 200, 20]);
  const hit = btn('Video', 100);
  const list = h('ul', { id: 'sug', role: 'listbox' }, [0, 40, 400, 300]);
  const note = h('input', { type: 'text' }, [500, 0, 200, 20]);
  const e = env([q, hit, note, list]);
  q.onblur = () => { list.pos = { left: 0, top: 0, width: 0, height: 0 }; };
  const open = () => { list.pos = { left: 0, top: 40, width: 400, height: 300 }; q.focus(); };
  const items = (await e.scan()).items;
  const id = (name) => items.find((i) => i.label === name).id;
  list.pos = { left: 0, top: 0, width: 0, height: 0 };
  await e.run('point.select', { id: items[0].id });
  q.attrs['aria-expanded'] = 'true';
  assert.equal((await e.run('point.type', { text: 'tie', submit: true, id: items[0].id })).ok, true);
  assert.deepEqual(q.events.slice(-3), ['keydown', 'keyup', 'blur']);
  delete q.attrs['aria-expanded'];
  q.events.length = 0; open();
  assert.equal((await e.run('point.select', { id: id('Video') })).ok, true);
  assert.deepEqual(q.events, ['keydown', 'keyup', 'blur']);
  q.events.length = 0; q.onblur = null; open();
  assert.equal((await e.run('point.click')).info, 'covered'); // it stayed open: one try, then refused
  assert.deepEqual(q.events, ['keydown', 'keyup', 'blur']);
  list.attrs.role = 'dialog'; q.events.length = 0; q.focus();
  assert.equal((await e.run('point.click')).info, 'covered'); // not a suggestion list: left alone
  assert.deepEqual(q.events, []);
});

test('Escape only for the field\'s own open list, never inside a dialog; an unrelated list is left alone', async () => {
  const cases = [['div', {}, 1], ['div', { 'aria-expanded': 'true' }, 2], ['div', { 'aria-controls': 'sug' }, 2],
    ['dialog', { 'aria-expanded': 'true' }, 1], ['div', { role: 'combobox', 'aria-expanded': 'false' }, 1]];
  for (const [wrap, attrs, keys] of cases) { // keys: Enter, plus Escape only when due
    const q = h('input', { type: 'search', ...attrs }, [0, 0, 200, 20]);
    const e = env([h(wrap, {}, null, [q]), h('ul', { id: 'sug', role: 'listbox' }, [0, 40, 400, 300])]);
    const id = (await e.scan()).items.find((i) => i.role !== 'option').id;
    await e.run('point.select', { id });
    q.events.length = 0;
    assert.equal((await e.run('point.type', { text: 'tie', submit: true, id })).ok, true);
    assert.equal(q.events.filter((x) => x === 'keydown').length, keys, `${wrap} ${JSON.stringify(attrs)}`);
    assert.equal(q.events.at(-1), 'blur');
  }
  const q = h('input', { type: 'search' }, [0, 0, 200, 20]);
  const list = h('ul', { role: 'listbox' }, [0, 40, 400, 300]);
  const e = env([q, btn('Video', 100), list]);
  list.pos = { left: 0, top: 0, width: 0, height: 0 };
  const id = await e.idOf('Video');
  list.pos = { left: 0, top: 40, width: 400, height: 300 };
  q.focus();
  assert.equal((await e.run('point.select', { id })).info, 'covered');
  assert.deepEqual(q.events, []);
});
