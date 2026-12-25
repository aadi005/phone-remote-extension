// Side panel: the agent's full reasoning chain, fed by the SW over the 'agent-panel' port.
// Page and model text is only ever set with textContent.
import { pendingConfirm, confirmMessage, toMarkdown, seconds } from './format.js';

const ARM_MS = 600; // a click aimed at what was there before must not confirm
const MAX_RUNS = 5;
const $ = (id) => document.getElementById(id);
const runs = new Map(); // key -> {run, node}
let port = null;

const el = (tag, className, text = '') => Object.assign(document.createElement(tag), { className, textContent: text });
const button = (text, className, onClick) => {
  const b = el('button', className, text);
  b.type = 'button';
  b.addEventListener('click', () => onClick(b));
  return b;
};
const LABEL = { model: 'Model', call: 'Tool call', result: 'Result', confirm: 'Confirm', final: 'Final reply', error: 'Error' };

function stepNode(s) {
  const node = el('div', 'step');
  node.dataset.kind = s.kind;
  node.append(el('div', 'label', `${s.n}. ${LABEL[s.kind] ?? s.kind}${s.tool ? `: ${s.tool}` : ''}`));
  const data = s.kind === 'result' ? s.result : s.args; // call and confirm carry args
  if (data !== undefined && data !== null) {
    if (s.kind === 'confirm') node.append(el('div', 'body', s.text));
    node.append(el('pre', 'body', JSON.stringify(data, null, 2)));
  } else node.append(el('div', 'body', s.text));
  return node;
}

function confirmNode(run, step, armAt) {
  const box = el('div', 'confirm');
  const answer = (ok) => () => {
    for (const b of box.children) b.disabled = true;
    try { port.postMessage(confirmMessage(run, step, ok)); } catch { /* SW restarting: the run is gone */ }
  };
  box.append(button('Confirm', 'primary', answer(true)), button('Cancel', 'danger', answer(false)));
  const wait = armAt - Date.now();
  if (wait > 0) {
    for (const b of box.children) b.disabled = true;
    setTimeout(() => { for (const b of box.children) b.disabled = false; }, wait);
  }
  return box;
}

async function copy(run, b) {
  try {
    const { voice } = await chrome.storage.local.get('voice'); // read only to remove the keys from the log
    await navigator.clipboard.writeText(toMarkdown(run, [voice?.geminiKey, voice?.openrouterKey]));
    b.textContent = 'Copied';
  } catch { b.textContent = 'Copy failed'; }
  setTimeout(() => { b.textContent = 'Copy run as Markdown'; }, 1500);
}

function render(run) {
  const entry = runs.get(run.key);
  const node = el('section', 'run');
  const meta = [run.provider, run.model, new Date(run.startedAt).toLocaleTimeString(), `${run.steps.length} steps`,
    run.done ? seconds(run.ms) : 'running'];
  node.append(el('h2', '', run.goal), el('div', 'note', meta.join(' · ')), button('Copy run as Markdown', '', (b) => copy(run, b)),
    ...run.steps.map(stepNode));
  if (run.done && !run.ok && run.steps.at(-1)?.kind !== 'error') node.append(el('div', 'body', `Error: ${run.error}`));
  const step = pendingConfirm(run);
  // A re-render of the same waiting step keeps its arm time.
  const armed = step && (entry?.armed?.n === step.n ? entry.armed : { n: step.n, at: Date.now() + ARM_MS });
  const confirm = step && confirmNode(run, step, armed.at);
  if (confirm) node.append(confirm);
  if (entry) entry.node.replaceWith(node); else $('runs').prepend(node); // newest run first
  runs.set(run.key, { run, node, armed });
  while (runs.size > MAX_RUNS) { const [key, old] = runs.entries().next().value; old.node.remove(); runs.delete(key); }
  $('empty').hidden = true;
  confirm?.scrollIntoView({ block: 'nearest' });
}

// The SW can be stopped while the panel is open: reconnect, and keep the runs already shown.
function connect() {
  port = chrome.runtime.connect({ name: 'agent-panel' });
  port.onMessage.addListener((m) => {
    if (m?.kind === 'runs') m.runs.forEach(render);
    else if (m?.kind === 'run') render(m.run);
    else if (m?.kind === 'step') {
      const entry = runs.get(m.key);
      if (entry) { entry.run.steps.push(m.step); render(entry.run); }
    } else if (m?.kind === 'confirmed') {
      const entry = runs.get(m.key);
      if (entry) { entry.run.answered = m.n; render(entry.run); }
    }
  });
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    for (const box of document.querySelectorAll('.confirm')) box.remove(); // nobody is waiting for an answer
    setTimeout(() => { try { connect(); } catch { /* extension reloaded */ } }, 500);
  });
}
connect();
