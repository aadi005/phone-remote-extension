// Spotify MAIN-world media hook (PLAN 6, T14). Spotify plays through an <audio>/<video> element that is usually never
// attached to the DOM, so the isolated world cannot find it. This script (document_start, after bridge-main.js) keeps a
// reference to the element the page creates / plays and exposes a tiny allowlisted API as bridge namespace "media".
// It only observes: the wrappers call the original function with the original `this`/arguments and never throw.
(() => {
  'use strict';
  const g = globalThis;
  if (typeof g.__prRegister !== 'function' || g.__prMediaHook) return;
  const Media = g.HTMLMediaElement;
  const doc = g.document;

  let active = null; // element most recently asked to play
  let created = null; // element most recently created via createElement('audio'|'video')
  const note = (el, asActive) => {
    if (!el || typeof el.pause !== 'function') return;
    created = el;
    if (asActive) active = el;
  };

  try {
    const proto = Media && Media.prototype;
    const origPlay = proto && proto.play;
    if (typeof origPlay === 'function') {
      proto.play = function play(...a) { try { note(this, true); } catch { /* ignore */ } return origPlay.apply(this, a); };
    }
  } catch { /* leave the page untouched */ }
  try {
    const origCreate = doc && doc.createElement;
    if (typeof origCreate === 'function') {
      doc.createElement = function createElement(...a) {
        const el = origCreate.apply(this, a);
        try { const t = String(a[0]).toLowerCase(); if (t === 'audio' || t === 'video') note(el, false); } catch { /* ignore */ }
        return el;
      };
    }
  } catch { /* ignore */ }

  const num = (v, d = 0) => (Number.isFinite(v) ? v : d);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const need = (v) => { if (!Number.isFinite(v)) throw new Error('bad_arg'); return v; };
  const el = () => {
    const e = (active && !active.ended ? active : null) || created || (doc && doc.querySelector && doc.querySelector('audio, video'));
    if (!e) throw new Error('no_media');
    return e;
  };

  const methods = {
    snapshot() {
      const e = el();
      return { time: num(e.currentTime), duration: num(e.duration), paused: !!e.paused, volume: num(e.volume, 1), muted: !!e.muted };
    },
    play() { const p = el().play(); if (p && p.catch) p.catch(() => {}); return true; },
    pause() { el().pause(); return true; },
    seekTo(sec) {
      const e = el();
      const d = num(e.duration, 0);
      e.currentTime = clamp(need(sec), 0, d > 0 ? d : Infinity);
      return true;
    },
    seekBy(delta) {
      const e = el();
      const d = num(e.duration, 0);
      e.currentTime = clamp(num(e.currentTime) + need(delta), 0, d > 0 ? d : Infinity);
      return true;
    },
    volumeSet(frac) {
      const e = el();
      e.volume = clamp(need(frac), 0, 1);
      if (frac > 0) e.muted = false;
      return e.volume;
    },
    muteToggle() { const e = el(); e.muted = !e.muted; return !!e.muted; },
  };
  Object.defineProperty(g, '__prMediaHook', { value: true, configurable: false });
  g.__prRegister('media', methods);
})();
