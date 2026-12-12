// Pure keyboard logic + the content handler on a fake field (node:vm, no DOM).
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const src = (f) => readFileSync(new URL(`../../extension/content/${f}`, import.meta.url), 'utf8');
const j = (x) => JSON.parse(JSON.stringify(x));

function fakeField(tag, over = {}) {
  const el = {
    nodeType: 1, tagName: tag, type: 'text', value: '', selectionStart: 0, selectionEnd: 0, disabled: false, readOnly: false,
    maxLength: -1, form: null, events: [],
    setSelectionRange(a, b) { el.selectionStart = a; el.selectionEnd = b; },
    dispatchEvent(ev) { el.events.push(ev.type + (ev.inputType ? `:${ev.inputType}` : '')); return !(el.preventKeys && ev.type === 'keydown'); },
    ...over,
  };
  return el;
}

function makeEnv(active, { execOk = false, focus = true } = {}) {
  const execLog = [];
  const sent = [];
  const doc = {
    activeElement: active, hasFocus: () => focus,
    execCommand(cmd, _ui, arg) {
      execLog.push(cmd);
      if (!execOk || !active) return false;
      if (cmd === 'insertText') { active.value = active.value.slice(0, active.selectionStart) + arg + active.value.slice(active.selectionEnd); }
      return true;
    },
    addEventListener() {}, querySelectorAll: () => [],
  };
  const ctx = {
    console, Math, JSON, Object, Set, Map, Promise, Number, String, Array, Event: class { constructor(t) { this.type = t; } },
    setTimeout, clearTimeout, document: doc, addEventListener() {},
    KeyboardEvent: class { constructor(t, i) { this.type = t; Object.assign(this, i); } },
    InputEvent: class { constructor(t, i) { this.type = t; Object.assign(this, i); } },
    chrome: { runtime: { id: 'ext', sendMessage: (m) => sent.push(m), onMessage: { addListener() {} } } },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(src('core.js'), ctx);
  vm.runInContext(src('keyboard.js'), ctx);
  return { ctx, doc, execLog, PR: ctx.PR, K: ctx.PR.keyboard };
}

test('load guard: a second run does not replace PR.keyboard', () => {
  const { ctx, K } = makeEnv(null);
  vm.runInContext(src('keyboard.js'), ctx);
  assert.equal(ctx.PR.keyboard, K);
});

test('insertAt: caret, selection, maxLength, surrogate pairs', () => {
  const { K } = makeEnv(null);
  assert.deepEqual(j(K.insertAt('abc', 1, 1, 'X')), { value: 'aXbc', start: 2, end: 2 });
  assert.deepEqual(j(K.insertAt('abcd', 1, 3, 'X')), { value: 'aXd', start: 2, end: 2 });
  assert.equal(K.insertAt('abc', 3, 3, 'defg', 5).value, 'abcde');
  assert.equal(K.insertAt('ab', 2, 2, '\u{1F600}', 3).value, 'ab'); // would split the pair: dropped
  assert.equal(K.insertAt('abc', 3, 3, 'x', 3).value, 'abc');
});

test('computeEdit: Backspace/Delete/arrows incl. emoji and selection', () => {
  const { K } = makeEnv(null);
  const e = (v, s, en, key, o) => j(K.computeEdit(v, s, en, key, o));
  assert.deepEqual(e('abc', 3, 3, 'Backspace'), { value: 'ab', start: 2, end: 2, changed: true, type: 'deleteContentBackward' });
  assert.equal(e('abc', 0, 0, 'Backspace').changed, false);
  assert.equal(e('a\u{1F600}', 3, 3, 'Backspace').value, 'a'); // whole pair
  assert.equal(e('abcd', 1, 3, 'Backspace').value, 'ad');
  assert.equal(e('abc', 1, 1, 'Delete').value, 'ac');
  assert.equal(e('\u{1F600}b', 0, 0, 'Delete').value, 'b');
  assert.equal(e('abc', 3, 3, 'Delete').changed, false);
  assert.equal(e('a\u{1F600}', 3, 3, 'ArrowLeft').start, 1);
  assert.equal(e('abc', 1, 3, 'ArrowLeft').start, 1);
  assert.equal(e('abc', 1, 3, 'ArrowRight').start, 3);
  assert.equal(e('abc', 3, 3, 'ArrowRight').start, 3);
});

test('computeEdit: multiline up/down and Enter', () => {
  const { K } = makeEnv(null);
  const m = { multiline: true };
  const v = 'abcd\nef\nghijk';
  assert.equal(K.computeEdit(v, 12, 12, 'ArrowUp', m).start, 7); // col 4 clamps to end of "ef" line
  assert.equal(K.computeEdit(v, 2, 2, 'ArrowDown', m).start, 7);  // "ef" col 2 -> end of line 2
  assert.equal(K.computeEdit(v, 1, 1, 'ArrowUp', m).start, 0);
  assert.equal(K.computeEdit(v, 12, 12, 'ArrowDown', m).start, v.length);
  assert.equal(K.computeEdit('ab', 1, 1, 'Enter', m).value, 'a\nb');
  assert.equal(K.computeEdit('ab', 1, 1, 'Enter', {}).changed, false);
  assert.equal(K.computeEdit('ab', 1, 1, 'ArrowUp', {}).start, 0);
  assert.equal(K.computeEdit('ab', 1, 1, 'ArrowDown', {}).start, 2);
});

test('fieldKind and chooseStrategy', () => {
  const { K } = makeEnv(null);
  assert.equal(K.fieldKind(fakeField('INPUT')), 'input');
  assert.equal(K.fieldKind(fakeField('INPUT', { type: 'password' })), 'input');
  assert.equal(K.fieldKind(fakeField('INPUT', { type: 'checkbox' })), null);
  assert.equal(K.fieldKind(fakeField('INPUT', { readOnly: true })), null);
  assert.equal(K.fieldKind(fakeField('TEXTAREA')), 'textarea');
  assert.equal(K.fieldKind(fakeField('DIV', { isContentEditable: true })), 'contenteditable');
  assert.equal(K.fieldKind(fakeField('DIV')), null);
  assert.deepEqual(j(K.chooseStrategy('input', fakeField('INPUT'))), ['execCommand', 'setter']);
  assert.deepEqual(j(K.chooseStrategy('input', fakeField('INPUT', { type: 'email' }))), ['execCommand', 'setterAppend']);
  assert.deepEqual(j(K.chooseStrategy('contenteditable', {})), ['execCommand', 'range']);
});

test('frames: no focused editable (or no document focus) returns PR.SKIP synchronously', () => {
  for (const env of [makeEnv(null), makeEnv(fakeField('DIV')), makeEnv(fakeField('DIV'), { focus: false }), makeEnv(fakeField('BODY'), { focus: false })]) {
    assert.equal(env.PR.dispatch('key.text', { text: 'x' }), env.PR.SKIP);
    assert.equal(env.PR.dispatch('key.special', { key: 'Enter', count: 1 }), env.PR.SKIP);
  }
});

test('window not OS-focused (hasFocus false): frames stay silent until the SW picks one (_pick); the stale one is never asked', async () => {
  const a = fakeField('INPUT', { value: '', selectionStart: 0, selectionEnd: 0 });
  const env = makeEnv(a, { execOk: false, focus: false });
  assert.equal(env.PR.dispatch('key.text', { text: 'Z' }), env.PR.SKIP);
  assert.equal(j(env.K.focusInfo()).editable, true);
  const r = j(await env.PR.dispatch('key.text', { text: 'Z', _pick: true }));
  assert.equal(r.ok, true);
  assert.equal(a.value, 'Z');
  const frameEl = fakeField('IFRAME'); // focus sits in a child frame: this frame has no editable, the child answers
  const e2 = makeEnv(frameEl, { focus: false });
  assert.equal(e2.PR.dispatch('key.text', { text: 'x', _pick: true }), e2.PR.SKIP);
  assert.equal(j(e2.K.focusInfo()).editable, false);
});

test('window not OS-focused: a body-editable iframe (designMode / contenteditable body) is a candidate', async () => {
  const body = fakeField('BODY', { isContentEditable: true, textContent: '' });
  const env = makeEnv(body, { focus: false, execOk: true });
  env.doc.body = body;
  assert.equal(j(env.K.focusInfo()).editable, true);
  assert.notEqual(env.PR.dispatch('key.text', { text: 'hi', _pick: true }), env.PR.SKIP); // answers (the body is the editable)
  assert.equal(env.PR.dispatch('key.text', { text: 'hi' }), env.PR.SKIP); // but only when picked
});

test('fieldState: top frame reports a focused child iframe as maybe-editable even when the window is not OS-focused', () => {
  const env = makeEnv(fakeField('IFRAME'), { focus: false });
  env.PR.isTop = true;
  assert.deepEqual(j(env.K.fieldState()), { focusEditable: true, fieldType: 'frame' });
  const env2 = makeEnv(fakeField('DIV'), { focus: false });
  env2.PR.isTop = true;
  assert.equal(env2.K.fieldState().focusEditable, false);
});

test('key.text: execCommand is tried first, setter fallback fires an input event', async () => {
  const a = fakeField('INPUT', { value: 'ab', selectionStart: 1, selectionEnd: 1 });
  const env = makeEnv(a, { execOk: false });
  const r = j(await env.PR.dispatch('key.text', { text: 'X' }));
  assert.equal(r.ok, true);
  assert.equal(r.info, 'setter');
  assert.deepEqual(env.execLog, ['insertText']);
  assert.equal(a.value, 'aXb');
  assert.equal(a.selectionStart, 2);
  assert.deepEqual(a.events, ['input:insertText']);

  const b = fakeField('INPUT', { value: '', selectionStart: 0, selectionEnd: 0 });
  const env2 = makeEnv(b, { execOk: true });
  assert.equal(j(await env2.PR.dispatch('key.text', { text: 'hi' })).info, 'execCommand');
  assert.equal(b.value, 'hi');
  assert.deepEqual(b.events, []); // the native command fires its own events
});

test('key.text: single-line input flattens newlines, textarea keeps them, maxlength respected', async () => {
  const a = fakeField('INPUT', { value: '', maxLength: 4 });
  const env = makeEnv(a);
  await env.PR.dispatch('key.text', { text: 'a\nbcdef' });
  assert.equal(a.value, 'a bc');
  const t = fakeField('TEXTAREA');
  await makeEnv(t).PR.dispatch('key.text', { text: 'a\nb' });
  assert.equal(t.value, 'a\nb');
});

test('key.text on email input appends (no selection support)', async () => {
  const a = fakeField('INPUT', { type: 'email', value: 'a@b', selectionStart: null, selectionEnd: null });
  const r = j(await makeEnv(a).PR.dispatch('key.text', { text: '.com' }));
  assert.equal(a.value, 'a@b.com');
  assert.equal(r.info, 'setterAppend');
});

test('key.special Backspace x n on a fake field, with surrogate pair and keydown events', async () => {
  const a = fakeField('INPUT', { value: 'ab\u{1F600}c', selectionStart: 5, selectionEnd: 5 });
  const env = makeEnv(a);
  const r = j(await env.PR.dispatch('key.special', { key: 'Backspace', count: 2 }));
  assert.equal(r.ok, true);
  assert.equal(a.value, 'ab');
  assert.equal(a.selectionStart, 2);
  assert.equal(a.events.filter((e) => e === 'keydown').length, 2);
  assert.ok(a.events.includes('input:deleteContentBackward'));
});

test('key.special: a page that prevents keydown suppresses the default edit', async () => {
  const a = fakeField('INPUT', { value: 'ab', selectionStart: 2, selectionEnd: 2, preventKeys: true });
  await makeEnv(a).PR.dispatch('key.special', { key: 'Backspace' });
  assert.equal(a.value, 'ab');
});

test('key.special Enter: input submits its form, textarea inserts a newline', async () => {
  let submitted = 0;
  const form = { requestSubmit() { submitted++; } };
  const a = fakeField('INPUT', { value: 'q', form });
  const r = j(await makeEnv(a).PR.dispatch('key.special', { key: 'Enter', count: 5 }));
  assert.equal(submitted, 1); // never repeated
  assert.equal(r.info, 'submit');
  const t = fakeField('TEXTAREA', { value: 'ab', selectionStart: 1, selectionEnd: 1 });
  await makeEnv(t).PR.dispatch('key.special', { key: 'Enter', count: 2 });
  assert.equal(t.value, 'a\n\nb');
});

test('key.special arrows move the caret', async () => {
  const a = fakeField('TEXTAREA', { value: 'ab\ncd', selectionStart: 4, selectionEnd: 4 });
  const env = makeEnv(a);
  await env.PR.dispatch('key.special', { key: 'ArrowLeft', count: 2 });
  assert.equal(a.selectionStart, 2);
  await env.PR.dispatch('key.special', { key: 'ArrowUp' }); // already on the first line: start of text
  assert.equal(a.selectionStart, 0);
  await env.PR.dispatch('key.special', { key: 'ArrowRight' });
  assert.equal(a.selectionStart, 1);
});

test('state provider reports focus and field type', () => {
  const none = makeEnv(null);
  assert.deepEqual(j(none.PR.collectState()), { site: 'none', hasMedia: false, focusEditable: false, fieldType: '' });
  const pw = makeEnv(fakeField('INPUT', { type: 'password' }));
  assert.equal(pw.PR.collectState().focusEditable, true);
  assert.equal(pw.PR.collectState().fieldType, 'password');
  assert.equal(makeEnv(fakeField('TEXTAREA')).PR.collectState().fieldType, 'textarea');
});
