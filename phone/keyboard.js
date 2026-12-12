// Phone Keyboard tab (PLAN 7): "Send" mode (type, then send) and "Live" mode (mirrored as you type via textdiff).
import { registerTab, sendCmd, onState, haptic } from './app.js';
import { plan, chunkText } from './textdiff.js';

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

// What is left in the textarea after `sent` went out: edits typed while sending are kept.
export const afterSend = (current, sent) => (current.startsWith(sent) ? current.slice(sent.length) : current);

// Sends text in chunks through send(part) -> ack. Stops at the first failed chunk.
// -> {ok, delivered} where delivered is the leading part of text that was acknowledged.
export async function sendChunks(text, send, chunk = chunkText) {
  let delivered = '';
  for (const part of chunk(text)) {
    const ack = await send(part);
    if (!ack?.ok) return { ok: false, delivered };
    delivered += part;
  }
  return { ok: true, delivered };
}

// Summary shown after a partial failure of "Send": what already reached the laptop was removed from the box.
export function failureNote(deliveredLen, enterFailed) {
  if (enterFailed) return 'The text was sent but Enter failed. Press Enter to retry; the text was removed from the box.';
  return deliveredLen > 0
    ? `Sent the first ${deliveredLen} characters, then failed. The rest is still in the box; Send again to retry it.`
    : 'Nothing was sent. Your text is still in the box.';
}

export function fieldStatus(st) {
  if (!st || st.restricted || st.needsPermission) return { on: false, text: "Can't type into this laptop page." };
  if (st.focusEditable) {
    const t = st.fieldType;
    return { on: true, text: `Typing into: ${t === 'password' ? 'password field' : t === 'frame' ? 'embedded frame' : t || 'text field'}` };
  }
  return { on: false, text: 'No text field focused. Click one on the laptop.' };
}

registerTab({
  id: 'keyboard', label: 'Keyboard', icon: '⌨',
  mount(root) {
    let mode = 'send';
    let sent = '';        // what the laptop field is believed to contain from this tab's typing (live mode)
    let pumping = null;

    const status = el('p', 'kstatus', 'No text field focused. Click one on the laptop.');
    const modes = el('div', 'mrow kmodes');
    const bSend = el('button', 'btn kmode', 'Send');
    const bLive = el('button', 'btn kmode', 'Live');
    for (const b of [bSend, bLive]) { b.type = 'button'; modes.append(b); }
    const ta = el('textarea', 'ktext');
    ta.rows = 4;
    ta.setAttribute('autocomplete', 'on');
    ta.setAttribute('autocapitalize', 'sentences');
    ta.setAttribute('spellcheck', 'true');
    const hint = el('p', 'msub', '');
    const sendRow = el('div', 'mrow ksend');
    const bSendText = el('button', 'btn primary', 'Send');
    const bSendEnter = el('button', 'btn', 'Send + Enter');
    for (const b of [bSendText, bSendEnter]) { b.type = 'button'; sendRow.append(b); }
    const keys = el('div', 'kkeys');

    const press = (key, count = 1) => sendCmd('key.special', { key, count });
    const specials = [
      ['Esc', 'Escape'], ['Tab', 'Tab'], ['⇧Tab', 'ShiftTab'], ['Del', 'Delete'],
      ['◀', 'ArrowLeft'], ['▲', 'ArrowUp'], ['▼', 'ArrowDown'], ['▶', 'ArrowRight'],
    ];
    const enterBtn = el('button', 'btn primary kkey kenter', 'Enter ⏎');
    const backBtn = el('button', 'btn kkey kback', '⌫');
    for (const b of [enterBtn, backBtn]) b.type = 'button';
    keys.append(enterBtn, backBtn);
    const keyBtns = [enterBtn, backBtn];
    for (const [label, key] of specials) {
      const b = el('button', 'btn kkey', label);
      b.type = 'button';
      b.addEventListener('click', () => { haptic(); press(key); });
      keys.append(b);
      keyBtns.push(b);
    }

    // ---- Send mode ----
    const sendNote = el('p', 'msub ksendnote', '');
    sendNote.setAttribute('role', 'status');
    let sending = false;
    const setSending = (v) => { sending = v; bSendText.disabled = v; bSendEnter.disabled = v; };
    const doSend = async (andEnter) => {
      if (sending) return; // double tap: the first send is still in flight
      const text = ta.value;
      haptic();
      setSending(true);
      sendNote.textContent = '';
      try {
        const r = text ? await sendChunks(text, (part) => sendCmd('key.text', { text: part })) : { ok: true, delivered: '' };
        // Whatever was delivered leaves the box even when a later step failed, so a resend cannot type it twice.
        if (r.delivered) ta.value = afterSend(ta.value, r.delivered);
        if (!r.ok) { sendNote.textContent = failureNote(r.delivered.length, false); return; }
        if (andEnter && !(await press('Enter'))?.ok) { sendNote.textContent = failureNote(r.delivered.length, true); }
      } finally { setSending(false); }
    };
    bSendText.addEventListener('click', () => doSend(false));
    bSendEnter.addEventListener('click', () => doSend(true));

    // ---- Live mode ----
    const pump = () => {
      if (pumping) return pumping;
      pumping = (async () => {
        try {
          while (mode === 'live' && sent !== ta.value) {
            const target = ta.value;
            const ops = plan(sent, target);
            let failed = false;
            for (const op of ops) {
              const ack = await sendCmd(op.action, op.args);
              if (!ack?.ok) { failed = true; break; }
            }
            sent = target; // on failure too: do not replay stale edits into a field that has changed
            if (failed) break;
          }
        } finally { pumping = null; }
      })();
      return pumping;
    };
    ta.addEventListener('input', () => { if (mode === 'live') pump(); });
    const resetMirror = () => { ta.value = ''; sent = ''; };

    enterBtn.addEventListener('click', async () => {
      haptic();
      if (mode === 'live') { await pump(); const ack = await press('Enter'); if (ack?.ok) resetMirror(); return; }
      if (ta.value) { doSend(true); return; }
      press('Enter');
    });
    backBtn.addEventListener('click', () => {
      haptic();
      if (mode === 'live' && ta.value) { // edit the mirror; the diff deletes remotely
        const end = ta.selectionEnd ?? ta.value.length;
        const start = ta.selectionStart === end ? Array.from(ta.value.slice(0, end)).slice(0, -1).join('').length : ta.selectionStart;
        ta.setRangeText('', start, end, 'end');
        pump();
      } else if (mode === 'send' && ta.value) {
        ta.value = Array.from(ta.value).slice(0, -1).join('');
      } else press('Backspace');
    });

    const setMode = (m) => {
      mode = m;
      bSend.classList.toggle('on', m === 'send');
      bLive.classList.toggle('on', m === 'live');
      bSend.setAttribute('aria-pressed', String(m === 'send'));
      bLive.setAttribute('aria-pressed', String(m === 'live'));
      sendRow.hidden = m !== 'send';
      hint.textContent = m === 'live' ? 'Live: every change is mirrored to the laptop field as you type.'
        : 'Type here, then press Send. Nothing is sent until you do.';
      ta.placeholder = m === 'live' ? 'Type to mirror live…' : 'Type a message…';
      if (m === 'live') { sent = ''; ta.value = ''; }
    };
    bSend.addEventListener('click', () => setMode('send'));
    bLive.addEventListener('click', () => setMode('live'));

    root.append(status, modes, ta, hint, sendRow, sendNote, keys);
    setMode('send');

    onState((s) => {
      const f = fieldStatus(s);
      status.textContent = f.text;
      status.classList.toggle('on', f.on);
    });
  },
});
