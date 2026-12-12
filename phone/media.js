// Phone Media tab (PLAN 7): now-playing card plus big transport controls. Registered via registerTab.
import { registerTab, sendCmd, onState, haptic } from './app.js';
import { fmtTime, progressPct, fmtRate, controls, estimateTime, skipLabel } from './media-view.js';

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

registerTab({
  id: 'media', label: 'Media', icon: '▶',
  mount(root) {
    const ui = {};
    const btns = [];
    const button = (key, label, cls, action, args) => {
      const b = el('button', `btn mbtn ${cls ?? ''}`, label);
      b.type = 'button';
      b.dataset.key = key;
      b.addEventListener('click', () => { haptic(); sendCmd(action, args); });
      ui[key] = b;
      btns.push(b);
      return b;
    };
    const row = (...children) => { const r = el('div', 'mrow'); r.append(...children); return r; };

    const card = el('section', 'mcard');
    ui.title = el('h2', 'mtitle', 'Nothing playing');
    ui.sub = el('p', 'msub', '');
    const bar = el('div', 'mbar');
    ui.fill = el('div', 'mfill');
    bar.append(ui.fill);
    ui.times = el('div', 'mtimes');
    ui.cur = el('span', '', '0:00');
    ui.dur = el('span', '', '0:00');
    ui.times.append(ui.cur, ui.dur);
    card.append(ui.title, ui.sub, bar, ui.times);

    const play = button('toggle', '⏯  Play / Pause', 'primary mbig', 'media.toggle');
    root.append(
      card, play,
      row(button('back', '⏪ 10 s', '', 'media.seekBy', { seconds: -10 }), button('fwd', '10 s ⏩', '', 'media.seekBy', { seconds: 10 })),
      row(button('prev', '⏮ Prev', '', 'media.prev'), button('next', 'Next ⏭', '', 'media.next')),
      row(button('volDown', 'Vol −', '', 'media.volumeBy', { delta: -0.1 }), button('mute', 'Mute', '', 'media.muteToggle'),
        button('volUp', 'Vol +', '', 'media.volumeBy', { delta: 0.1 })),
      row(button('rateDown', 'Speed −', '', 'media.rateBy', { dir: -1 }), button('rate', '1x', 'mrate', 'media.rateSet', { rate: 1 }),
        button('rateUp', 'Speed +', '', 'media.rateBy', { dir: 1 })),
      row(button('skipAd', 'Skip ad', 'mskip', 'media.skipAd'), button('full', 'Fullscreen', '', 'media.fullscreen')),
    );
    ui.vol = el('p', 'msub', '');
    ui.note = el('p', 'msub', '');
    root.append(ui.vol, ui.note);

    let st = null;
    let at = 0;
    const render = () => {
      const c = controls(st);
      const has = !!st?.hasMedia;
      ui.title.textContent = has ? (st.title || st.tabTitle || 'Playing') : 'Nothing playing';
      ui.sub.textContent = has ? [st.artist, st.site && st.site !== 'generic' ? st.site : ''].filter(Boolean).join(' · ') : (st?.tabTitle ?? '');
      const t = estimateTime(st, at, Date.now());
      ui.fill.style.width = `${progressPct(t, st?.duration)}%`;
      ui.cur.textContent = fmtTime(t);
      ui.dur.textContent = st?.live ? 'LIVE' : fmtTime(st?.duration);
      ui.toggle.textContent = st?.playing ? '⏸  Pause' : '▶  Play';
      ui.mute.textContent = st?.muted ? 'Unmute' : 'Mute';
      ui.rate.textContent = fmtRate(st?.rate);
      ui.vol.textContent = has ? `Volume ${Math.round((st.volume ?? 1) * 100)}%${st.muted ? ' (muted)' : ''}` : '';
      ui.note.textContent = st?.needsPermission ? 'The laptop tab is not enabled yet: click "Enable on this site" in the extension popup.'
        : st?.restricted ? "This laptop page can't be controlled." : '';
      const on = { toggle: c.transport, back: c.seek, fwd: c.seek, prev: c.prev, next: c.next, volDown: c.volume, volUp: c.volume,
        mute: c.volume, rateDown: c.rate, rateUp: c.rate, rate: c.rate, skipAd: c.skipAd, full: c.fullscreen };
      for (const b of btns) b.disabled = !on[b.dataset.key];
      ui.skipAd.textContent = skipLabel(st);
      ui.skipAd.classList.toggle('highlight', c.skipAd);
    };
    render();
    onState((s) => { st = s; at = Date.now(); render(); });
    setInterval(() => { if (st?.playing && !root.hidden) render(); }, 500);
  },
});
