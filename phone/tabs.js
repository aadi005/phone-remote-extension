// Phone Tabs tab (T18): tab list of the laptop's window, prev/next, and page zoom. Registered via registerTab.
import { registerTab, sendCmd, haptic, onConnection, isConnected } from './app.js';
import { fmtZoom, parseTabList, createRefresher } from './tabs-view.js';

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

registerTab({
  id: 'tabs', label: 'Tabs', icon: '▤',
  mount(root) {
    const btn = (label, cls, fn) => {
      const b = el('button', `btn ${cls}`, label);
      b.type = 'button';
      b.addEventListener('click', () => { haptic(); fn(); });
      return b;
    };
    const row = (...c) => { const r = el('div', 'mrow'); r.append(...c); return r; };

    const zoomLabel = el('span', 'tzoom', '100%');
    const list = el('ul', 'tlist');
    const note = el('p', 'msub', '');
    const load = async () => {
      note.textContent = 'Loading…';
      const ack = await sendCmd('tab.list');
      if (!ack?.ok) { note.textContent = 'Could not load tabs.'; return; }
      const { tabs, zoom } = parseTabList(ack.info);
      zoomLabel.textContent = fmtZoom(zoom);
      note.textContent = tabs.length ? '' : 'No tabs found.';
      list.replaceChildren(...tabs.map((t) => {
        const li = el('li');
        const b = el('button', `titem${t.active ? ' active' : ''}`);
        b.type = 'button';
        if (t.active) b.setAttribute('aria-current', 'true');
        b.append(el('span', 'ttitle', t.title), el('span', 'tmark', t.audible ? '🔊' : ''));
        b.addEventListener('click', async () => {
          haptic();
          if ((await sendCmd('tab.activate', { id: t.id }))?.ok) refresh();
        });
        li.append(b);
        return li;
      }));
    };
    const refresh = createRefresher(load); // a request during a load queues one more run
    const step = async (action) => { if ((await sendCmd(action))?.ok) refresh(); };
    const zoom = async (action, args) => {
      const ack = await sendCmd(action, args);
      if (ack?.ok && Number.isFinite(ack.info?.zoom)) zoomLabel.textContent = fmtZoom(ack.info.zoom);
    };

    root.append(
      row(btn('◀ Prev tab', '', () => step('tab.prev')), btn('Next tab ▶', '', () => step('tab.next'))),
      row(btn('Zoom −', '', () => zoom('zoom.out')), btn('Reset', 'tzreset', () => zoom('zoom.reset')),
        btn('Zoom +', '', () => zoom('zoom.in'))),
      el('p', 'msub', 'Page zoom'), row(zoomLabel),
      row(btn('⟳ Refresh tabs', '', refresh)),
      note, list,
    );
    refresh();
    // The laptop's tabs change while the phone sleeps or the link drops: reload when the page is shown again and
    // when the session (re)connects (state pushes only arrive on an open session).
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && isConnected() && !root.hidden) refresh(); });
    let wasConnected = true;
    onConnection((on) => { if (on && !wasConnected && !root.hidden) refresh(); wasConnected = on; });
  },
});
