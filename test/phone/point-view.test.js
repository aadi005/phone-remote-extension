import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pointLabel, stepText, agentErrorText } from '../../phone/point-logic.js';
import { AGENT_ERRORS } from '../../shared/protocol.js';
import { MAX_AGENT_STEPS } from '../../phone/shared/protocol.js';

test('pointLabel: role and label, edge, and junk from the wire', () => {
  assert.equal(pointLabel({ id: 'c1', role: 'link', label: 'Home' }), 'link · Home');
  assert.equal(pointLabel({ id: 'c2', role: 'button', label: '' }), 'button');
  assert.equal(pointLabel({ edge: true }), 'nothing further that way');
  for (const x of [undefined, null, 'trusted_click', 5, {}, { role: 7, label: {} }]) assert.equal(pointLabel(x), '');
});

test('the page loads the Point tab', () => {
  assert.match(readFileSync(new URL('../../phone/index.html', import.meta.url), 'utf8'), /src="point\.js"/);
});

test('Back / Forward / Reload: rows, then point.show again only after a success', async () => {
  const src = readFileSync(new URL('../../phone/point.js', import.meta.url), 'utf8').replace(/^import .*$/gm, '');
  const el = () => ({ kids: [], attrs: {}, on: {}, append(...k) { this.kids.push(...k); }, setAttribute(n, v) { this.attrs[n] = v; }, addEventListener(t, f) { this.on[t] = f; } });
  const sent = [], quiet = [];
  let tab, ok = true;
  new Function('registerTab', 'sendCmd', 'haptic', 'pointLabel', 'mountAgent', 'document', src)(
    (t) => { tab = t; }, async (a, _, q) => { sent.push(a); quiet.push(q); return { ok }; }, () => {}, () => '', () => ({ leave() {} }), { createElement: el });
  const root = el();
  tab.mount(root);
  const buttons = root.kids[0].kids;
  assert.deepEqual(buttons.map((b) => [b.textContent, b.attrs['aria-label']]), [['←', 'Back'], ['→', 'Forward'], ['↻', 'Reload']]);
  const tap = async (b) => { sent.length = 0; b.on.click(); await new Promise((r) => setImmediate(r)); return [...sent]; };
  tab.enter();
  assert.deepEqual(await tap(buttons[0]), ['nav.back', 'point.show']);
  assert.deepEqual(await tap(buttons[2]), ['nav.reload', 'point.show']);
  assert.deepEqual(quiet.slice(-2), [undefined, 'restricted_page']); // only the automatic redraw is silent
  ok = false;
  assert.deepEqual(await tap(buttons[1]), ['nav.forward']);
  ok = true;
  tab.leave();
  assert.deepEqual(await tap(buttons[0]), ['nav.back']);
});

// agent-view.js with a fake DOM, session and mic.
function agentWorld() {
  const node = () => ({
    kids: [], attrs: {}, on: {}, textContent: '', value: '', hidden: false, disabled: false,
    get children() { return this.kids; },
    get firstChild() { const all = this.kids; return { remove: () => all.shift() }; },
    append(...k) { this.kids.push(...k); }, replaceChildren(...k) { this.kids = k; },
    setAttribute(n, v) { this.attrs[n] = v; }, addEventListener(t, f) { this.on[t] = f; },
  });
  const w = { sent: [], stops: [], confirms: [], ends: 0, cancels: 0 };
  const sendAgent = (text, { onStep }) => {
    w.sent.push(text);
    w.step = onStep;
    return Object.assign(new Promise((r) => { w.finish = r; }), { id: '7' });
  };
  const createMic = (cb) => { w.mic = cb; return { supported: true, start() {}, stop() {}, cancel() { w.cancels++; } }; };
  const src = readFileSync(new URL('../../phone/agent-view.js', import.meta.url), 'utf8').replace(/^import .*$/gm, '').replace('export function', 'function');
  w.remote = node();
  const mount = new Function('sendAgent', 'agentStop', 'agentConfirm', 'haptic', 'onConnection', 'createMic', 'NOTHING', 'stepText', 'agentErrorText', 'MIC_SETTLE_MS', 'document',
    `${src}\nreturn mountAgent;`)(sendAgent, (id) => w.stops.push(id), (...a) => w.confirms.push(a), () => {}, () => {}, createMic, 'nothing', stepText, agentErrorText, 1000,
    { createElement: node, addEventListener() {}, getElementById: (id) => (id === 'remote' ? w.remote : null) });
  const root = node();
  w.view = mount(root, () => w.ends++);
  const [input, , actions, status, cards] = root.kids;
  const [sheet] = w.remote.kids, [send, stop] = actions.kids;
  const [question, row, halt] = sheet.kids[0].kids, [cancel, confirm] = row.kids;
  Object.assign(w, { root, input, send, stop, status, cards, sheet, question, cancel, confirm, halt });
  w.go = (text) => { input.value = text; send.on.click(); };
  w.lines = () => w.cards.kids.map((c) => c.textContent);
  w.end = async (res) => { w.finish(res); await new Promise((r) => setImmediate(r)); };
  return w;
}

test('agent: step cards, busy state, final once, ring redraw, cards cleared by the next goal', async () => {
  const w = agentWorld();
  assert.equal(w.stop.hidden, true);
  w.go('  open cats  ');
  assert.deepEqual(w.sent, ['open cats']);
  assert.deepEqual([w.send.disabled, w.stop.hidden], [true, false]);
  w.step({ n: 1, kind: 'model', text: '' }); // nothing to say: no card
  w.step({ n: 2, kind: 'model', text: '<b>looking</b>' });
  w.step({ n: 3, kind: 'call', tool: 'find_clickable', text: '{"query":"cats","limit":3}' });
  w.step({ n: 4, kind: 'result', ok: true, text: '{"items":[]}' });
  w.step({ n: 5, kind: 'result', ok: false, text: 'stale id' });
  w.step({ n: 6, kind: 'final', text: 'Opened.' });
  await w.end({ ok: true, reply: 'Opened.', steps: 6 });
  assert.deepEqual(w.lines(), ['<b>looking</b>', 'find_clickable query: cats, limit: 3', '✓ done', '✗ stale id', 'Opened.']);
  assert.equal(w.cards.kids.at(-1).className, 'acard afinal');
  assert.deepEqual([w.send.disabled, w.stop.hidden, w.ends], [false, true, 1]);
  w.go('next');
  assert.equal(w.cards.kids.length, 0);
  for (let i = 0; i < MAX_AGENT_STEPS + 40; i++) w.step({ n: 1, kind: 'model', text: String(i) });
  assert.equal(w.cards.kids.length, MAX_AGENT_STEPS);
  w.step({ n: MAX_AGENT_STEPS, kind: 'error', text: 'max_steps' });
  await w.end({ ok: false, error: 'max_steps', steps: MAX_AGENT_STEPS });
  assert.equal(w.lines().filter((l) => /too many steps/.test(l)).length, 1);
});

test('agent: every error code has a friendly line, also when the run is refused without a step', async () => {
  for (const code of [...AGENT_ERRORS, 'disconnected']) assert.notEqual(agentErrorText(code), agentErrorText('??'), code);
  const w = agentWorld();
  w.go('x');
  await w.end({ ok: false, error: 'needs_permission', steps: 0 });
  assert.deepEqual(w.lines(), ['On the laptop, click the extension icon and choose Enable on all sites.']);
  assert.equal(w.ends, 0); // no point.show after a refused run: it would only toast a second error
  for (const error of ['restricted_page', 'disconnected']) { w.go('x'); await w.end({ ok: false, error }); }
  assert.equal(w.ends, 0);
});

test('agent: confirm answers with the step n, Stop and result close the sheet, no send after it closed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const w = agentWorld();
  w.go('buy');
  w.step({ n: 3, kind: 'confirm', text: 'Confirm click: Buy now' });
  assert.deepEqual([w.sheet.hidden, w.question.textContent, w.sheet.attrs['aria-labelledby']], [false, 'Confirm click: Buy now', w.question.id]);
  t.mock.timers.tick(599);
  w.confirm.on.click(); // too early: an accidental tap
  assert.deepEqual([w.confirm.disabled, w.sheet.hidden, w.confirms], [true, false, []]);
  t.mock.timers.tick(1);
  assert.equal(w.confirm.disabled, false);
  w.confirm.on.click();
  w.confirm.on.click();
  assert.deepEqual(w.confirms.splice(0), [['7', 3, true]]);
  w.step({ n: 5, kind: 'confirm', text: 'again' });
  w.cancel.on.click();
  assert.deepEqual(w.confirms.splice(0), [['7', 5, false]]);
  w.step({ n: 7, kind: 'confirm', text: 'again' });
  w.stop.on.click();
  w.confirm.on.click();
  assert.deepEqual([w.confirms.splice(0), w.stops, w.sheet.hidden], [[['7', 7, false]], ['7'], true]);
  w.step({ n: 8, kind: 'confirm', text: 'again' });
  w.halt.on.click(); // Stop run in the sheet: a Cancel, then agent-stop
  assert.deepEqual([w.confirms.splice(0), w.stops, w.sheet.hidden], [[['7', 8, false]], ['7', '7'], true]);
  w.step({ n: 9, kind: 'confirm', text: 'again' });
  await w.end({ ok: false, error: 'stopped', steps: 9 });
  w.confirm.on.click();
  assert.deepEqual([w.sheet.hidden, w.confirms], [true, []]);
});

test('agent: the sheet cancels itself at 25 s; a late yes sends nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const w = agentWorld();
  w.go('buy');
  w.step({ n: 2, kind: 'confirm', text: 'q' });
  t.mock.timers.tick(24_999);
  assert.equal(w.confirms.length, 0);
  t.mock.timers.tick(1);
  assert.equal(w.sheet.hidden, true);
  w.confirm.on.click();
  assert.deepEqual(w.confirms.splice(0), [['7', 2, false]]);
  w.step({ n: 4, kind: 'confirm', text: 'q' });
  t.mock.timers.tick(600);
  t.mock.timers.setTime(Date.now() + 40_000); // the phone slept: the clock moved, the timer has not run
  w.confirm.on.click();
  assert.deepEqual(w.confirms, []);
});

test('agent: result cards are short sentences, also when the JSON was cut at the wire limit', () => {
  const line = (tool, result, call) => stepText({ kind: 'result', ok: true, tool, text: typeof result === 'string' ? result : JSON.stringify(result) }, call);
  const hit = { id: 'c1', label: 'Search "all"' };
  assert.equal(line('type_text', { typed_into: hit, submitted: true }, '{"text":"Ada Lovelace","submit":true}'), '✓ Typed "Ada Lovelace" and submitted');
  assert.equal(line('click_selected', { clicked: hit }), '✓ Clicked Search "all"');
  assert.equal(line('move_selector', { selected: hit }), '✓ Selected Search "all"');
  assert.equal(line('navigate', { page: { title: '', path: 'x.test/a' } }), '✓ Opened x.test/a');
  assert.equal(line('list_results', { results: [1, 2, 3, 4, 5] }), '✓ Found 5 results');
  assert.equal(line('list_results', '{"ok":true,"results":[{"n":1,'), '✓ Found results');
  assert.equal(line('list_clickables', '{"ok":true,"total":42,"items":[{"id'), '✓ Found 42 items');
  assert.equal(line('click_selected', '{"ok":true,"clic'), '✓ done');
  assert.equal(line(undefined, { some: 'shape' }), '✓ done');
  assert.equal(line('navigate', { page: { title: 'x'.repeat(300) } }).length, 160);
});

test('agent: a new card scrolls into view only for a user near the bottom; a refused mic start clears itself', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = agentWorld();
  const view = (w.root.parentElement = { scrollHeight: 1000, scrollTop: 500, clientHeight: 450 });
  let scrolls = 0;
  const append = w.cards.append.bind(w.cards); w.cards.append = (li) => { li.scrollIntoView = () => scrolls++; append(li); };
  w.go('x');
  w.step({ n: 1, kind: 'model', text: 'a' });
  view.scrollTop = 0;
  w.step({ n: 2, kind: 'model', text: 'b' });
  assert.equal(scrolls, 1);
  w.mic.onWait('closing');
  t.mock.timers.tick(1000);
  assert.equal(w.status.textContent, '');
});

test('agent: speech fills the box and sends; leaving the tab cancels the mic', () => {
  const w = agentWorld();
  assert.equal(w.mic.onListen(), true);
  w.mic.onText('open');
  assert.equal(w.input.value, 'open');
  w.view.leave();
  assert.equal(w.cancels, 1);
  w.mic.onFinal('open cats');
  assert.deepEqual(w.sent, ['open cats']);
  assert.equal(w.mic.onListen(), false); // no listening while a run is on
});
