// Point agent UI (docs/AGENT.md): goal box + mic -> sendAgent, live step cards, Stop, and the Confirm/Cancel sheet.
// Everything from the wire or the page is shown with textContent only.
import { sendAgent, agentStop, agentConfirm, haptic, onConnection } from './app.js';
import { createMic, NOTHING } from './mic.js';
import { stepText, agentErrorText } from './point-logic.js';

const CONFIRM_MS = 25_000; // closes before the extension's 30 s, as a Cancel
const MAX_CARDS = 64;

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
function button(cls, text, onClick) {
  const b = el('button', `btn ${cls}`, text);
  b.type = 'button';
  b.addEventListener('click', () => { haptic(); onClick(); });
  return b;
}

// onEnd() runs after each run. -> {leave()}: call it when the tab is left.
export function mountAgent(root, onEnd) {
  let run = null; // {id, ended} while a goal is running
  let ask = null; // {n, until, timer} while the confirm sheet is open
  let listening = false;

  const input = el('textarea', 'ktext vtext');
  input.maxLength = 500;
  input.rows = 2;
  input.placeholder = 'Say or type a goal';
  input.setAttribute('aria-label', 'Agent goal');
  const status = el('p', 'msub', '');
  const cards = el('ul', 'acards');
  cards.setAttribute('aria-live', 'polite');

  const sheet = el('div', 'asheet');
  sheet.setAttribute('role', 'alertdialog');
  const question = el('p', 'aask', '');
  const box = el('div', 'abox');
  function closeSheet() {
    if (ask) clearTimeout(ask.timer);
    ask = null;
    sheet.hidden = true;
  }
  function answer(yes) {
    if (!ask || !run) return;
    const { n, until } = ask;
    closeSheet();
    if (yes && Date.now() >= until) return; // the phone slept past the timer: too late to say yes
    agentConfirm(run.id, n, yes);
  }
  const row = el('div', 'mrow');
  row.append(button('', 'Cancel', () => answer(false)), button('primary', 'Confirm', () => answer(true)));
  box.append(question, row);
  sheet.append(box);
  sheet.hidden = true;

  function card(kind, text) {
    const li = el('li', `acard a${kind}`, text);
    cards.append(li);
    while (cards.children.length > MAX_CARDS) cards.firstChild.remove();
    li.scrollIntoView?.({ block: 'nearest' });
  }
  function onStep(step) {
    if (step.kind === 'final' || step.kind === 'error') run.ended = true;
    if (step.kind === 'result' || run.ended) closeSheet();
    const text = stepText(step);
    if (text) card(step.kind === 'result' && step.ok !== true ? 'error' : step.kind, text);
    if (step.kind === 'confirm') {
      closeSheet();
      question.textContent = step.text;
      sheet.hidden = false;
      ask = { n: step.n, until: Date.now() + CONFIRM_MS, timer: setTimeout(() => answer(false), CONFIRM_MS) };
    }
  }

  const sync = () => {
    input.disabled = Boolean(run) || listening;
    send.disabled = Boolean(run) || listening;
    mic.disabled = Boolean(run);
    mic.textContent = listening ? '■ Stop listening' : '🎤 Speak a goal';
    stop.hidden = !run;
  };

  async function submit(raw) {
    raw = String(raw).trim();
    if (!raw || run) return;
    cards.replaceChildren();
    status.textContent = 'Working…';
    const mine = (run = { id: null, ended: false });
    const reply = sendAgent(raw, { onStep });
    mine.id = reply.id;
    sync();
    const res = await reply;
    closeSheet();
    run = null;
    status.textContent = '';
    // A run refused before it started (busy, no key, restricted page...) sends no final or error step.
    if (!mine.ended) card(res.ok ? 'final' : 'error', res.ok ? res.reply ?? 'Done.' : agentErrorText(res.error));
    if (res.ok) input.value = '';
    sync();
    if (res.error !== 'disconnected') onEnd();
  }

  const speech = createMic({
    onLog: () => {},
    onWait: (message) => { status.textContent = message; },
    onListen: () => {
      if (run) return false;
      listening = true;
      status.textContent = 'Listening…';
      return true;
    },
    onStart: () => sync(),
    onText: (text) => { input.value = text.slice(0, 500); },
    onFinishing: () => { status.textContent = 'Finishing…'; },
    onFinal: (text) => {
      listening = false;
      status.textContent = text ? '' : NOTHING;
      if (text) input.value = text.slice(0, 500);
      sync();
      if (text) submit(input.value);
    },
    onError: (message) => { listening = false; status.textContent = message; sync(); },
    onCancel: () => { listening = false; status.textContent = ''; sync(); },
  });

  const mic = button('vmic', '', () => (listening ? speech.stop() : speech.start()));
  const send = button('primary', 'Send', () => submit(input.value));
  const stop = button('astop', 'Stop', () => { if (run) { closeSheet(); agentStop(run.id); } });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(input.value); }
  });
  onConnection((on) => { if (!on) speech.cancel(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) speech.cancel(); });

  const actions = el('div', 'mrow');
  actions.append(send, stop);
  root.append(input, ...(speech.supported ? [mic] : []), actions, status, cards, sheet);
  sync();
  return { leave: () => speech.cancel() };
}
