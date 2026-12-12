// Typing in the focused editable of this frame (PLAN 6, key.*). Classic script, plugs into core.js (see its contract).
// key.* is broadcast to every frame; a frame without the focused editable returns PR.SKIP synchronously.
// Synthetic key events are untrusted and never edit text by themselves, so every special key is implemented by hand
// (execCommand first, where it keeps native undo; manual edit + input event as fallback). Dispatching the synthetic
// keydown/keyup first lets page handlers (autocomplete arrows, chat "Enter to send") react.
(() => {
  'use strict';
  const PR = globalThis.PR;
  if (!PR || PR.keyboard) return;

  const TEXT_TYPES = new Set(['', 'text', 'search', 'url', 'tel', 'email', 'password', 'number']);
  const NO_SELECTION_TYPES = new Set(['email', 'number']); // selectionStart is null / throws on these
  const KEY_CODES = {
    Enter: 13, Backspace: 8, Delete: 46, Tab: 9, Escape: 27, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
  };

  // ---------------- pure helpers (unit-tested) ----------------
  const isLow = (c) => c >= 0xdc00 && c <= 0xdfff;
  const isHigh = (c) => c >= 0xd800 && c <= 0xdbff;
  // index of the previous / next code point boundary
  const prevBoundary = (s, i) => {
    if (i <= 0) return 0;
    return i >= 2 && isLow(s.charCodeAt(i - 1)) && isHigh(s.charCodeAt(i - 2)) ? i - 2 : i - 1;
  };
  const nextBoundary = (s, i) => {
    if (i >= s.length) return s.length;
    return i + 1 < s.length && isHigh(s.charCodeAt(i)) && isLow(s.charCodeAt(i + 1)) ? i + 2 : i + 1;
  };

  // Replace [start,end) with text, honouring maxLength (UTF-16 units, null/-1 = none). -> {value,start,end}
  function insertAt(value, start, end, text, maxLength) {
    let s = Math.max(0, Math.min(start, value.length));
    let e = Math.max(s, Math.min(end, value.length));
    let t = text;
    if (Number.isInteger(maxLength) && maxLength >= 0) {
      const room = maxLength - (value.length - (e - s));
      if (room <= 0) t = '';
      else if (t.length > room) {
        t = t.slice(0, room);
        if (isHigh(t.charCodeAt(t.length - 1))) t = t.slice(0, -1); // never split a pair
      }
    }
    const v = value.slice(0, s) + t + value.slice(e);
    return { value: v, start: s + t.length, end: s + t.length };
  }

  // What a special key does to a text value with selection [start,end). Navigation keys only move the caret.
  // opts.multiline: textarea (Enter inserts a newline, Up/Down move by line). -> {value,start,end,changed,type}
  function computeEdit(value, start, end, key, opts = {}) {
    const len = value.length;
    let s = Math.max(0, Math.min(start, len));
    let e = Math.max(s, Math.min(end, len));
    const same = { value, start: s, end: e, changed: false, type: null };
    const caret = (v, p, changed, type) => ({ value: v, start: p, end: p, changed, type });
    switch (key) {
      case 'Backspace': {
        if (s !== e) return caret(value.slice(0, s) + value.slice(e), s, true, 'deleteContentBackward');
        if (s === 0) return same;
        const p = prevBoundary(value, s);
        return caret(value.slice(0, p) + value.slice(s), p, true, 'deleteContentBackward');
      }
      case 'Delete': {
        if (s !== e) return caret(value.slice(0, s) + value.slice(e), s, true, 'deleteContentForward');
        if (s >= len) return same;
        const n = nextBoundary(value, s);
        return caret(value.slice(0, s) + value.slice(n), s, true, 'deleteContentForward');
      }
      case 'ArrowLeft': return caret(value, s !== e ? s : prevBoundary(value, s), false, null);
      case 'ArrowRight': return caret(value, s !== e ? e : nextBoundary(value, e), false, null);
      case 'ArrowUp': {
        if (!opts.multiline) return caret(value, 0, false, null);
        const ls = value.lastIndexOf('\n', s - 1) + 1; // start of the current line
        if (ls === 0) return caret(value, 0, false, null);
        const col = s - ls;
        const pls = value.lastIndexOf('\n', ls - 2) + 1;
        return caret(value, Math.min(pls + col, ls - 1), false, null);
      }
      case 'ArrowDown': {
        if (!opts.multiline) return caret(value, len, false, null);
        const nl = value.indexOf('\n', e);
        if (nl === -1) return caret(value, len, false, null);
        const ls = value.lastIndexOf('\n', e - 1) + 1;
        const col = e - ls;
        const nn = value.indexOf('\n', nl + 1);
        return caret(value, Math.min(nl + 1 + col, nn === -1 ? len : nn), false, null);
      }
      case 'Enter':
        if (opts.multiline) {
          const r = insertAt(value, s, e, '\n', opts.maxLength);
          return { ...r, changed: r.value !== value, type: 'insertLineBreak' };
        }
        return same;
      default: return same;
    }
  }

  // Which element kind is editable. el may be a fake in tests.
  function fieldKind(el) {
    if (!el || el.nodeType !== 1) return null;
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'INPUT') {
      if (!TEXT_TYPES.has(String(el.type || '').toLowerCase())) return null;
      return el.disabled || el.readOnly ? null : 'input';
    }
    if (tag === 'TEXTAREA') return el.disabled || el.readOnly ? null : 'textarea';
    if (el.isContentEditable) return 'contenteditable';
    return null;
  }

  // Ordered insertion strategies for a kind. The first is always the native editing command (keeps undo, fires trusted-ish
  // beforeinput/input that frameworks accept); the second is the framework-safe manual path.
  function chooseStrategy(kind, el) {
    if (kind === 'input' || kind === 'textarea') {
      const t = String((el && el.type) || '').toLowerCase();
      return ['execCommand', NO_SELECTION_TYPES.has(t) ? 'setterAppend' : 'setter'];
    }
    if (kind === 'contenteditable') return ['execCommand', 'range'];
    return [];
  }

  // ---------------- DOM side ----------------
  const doc = () => globalThis.document;
  const fireInput = (el, inputType, data) => {
    let ev;
    try { ev = new InputEvent('input', { bubbles: true, inputType, data: data ?? null }); } catch { ev = new Event('input', { bubbles: true }); }
    el.dispatchEvent(ev);
  };
  const nativeSetter = (el) => {
    try {
      const proto = String(el.tagName).toUpperCase() === 'TEXTAREA' ? globalThis.HTMLTextAreaElement.prototype : globalThis.HTMLInputElement.prototype;
      return Object.getOwnPropertyDescriptor(proto, 'value').set;
    } catch { return null; }
  };
  // Bypasses a framework's per-instance value tracker (React): the prototype setter does not update it, so the
  // following input event is seen as a real change.
  function setValue(el, v) {
    const set = nativeSetter(el);
    if (set) set.call(el, v); else el.value = v;
  }
  const selOf = (el) => {
    try {
      if (typeof el.selectionStart === 'number') return [el.selectionStart, el.selectionEnd];
    } catch { /* email / number */ }
    return [el.value.length, el.value.length];
  };
  const setSel = (el, a, b) => { try { el.setSelectionRange(a, b); } catch { /* not supported on this type */ } };
  const snap = (el, kind) => (kind === 'contenteditable' ? String(el.textContent) : String(el.value));
  const maxLen = (el) => (Number.isInteger(el.maxLength) && el.maxLength >= 0 ? el.maxLength : null);

  function exec(cmd, arg) {
    try { return !!doc().execCommand(cmd, false, arg); } catch { return false; }
  }

  // Deepest focused element in this frame (through open shadow roots). Null when this frame is not the focused one.
  // A focused child-frame element is returned as is (fieldKind() is null for it, so focused() stays null there).
  function deepActive() {
    const d = doc();
    if (!d) return null;
    let focusedDoc = true;
    try { if (typeof d.hasFocus === 'function') focusedDoc = d.hasFocus(); } catch { return null; }
    let a = d.activeElement;
    for (let i = 0; a && a.shadowRoot && a.shadowRoot.activeElement && i < 20; i++) a = a.shadowRoot.activeElement;
    // hasFocus() is false in every frame whenever the Chrome window is not OS-focused. Then only a frame whose
    // activeElement is a real editable (a body-editable iframe included) or a child frame element has a candidate.
    if (!focusedDoc && (!a || !(fieldKind(a) || isFrameEl(a)))) return null;
    return a || null;
  }
  const docHasFocus = () => { try { const d = doc(); return !d || typeof d.hasFocus !== 'function' || d.hasFocus(); } catch { return false; } };
  const isFrameEl = (a) => !!a && /^(IFRAME|FRAME)$/i.test(String(a.tagName || ''));
  // Chrome keeps a stale activeElement in a frame that lost focus while the window is not OS-focused, so several frames
  // can look focused. Each frame notes when an editable last got focus; the SW asks every frame (focusInfo) and sends
  // the command only to the most recent one, tagged args._pick. Works cross-origin: no frame talks to another.
  let lastFocusAt = 0;
  const noteFocus = () => { try { if (fieldKind(deepActive())) lastFocusAt = Date.now(); } catch { /* ignore */ } };
  function focusInfo() {
    let focusedDoc = true;
    try { if (doc() && typeof doc().hasFocus === 'function') focusedDoc = doc().hasFocus(); } catch { /* ignore */ }
    return { editable: !!fieldKind(deepActive()), at: lastFocusAt, docFocus: focusedDoc };
  }
  function focused(pick = true) {
    const a = deepActive();
    if (!pick && !docHasFocus()) return null; // window not OS-focused: wait for the SW to pick one frame

    const kind = fieldKind(a);
    return kind ? { el: a, kind } : null;
  }

  function insertInto(el, kind, raw) {
    let text = String(raw);
    if (kind === 'input') text = text.replace(/\r\n|\r|\n/g, ' ');
    else text = text.replace(/\r\n?/g, '\n');
    if (!text) return { ok: true, info: 'empty' };
    const [first, second] = chooseStrategy(kind, el);
    const before = snap(el, kind);
    if (exec('insertText', text) && snap(el, kind) !== before) return { ok: true, info: first };
    if (kind === 'contenteditable') {
      const sel = globalThis.getSelection && globalThis.getSelection();
      if (!sel || !sel.rangeCount) return { ok: false, error: 'no_focused_field' };
      const range = sel.getRangeAt(0);
      range.deleteContents();
      const parts = text.split('\n');
      let last = null;
      for (let i = parts.length - 1; i >= 0; i--) { // insert back to front so the caret ends after the last part
        if (parts[i]) { last = doc().createTextNode(parts[i]); range.insertNode(last); }
        if (i > 0) { last = doc().createElement('br'); range.insertNode(last); }
      }
      if (last) { range.setStartAfter(last); range.collapse(true); sel.removeAllRanges(); sel.addRange(range); }
      fireInput(el, 'insertText', text);
      return { ok: true, info: second };
    }
    const [s, e] = second === 'setterAppend' ? [el.value.length, el.value.length] : selOf(el);
    const r = insertAt(el.value, s, e, text, maxLen(el));
    if (r.value === el.value) return { ok: true, info: 'unchanged' };
    setValue(el, r.value);
    setSel(el, r.start, r.end);
    fireInput(el, 'insertText', text);
    return { ok: true, info: second };
  }

  function fireKey(el, type, key, extra = {}) {
    const init = { key, code: key, keyCode: KEY_CODES[key], which: KEY_CODES[key], bubbles: true, cancelable: true, composed: true, ...extra };
    let ev;
    try { ev = new KeyboardEvent(type, init); } catch { ev = new Event(type, { bubbles: true, cancelable: true }); }
    return el.dispatchEvent(ev); // false when a handler called preventDefault
  }

  function tabbables(el) {
    const root = (el.getRootNode && el.getRootNode()) || doc();
    const q = root.querySelectorAll ? root : doc();
    const list = Array.from(q.querySelectorAll('a[href],button,input,select,textarea,summary,[tabindex],[contenteditable=""],[contenteditable="true"]'));
    return list.filter((n) => !n.disabled && n.tabIndex >= 0 && n.type !== 'hidden' && (n.offsetWidth || n.offsetHeight || n.getClientRects().length));
  }
  function moveFocus(el, dir) {
    const list = tabbables(el);
    if (!list.length) return false;
    const i = list.indexOf(el);
    const n = list[(i + dir + list.length) % list.length] || list[0];
    if (n === el) return false;
    n.focus();
    return true;
  }

  function contentEditableNav(key) {
    const sel = globalThis.getSelection && globalThis.getSelection();
    if (!sel || typeof sel.modify !== 'function') return false;
    const dir = key === 'ArrowLeft' || key === 'ArrowUp' ? 'backward' : 'forward';
    const unit = key === 'ArrowLeft' || key === 'ArrowRight' ? 'character' : 'line';
    sel.modify('move', dir, unit);
    return true;
  }

  // One press of a special key. Returns {ok, error?}.
  function pressOnce(el, kind, key) {
    const k = key === 'ShiftTab' ? 'Tab' : key;
    const extra = key === 'ShiftTab' ? { shiftKey: true } : {};
    const proceed = fireKey(el, 'keydown', k, extra);
    const result = proceed ? defaultAction(el, kind, key) : { ok: true };
    fireKey(el, 'keyup', k, extra);
    return result;
  }

  function defaultAction(el, kind, key) {
    const multiline = kind !== 'input';
    switch (key) {
      case 'Tab': moveFocus(el, 1); return { ok: true };
      case 'ShiftTab': moveFocus(el, -1); return { ok: true };
      case 'Escape': return { ok: true };
      case 'Enter': {
        if (kind === 'input') {
          const f = el.form;
          if (f) { if (typeof f.requestSubmit === 'function') f.requestSubmit(); else f.submit(); }
          return { ok: true, info: f ? 'submit' : 'noform' };
        }
        if (kind === 'textarea') return insertInto(el, kind, '\n');
        if (!exec('insertParagraph') && !exec('insertLineBreak')) return insertInto(el, kind, '\n');
        return { ok: true };
      }
      case 'Backspace':
      case 'Delete': {
        const before = snap(el, kind);
        if (exec(key === 'Backspace' ? 'delete' : 'forwardDelete') && snap(el, kind) !== before) return { ok: true };
        if (kind === 'contenteditable') return { ok: true, info: 'nochange' };
        const [s, e] = selOf(el);
        const r = computeEdit(el.value, s, e, key, { multiline });
        if (!r.changed) return { ok: true, info: 'nochange' };
        setValue(el, r.value);
        setSel(el, r.start, r.end);
        fireInput(el, r.type, null);
        return { ok: true };
      }
      default: { // arrows
        if (kind === 'contenteditable') { contentEditableNav(key); return { ok: true }; }
        const [s, e] = selOf(el);
        const r = computeEdit(el.value, s, e, key, { multiline });
        setSel(el, r.start, r.end);
        return { ok: true };
      }
    }
  }

  // ---------------- command handler ----------------
  function handle(action, args) {
    const f = focused(args._pick === true);
    if (!f) return PR.SKIP; // not our frame (or nothing editable focused): stay silent, the SW answers no_focused_field
    const { el, kind } = f;
    if (action === 'key.text') return insertInto(el, kind, args.text);
    if (action === 'key.special') {
      const n = Number.isInteger(args.count) && args.count >= 1 ? Math.min(args.count, 50) : 1;
      let last = { ok: true };
      for (let i = 0; i < n; i++) {
        if (!focused(true) || focused(true).el !== el) break; // Tab moved the focus away
        last = pressOnce(el, kind, args.key);
        if (!last.ok) break;
        if (args.key === 'Tab' || args.key === 'ShiftTab' || (args.key === 'Enter' && kind === 'input')) break; // not repeatable
      }
      return last;
    }
    return { ok: false, error: 'unsupported', info: action };
  }
  PR.register('key', handle);

  // ---------------- state for the phone ----------------
  function fieldState() {
    const a = deepActive();
    const kind = fieldKind(a);
    if (kind) return { focusEditable: true, fieldType: kind === 'input' ? String(a.type || 'text').toLowerCase() : kind };
    if (PR.isTop && isFrameEl(a)) return { focusEditable: true, fieldType: 'frame' }; // optimistic: the child frame decides
    return { focusEditable: false, fieldType: '' };
  }
  PR.registerState(fieldState);
  const poke = () => { try { PR.requestPush(); } catch { /* ignore */ } };
  try {
    const d = doc();
    if (d && d.addEventListener) {
      d.addEventListener('focusin', noteFocus, true);
      d.addEventListener('focusin', poke, true);
      d.addEventListener('focusout', poke, true);
    }
    if (globalThis.addEventListener) {
      globalThis.addEventListener('focus', noteFocus);
      globalThis.addEventListener('focus', poke);
      globalThis.addEventListener('blur', poke);
    }
  } catch { /* ignore */ }

  PR.keyboard = { insertAt, computeEdit, fieldKind, chooseStrategy, prevBoundary, nextBoundary, deepActive, focused, focusInfo, fieldState, handle };
})();
