// Point agent UI (docs/AGENT.md): goal box, step cards, Stop, Confirm sheet. Wire and page text: textContent only.
import { sendAgent, agentStop, agentConfirm, haptic, onConnection } from './app.js';
import { createMic, NOTHING } from './mic.js';
import { stepText, agentErrorText } from './point-logic.js';
import { MIC_SETTLE_MS } from './voice-logic.js';

const CONFIRM_MS = 25_000; // closes before the extension's 30 s, as a Cancel
const ARM_MS = 600; // a tap aimed at what was under the sheet must not confirm
const MAX_CARDS = 160;
const NO_REDRAW = ['disconnected', 'restricted_page', 'needs_permission']; // a redraw would only fail again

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

// onEnd() runs after each run; middle: nodes between the goal box and the cards. -> {leave()}: call it when the tab is left.
export function mountAgent(root, onEnd, middle = []) {
  let run = null; // {id, ended} while a goal is running
  let ask = null; // {n, ready, until, timer, arm} while the confirm sheet is open
  let call = ''; // arguments of the last tool call, for its result card
  let listening = false;

  const input = el('textarea', 'ktext vtext');
  Object.assign(input, { maxLength: 500, rows: 2 });
  input.placeholder = 'Say or type a goal';
  input.setAttribute('aria-label', 'Agent goal');
  const status = el('p', 'msub', ''), cards = el('ul', 'acards');
  cards.setAttribute('aria-live', 'polite');

  const sheet = el('div', 'asheet'), box = el('div', 'abox'), question = el('p', 'aask', '');
  question.id = 'aask';
  for (const [k, v] of [['role', 'alertdialog'], ['aria-labelledby', question.id]]) sheet.setAttribute(k, v);
  function closeSheet() {
    if (ask) { clearTimeout(ask.timer); clearTimeout(ask.arm); }
    ask = null;
    sheet.hidden = true;
  }
  function answer(yes) {
    if (!ask || !run || (yes && Date.now() < ask.ready)) return;
    const { n, until } = ask;
    closeSheet();
    if (yes && Date.now() >= until) return; // the phone slept past the timer: too late to say yes
    agentConfirm(run.id, n, yes);
  }
  const row = el('div', 'mrow');
  const cancel = button('', 'Cancel', () => answer(false)), confirm = button('primary', 'Confirm', () => answer(true));
  row.append(cancel, confirm);
  const halt = () => { answer(false); if (run) agentStop(run.id); };
  box.append(question, row, button('alink', 'Stop run', halt));
  sheet.append(box);
  sheet.hidden = true;

  function card(kind, text) {
    const view = root.parentElement; // the scrolling panel area: follow new cards only for a user already at the end
    const follow = !view || view.scrollHeight - view.scrollTop - view.clientHeight < 80;
    const li = el('li', `acard a${kind}`, text);
    cards.append(li);
    while (cards.children.length > MAX_CARDS) cards.firstChild.remove();
    if (follow) li.scrollIntoView?.({ block: 'nearest' });
  }
  function onStep(step) {
    if (step.kind === 'final' || step.kind === 'error') run.ended = true;
    if (step.kind === 'result' || run.ended) closeSheet();
    if (step.kind === 'call') call = step.text;
    const text = stepText(step, call);
    if (text) card(step.kind === 'result' && step.ok !== true ? 'error' : step.kind, text);
    if (step.kind === 'confirm') {
      closeSheet();
      question.textContent = step.text;
      sheet.hidden = false;
      confirm.disabled = true;
      const arm = setTimeout(() => { confirm.disabled = false; }, ARM_MS);
      ask = { n: step.n, ready: Date.now() + ARM_MS, until: Date.now() + CONFIRM_MS, timer: setTimeout(() => answer(false), CONFIRM_MS), arm };
      cancel.focus?.();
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
    if (!NO_REDRAW.includes(res.error)) onEnd();
  }

  const speech = createMic({
    onLog: () => {},
    onWait: (message) => {
      status.textContent = message;
      setTimeout(() => { if (status.textContent === message) status.textContent = ''; }, MIC_SETTLE_MS);
    },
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
  const stop = button('astop', 'Stop', halt);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(input.value); }
  });
  onConnection((on) => { if (!on) speech.cancel(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) speech.cancel(); });

  const actions = el('div', 'mrow aact');
  actions.append(send, stop);
  root.append(input, ...(speech.supported ? [mic] : []), actions, ...middle, status, cards);
  (document.getElementById('remote') ?? root).append(sheet); // outside the panel: a confirm shows on every tab
  sync();
  return { leave: () => speech.cancel() };
}
