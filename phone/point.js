// Phone Point tab: a D-pad that moves a highlight ring over the laptop page's clickable items, plus OK to click.
import { registerTab, sendCmd, haptic } from './app.js';
import { pointLabel } from './point-logic.js';

let send = async () => {};

registerTab({
  id: 'point', label: 'Point', icon: '✛',
  enter: () => send('point.show'),
  leave: () => send('point.clear'), // no ring left on the laptop page
  mount(root) {
    const note = document.createElement('p');
    note.className = 'msub pnote';
    send = async (action, args) => {
      const ack = await sendCmd(action, args); // failures are toasted by sendCmd
      note.textContent = ack?.ok ? pointLabel(ack.info) : '';
    };
    const btn = (text, cls, action, args, name) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `btn ${cls}`;
      b.textContent = text;
      if (name) b.setAttribute('aria-label', name);
      b.addEventListener('click', () => { haptic(); send(action, args); });
      return b;
    };
    const arrow = (text, dir) => btn(text, `p${dir}`, 'point.move', { dir }, dir);
    const pad = document.createElement('div');
    pad.className = 'pdpad';
    pad.append(arrow('▲', 'up'), arrow('◀', 'left'), btn('OK', 'primary pok', 'point.click'), arrow('▶', 'right'), arrow('▼', 'down'));
    const row = document.createElement('div');
    row.className = 'mrow';
    row.append(btn('Show', '', 'point.show'), btn('Clear', '', 'point.clear'));
    root.append(note, pad, row);
  },
});
