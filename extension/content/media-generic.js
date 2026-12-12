// Generic HTML5 media (PLAN 6.3): picks the best <video>/<audio> in this frame, implements every media.* action and
// reports state through PR.registerState / PR.requestPush. Classic script; needs core.js (loaded before it).
// Site adapters (T11-T14) plug in with PR.media.registerAdapter({id, priority, match(), getState?(), actions:{...}});
// an adapter action is (args, el) => Promise<{ok,...}>; missing actions fall back to the generic ones below.
(() => {
  'use strict';
  const PR = globalThis.PR;
  if (!PR || PR.media) return;

  // Mirrors shared/protocol.js RATE_STEPS / nextRate (parity checked in test/content-logic.test.js).
  const RATE_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];
  const nextRate = (cur, dir) => {
    const c = Number.isFinite(cur) ? cur : 1;
    if (dir === 1) return RATE_STEPS.find((r) => r > c + 1e-9) ?? RATE_STEPS[RATE_STEPS.length - 1];
    if (dir === -1) return [...RATE_STEPS].reverse().find((r) => r < c - 1e-9) ?? RATE_STEPS[0];
    return c;
  };
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const ok = (info) => (info === undefined ? { ok: true } : { ok: true, info });
  const fail = (error, info) => (info === undefined ? { ok: false, error } : { ok: false, error, info });

  // ---- pure scoring: playing >> largest visible area > readyState/audible tie-breakers ----
  // info = {playing, area (visible px^2), ready (readyState >= 2), audible (not muted, volume > 0, not paused)}
  // A muted looping video (autoplay hero/background) is "ambient": it ranks below every real player, however large.
  const isAmbient = (i) => !!(i.loop && (i.muted || i.volume === 0));
  const score = (i) => (isAmbient(i)
    ? Math.min(i.area || 0, 5e8) / 1e9 - 1
    : (i.playing ? 1e9 : 0) + Math.min(i.area || 0, 5e8) + (i.ready ? 100 : 0) + (i.audible ? 0.5 : 0));
  const pickBest = (infos) => {
    let best = -1;
    let bestScore = -Infinity;
    infos.forEach((i, idx) => { const s = score(i); if (s > bestScore) { bestScore = s; best = idx; } });
    return best;
  };

  const visibleArea = (el) => {
    try {
      if (el.checkVisibility && !el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true })) return 0;
      const r = el.getBoundingClientRect();
      const w = Math.min(r.right, innerWidth) - Math.max(r.left, 0);
      const h = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
      return w > 0 && h > 0 ? w * h : 0;
    } catch { return 0; }
  };
  const describe = (el) => {
    const playing = !el.paused && !el.ended;
    return {
      playing,
      area: visibleArea(el),
      ready: el.readyState >= 2,
      audible: !el.paused && !el.muted && el.volume > 0,
      loop: !!el.loop,
      muted: !!el.muted,
      volume: el.volume,
    };
  };

  const extra = new Set(); // detached/hooked elements (media-hook-main.js, T14)
  function collect(root, out, depth) {
    try {
      root.querySelectorAll('video, audio').forEach((e) => out.push(e));
      if (depth > 4) return;
      root.querySelectorAll('*').forEach((e) => { if (e.shadowRoot) collect(e.shadowRoot, out, depth + 1); });
    } catch { /* detached or closed root */ }
  }
  let cache = { at: 0, list: [] };
  const candidates = () => {
    const t = Date.now();
    if (t - cache.at < 400) return cache.list;
    const list = [];
    collect(document, list, 0);
    extra.forEach((e) => { if (!list.includes(e)) list.push(e); });
    cache = { at: t, list };
    return list;
  };
  const invalidate = () => { cache.at = 0; };

  // The element the remote last controlled: kept as the target (while attached) unless another real player is playing
  // and it is not.
  let lastEl = null;
  function best() {
    const list = candidates();
    if (!list.length) return null;
    const infos = list.map(describe);
    if (lastEl && !lastEl.isConnected) lastEl = null;
    const li = lastEl ? list.indexOf(lastEl) : -1;
    if (li >= 0) {
      const i2 = pickBest(infos);
      const otherLive = i2 !== li && infos[i2].playing && !isAmbient(infos[i2]);
      const displaced = isAmbient(infos[li]) && !isAmbient(infos[i2]); // a muted loop never holds the target against a real player
      if (!displaced && (infos[li].playing || !otherLive)) return { el: lastEl, score: score(infos[li]) };
    }
    const i = pickBest(infos);
    return i < 0 ? null : { el: list[i], score: score(infos[i]) };
  }

  // ---- adapters ----
  const adapters = [];
  const activeAdapter = () => {
    for (const a of adapters) { try { if (a.match()) return a; } catch { /* broken adapter */ } }
    return null;
  };

  // ---- generic actions: (el, args) -> reply | Promise<reply> ----
  const num = (v) => (Number.isFinite(v) ? v : 0);
  const maxTime = (el) => (Number.isFinite(el.duration) ? el.duration : Infinity);
  // Netflix must never get a currentTime write (M7375 player crash), on any of its pages, adapter active or not.
  const onNetflix = () => /(^|\.)netflix\.com$/i.test(String((globalThis.location && globalThis.location.hostname) || ''));
  const seekTo = (el, t) => { if (onNetflix()) return fail('unsupported', 'netflix_no_seek'); el.currentTime = clamp(t, 0, maxTime(el)); return ok(); };
  const play = (el) => el.play().then(() => ok(), (e) => (e && e.name === 'AbortError' ? ok('interrupted') : fail('autoplay_blocked', e && e.name)));

  // Pseudo fullscreen: real requestFullscreen() needs user activation (remote commands have none), so the SW also
  // maximises the browser window and this stretches the video over the viewport.
  // The video is promoted to the browser's top layer with the Popover API (no user activation needed), so it
  // escapes the page's stacking contexts, transformed ancestors (which re-anchor position:fixed) and
  // overflow:hidden players. Sites like YouTube rewrite the video's inline size on resize, so a
  // MutationObserver re-applies the fullscreen style while it is active.
  const FS_CSS = ';position:fixed!important;inset:0!important;left:0!important;top:0!important;margin:0!important;'
    + 'padding:0!important;border:0!important;width:100vw!important;height:100vh!important;max-width:none!important;'
    + 'max-height:none!important;transform:none!important;z-index:2147483647!important;background:#000!important;'
    + 'object-fit:contain!important';
  let pseudo = null; // {el, css, hadPopover, popover, obs}
  function applyFs(el) {
    // Re-apply only when the site dropped our !important width/height (prevents an observer loop).
    const s = el.style;
    const intact = typeof s.getPropertyPriority === 'function'
      ? s.getPropertyPriority('width') === 'important' && s.getPropertyPriority('height') === 'important'
        && s.getPropertyValue('width') === '100vw' && s.getPropertyValue('height') === '100vh'
      : /width:\s*100vw\s*!important/.test(s.cssText);
    if (!intact) s.cssText += FS_CSS;
  }
  function toggleFullscreen(el) {
    if (document.fullscreenElement) { // real fullscreen is on: this press leaves it (pseudo-fullscreen is not entered)
      try { document.exitFullscreen().catch(() => {}); } catch { /* ignore */ }
      return ok('exit');
    }
    if (pseudo && pseudo.el.isConnected === false) pseudo = null; // the element was removed: treat the press as enter
    if (pseudo) {
      const p = pseudo;
      pseudo = null;
      try { p.obs?.disconnect(); } catch { /* ignore */ }
      try { if (p.el.matches?.(':popover-open')) p.el.hidePopover(); } catch { /* ignore */ }
      try { if (p.hadPopover) p.el.setAttribute('popover', p.popover); else p.el.removeAttribute?.('popover'); } catch { /* ignore */ }
      p.el.style.cssText = p.css;
      return ok('exit');
    }
    pseudo = { el, css: el.style.cssText, hadPopover: el.hasAttribute?.('popover') ?? false, popover: el.getAttribute?.('popover') ?? null, obs: null };
    applyFs(el);
    if (typeof el.showPopover === 'function') {
      try { el.setAttribute('popover', 'manual'); el.showPopover(); } catch { /* falls back to fixed positioning */ }
    }
    if (typeof MutationObserver === 'function') {
      try {
        pseudo.obs = new MutationObserver(() => { if (pseudo && pseudo.el === el) applyFs(el); });
        pseudo.obs.observe(el, { attributes: true, attributeFilter: ['style'] });
      } catch { /* ignore */ }
    }
    return ok('enter');
  }

  const GENERIC = {
    play,
    pause: (el) => { el.pause(); return ok(); },
    toggle: (el) => (el.paused ? play(el) : (el.pause(), ok())),
    seekBy: (el, a) => seekTo(el, num(el.currentTime) + a.seconds),
    seekTo: (el, a) => seekTo(el, a.seconds),
    volumeSet: (el, a) => { el.volume = clamp(a.value, 0, 1); if (a.value > 0) el.muted = false; return ok(); },
    volumeBy: (el, a) => {
      const v = Math.round(clamp(el.volume + a.delta, 0, 1) * 100) / 100;
      el.volume = v;
      if (a.delta > 0 && v > 0) el.muted = false;
      return ok();
    },
    muteToggle: (el) => { el.muted = !el.muted; return ok(); },
    rateBy: (el, a) => { el.playbackRate = nextRate(el.playbackRate, a.dir); return ok(); },
    rateSet: (el, a) => { el.playbackRate = clamp(a.rate, 0.0625, 16); return ok(); },
    fullscreen: (el) => toggleFullscreen(el),
    next: () => fail('unsupported'),
    prev: () => fail('unsupported'),
    skipAd: () => fail('unsupported'),
  };

  // Adapter actions that must NEVER fall back to the generic <video> action (declared per adapter via
  // adapter.noGeneric = ['seekBy', 'seekTo'], e.g. Netflix: writing currentTime crashes the player).
  // Uniform failure rule: an adapter action that throws or rejects is retried through the generic action (info:'fallback')
  // when that is allowed and a media element exists; otherwise it replies unsupported with a clear info.
  // No exception escapes (core.js also converts any throw into unsupported).
  async function runAdapter(adapter, name, args, el) {
    try {
      PR.log('media', adapter.id || 'adapter', name, 'path=adapter');
      return await adapter.actions[name](args, el);
    } catch (e) {
      const why = String((e && e.message) || e).slice(0, 80);
      const blocked = Array.isArray(adapter.noGeneric) && adapter.noGeneric.includes(name);
      if (blocked || !el || !Object.hasOwn(GENERIC, name)) {
        PR.log('media', adapter.id, name, 'path=none (adapter threw)', why);
        return fail('unsupported', blocked ? `adapter_error_no_generic:${why}` : `adapter_error:${why}`);
      }
      PR.log('media', adapter.id, name, 'path=generic fallback (adapter threw)', why);
      try {
        const out = await GENERIC[name](el, args);
        return out && out.ok ? ok('fallback') : out;
      } catch (e2) { return fail('unsupported', `adapter_error:${String((e2 && e2.message) || e2).slice(0, 80)}`); }
    }
  }

  function handler(action, args) {
    const name = action.slice('media.'.length);
    const adapter = activeAdapter();
    const found = best();
    const el = found && found.el;
    if (el && !isAmbient(describe(el))) lastEl = el; // an ambient element never becomes sticky
    let run;
    if (adapter && adapter.actions && typeof adapter.actions[name] === 'function') run = () => runAdapter(adapter, name, args, el);
    else if (Object.hasOwn(GENERIC, name)) {
      run = el ? () => { PR.log('media', name, 'path=generic'); return GENERIC[name](el, args); } : null;
    } else return fail('unsupported');
    if (!run) return name === 'next' || name === 'prev' || name === 'skipAd' ? fail('unsupported') : fail('no_media');
    return Promise.resolve().then(run).finally(() => { invalidate(); PR.requestPush(); });
  }

  const r1 = (v) => Math.round(num(v) * 10) / 10;
  function getState() {
    const adapter = activeAdapter();
    const found = best();
    if (!found && !adapter) return { hasMedia: false, site: 'none' };
    const st = { hasMedia: true, site: 'generic', canNext: false, canPrev: false, canSkipAd: false, adPlaying: false };
    if (found) {
      const el = found.el;
      const ms = (() => { try { return navigator.mediaSession && navigator.mediaSession.metadata; } catch { return null; } })();
      const live = el.duration === Infinity;
      Object.assign(st, {
        title: String((ms && ms.title) || el.title || el.getAttribute('aria-label') || document.title || '').slice(0, 160),
        artist: ms && ms.artist ? String(ms.artist).slice(0, 100) : '',
        playing: !el.paused && !el.ended,
        currentTime: r1(el.currentTime),
        duration: Number.isFinite(el.duration) ? r1(el.duration) : 0,
        live,
        rate: Math.round(num(el.playbackRate) * 100) / 100 || 1,
        volume: Math.round(num(el.volume) * 100) / 100,
        muted: !!el.muted,
        ...(isAmbient(describe(el)) ? { ambient: true } : {}),
      });
    }
    if (adapter && typeof adapter.getState === 'function') {
      try { Object.assign(st, adapter.getState(found && found.el) || {}); } catch { /* fall back to generic fields */ }
      if (adapter.id) st.site = adapter.id;
    }
    return st;
  }

  PR.media = {
    RATE_STEPS, nextRate, score, pickBest, isAmbient, describe, best, GENERIC, extra,
    bestScore: () => { const b = best(); return b ? b.score : null; }, // used by the SW frame probe
    registerAdapter(a) {
      if (!a || typeof a.match !== 'function') return false;
      adapters.push(a);
      adapters.sort((x, y) => (y.priority || 0) - (x.priority || 0));
      return true;
    },
  };
  PR.register('media', handler);
  PR.registerState(getState);

  const EVENTS = ['play', 'pause', 'playing', 'ended', 'timeupdate', 'volumechange', 'ratechange', 'durationchange',
    'loadedmetadata', 'seeked', 'emptied'];
  EVENTS.forEach((t) => document.addEventListener(t, () => PR.requestPush(), true));
  ['loadstart', 'play', 'playing', 'emptied'].forEach((t) => document.addEventListener(t, invalidate, true));
  document.addEventListener('fullscreenchange', () => PR.requestPush(), true);
  // Safety net for elements that appear without events (shadow roots, late inserts) and for context invalidation.
  const poll = setInterval(() => {
    let alive = false;
    try { alive = !!chrome.runtime.id; } catch { alive = false; }
    if (!alive) { clearInterval(poll); return; }
    PR.requestPush();
  }, 1000);
  PR.requestPush();
})();
