import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pointLabel, stepText, agentErrorText } from '../../phone/point-logic.js';
import { AGENT_ERRORS } from '../../shared/protocol.js';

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
  const sent = [];
  let tab, ok = true;
  new Function('registerTab', 'sendCmd', 'haptic', 'pointLabel', 'mountAgent', 'document', src)(
    (t) => { tab = t; }, async (a) => { sent.push(a); return { ok }; }, () => {}, () => '', () => ({ leave() {} }), { createElement: el });
  const root = el();
  tab.mount(root);
  const buttons = root.kids[0].kids;
  assert.deepEqual(buttons.map((b) => [b.textContent, b.attrs['aria-label']]), [['←', 'Back'], ['→', 'Forward'], ['↻', 'Reload']]);
  const tap = async (b) => { sent.length = 0; b.on.click(); await new Promise((r) => setImmediate(r)); return [...sent]; };
  tab.enter();
  assert.deepEqual(await tap(buttons[0]), ['nav.back', 'point.show']);
  assert.deepEqual(await tap(buttons[2]), ['nav.reload', 'point.show']);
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
  const mount = new Function('sendAgent', 'agentStop', 'agentConfirm', 'haptic', 'onConnection', 'createMic', 'NOTHING', 'stepText', 'agentErrorText', 'document',
    `${src}\nreturn mountAgent;`)(sendAgent, (id) => w.stops.push(id), (...a) => w.confirms.push(a), () => {}, () => {}, createMic, 'nothing', stepText, agentErrorText,
    { createElement: node, addEventListener() {} });
  const root = node();
  w.view = mount(root, () => w.ends++);
  const [input, , actions, status, cards, sheet] = root.kids;
  const [send, stop] = actions.kids;
  const [cancel, confirm] = sheet.kids[0].kids[1].kids;
  Object.assign(w, { input, send, stop, status, cards, sheet, question: sheet.kids[0].kids[0], cancel, confirm });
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
  assert.deepEqual(w.lines(), ['<b>looking</b>', 'find_clickable query: cats, limit: 3', '✓ {"items":[]}', '✗ stale id', 'Opened.']);
  assert.equal(w.cards.kids.at(-1).className, 'acard afinal');
  assert.deepEqual([w.send.disabled, w.stop.hidden, w.ends], [false, true, 1]);
  w.go('next');
  assert.equal(w.cards.kids.length, 0);
  for (let i = 0; i < 80; i++) w.step({ n: 1, kind: 'model', text: String(i) });
  assert.equal(w.cards.kids.length, 64);
  w.step({ n: 64, kind: 'error', text: 'max_steps' });
  await w.end({ ok: false, error: 'max_steps', steps: 64 });
  assert.equal(w.lines().filter((l) => /too many steps/.test(l)).length, 1);
});

test('agent: every error code has a friendly line, also when the run is refused without a step', async () => {
  for (const code of [...AGENT_ERRORS, 'disconnected']) assert.notEqual(agentErrorText(code), agentErrorText('??'), code);
  const w = agentWorld();
  w.go('x');
  await w.end({ ok: false, error: 'needs_permission', steps: 0 });
  assert.deepEqual(w.lines(), ['On the laptop, click the extension icon and choose Enable on all sites.']);
  w.go('x');
  await w.end({ ok: false, error: 'disconnected' });
  assert.equal(w.ends, 1); // no point.show on a dead link
});

test('agent: confirm answers with the step n, Stop and result close the sheet, no send after it closed', async () => {
  const w = agentWorld();
  w.go('buy');
  w.step({ n: 3, kind: 'confirm', text: 'Confirm click: Buy now' });
  assert.deepEqual([w.sheet.hidden, w.question.textContent], [false, 'Confirm click: Buy now']);
  w.confirm.on.click();
  w.confirm.on.click();
  assert.deepEqual(w.confirms.splice(0), [['7', 3, true]]);
  w.step({ n: 5, kind: 'confirm', text: 'again' });
  w.cancel.on.click();
  assert.deepEqual(w.confirms.splice(0), [['7', 5, false]]);
  w.step({ n: 7, kind: 'confirm', text: 'again' });
  w.stop.on.click();
  w.confirm.on.click();
  assert.deepEqual([w.stops, w.sheet.hidden], [['7'], true]);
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
  t.mock.timers.setTime(Date.now() + 40_000); // the phone slept: the clock moved, the timer has not run
  w.confirm.on.click();
  assert.deepEqual(w.confirms, []);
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
