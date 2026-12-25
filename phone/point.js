// Phone Point tab: browser back/forward/reload, a D-pad that moves a highlight ring over the laptop page's clickable items, plus OK
// to click, and the agent (agent-view.js).
import { registerTab, sendCmd, haptic } from './app.js';
import { pointLabel } from './point-logic.js';
import { mountAgent } from './agent-view.js';

let send = async () => {};
let shown = false; // no ring redraw once the tab was left
let agent = null;

registerTab({
  id: 'point', label: 'Point', icon: '✛',
  enter: () => { shown = true; send('point.show'); },
  leave: () => { shown = false; agent?.leave(); send('point.clear'); }, // no ring left on the laptop page
  mount(root) {
    const note = document.createElement('p');
    note.className = 'msub pnote';
    send = async (action, args, quiet) => {
      const ack = await sendCmd(action, args, quiet); // failures are toasted by sendCmd
      note.textContent = ack?.ok ? pointLabel(ack.info) : '';
      if (ack?.ok && action.startsWith('nav.') && shown) await redraw(); // ring the new page
    };
    // Automatic ring redraw: point.show keeps the selection. A New Tab or other restricted page stays silent.
    const redraw = () => send('point.show', undefined, 'restricted_page');
    const btn = (text, cls, action, args, name) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `btn ${cls}`;
      b.textContent = text;
      if (name) b.setAttribute('aria-label', name);
      b.addEventListener('click', () => { haptic(); send(action, args); });
      return b;
    };
    const nav = document.createElement('div');
    nav.className = 'pnav';
    nav.append(...[['←', 'back', 'Back'], ['→', 'forward', 'Forward'], ['↻', 'reload', 'Reload']]
      .map(([text, to, name]) => btn(text, 'pnavbtn', `nav.${to}`, {}, name)));
    const arrow = (text, dir) => btn(text, `p${dir}`, 'point.move', { dir }, dir);
    const pad = document.createElement('div');
    pad.className = 'pdpad';
    pad.append(arrow('▲', 'up'), arrow('◀', 'left'), btn('OK', 'primary pok', 'point.click'), arrow('▶', 'right'), arrow('▼', 'down'));
    const row = document.createElement('div');
    row.className = 'mrow';
    row.append(btn('Show', '', 'point.show'), btn('Clear', '', 'point.clear'));
    root.append(nav);
    agent = mountAgent(root, () => { if (shown) redraw(); }, [note, pad, row]); // the goal box sits above the D-pad
  },
});
