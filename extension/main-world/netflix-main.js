// Netflix MAIN-world wrapper around Netflix's internal player API (PLAN 6.4, T12). Registered on the bridge as "nf".
//
// WHY: setting <video>.currentTime on Netflix throws error M7375 and kills playback. All seeking must go through
// Netflix's own player object (player.seek(ms)). This file never touches the <video> element at all.
//
// !! UNVERIFIED API NAMES (written 2026-12-06 without access to the live site). Confirm in DevTools before trusting: !!
//   1. Open a title at netflix.com/watch/<id>, open DevTools > Console (context "top").
//   2. const vp = netflix.appContext.state.playerApp.getAPI().videoPlayer;
//   3. vp.getAllPlayerSessionIds()                  -> expect an array of strings like ["watch-1234567890"]
//   4. const p = vp.getVideoPlayerBySessionId(vp.getAllPlayerSessionIds().at(-1));
//   5. p.getCurrentTime(), p.getDuration()          -> expect milliseconds; p.isPaused(); p.getVolume(); p.isMuted()
//   6. p.seek(p.getCurrentTime() + 10000)           -> video jumps 10 s with no error; repeat 20 times.
//   7. p.pause(); p.play(); p.setVolume(0.5); p.setMuted(true)
// If a name differs, fix it in METHOD_NAMES below and add the date. Every call is feature-detected and try/catch-wrapped;
// a missing method throws 'no_<name>' which the bridge returns as an error, and the adapter then falls back (never to a
// currentTime write; seeking just reports unsupported).
(() => {
  'use strict';
  const g = globalThis;
  if (typeof g.__prRegister !== 'function') return;

  // Verified: NOT yet (2026-12-06). Time unit assumed to be milliseconds for seek/getCurrentTime/getDuration.
  const METHOD_NAMES = {
    sessionIds: 'getAllPlayerSessionIds',
    bySession: 'getVideoPlayerBySessionId',
    seek: 'seek', getTime: 'getCurrentTime', getDuration: 'getDuration', play: 'play', pause: 'pause',
    isPaused: 'isPaused', setVolume: 'setVolume', getVolume: 'getVolume', setMuted: 'setMuted', isMuted: 'isMuted',
  };
  const M = METHOD_NAMES;

  const videoPlayerApi = () => {
    const n = g.netflix;
    const api = n && n.appContext && n.appContext.state && n.appContext.state.playerApp
      && typeof n.appContext.state.playerApp.getAPI === 'function' ? n.appContext.state.playerApp.getAPI() : null;
    const vp = api && api.videoPlayer;
    if (!vp) throw new Error('no_api');
    return vp;
  };
  const has = (o, name) => !!o && typeof o[name] === 'function';
  const safe = (fn, dflt) => { try { const v = fn(); return v === undefined ? dflt : v; } catch { return dflt; } };

  // Session choice: a page can hold several sessions (preview, finished episode). Prefer one that is playing
  // (isPaused() === false), else the most recently created (last id), skipping sessions with no player object.
  function pickPlayer(vp = videoPlayerApi()) {
    if (!has(vp, M.sessionIds) || !has(vp, M.bySession)) throw new Error('no_sessions_api');
    const ids = vp[M.sessionIds]();
    if (!Array.isArray(ids) || !ids.length) throw new Error('no_session');
    const players = [];
    for (const id of ids) {
      const p = safe(() => vp[M.bySession](id), null);
      if (p && typeof p === 'object') players.push(p);
    }
    if (!players.length) throw new Error('no_player');
    const playing = players.filter((p) => has(p, M.isPaused) && safe(() => p[M.isPaused](), true) === false);
    return playing.length ? playing[playing.length - 1] : players[players.length - 1];
  }
  const need = (v) => { if (!Number.isFinite(v)) throw new Error('bad_arg'); return v; };
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const call = (p, key, ...a) => {
    if (!has(p, M[key])) throw new Error(`no_${M[key]}`);
    return p[M[key]](...a);
  };
  const durMs = (p) => { const d = safe(() => call(p, 'getDuration'), 0); return Number.isFinite(d) && d > 0 ? d : 0; };

  const methods = {
    snapshot() {
      const p = pickPlayer();
      return {
        timeMs: safe(() => call(p, 'getTime'), 0), durationMs: durMs(p),
        paused: safe(() => call(p, 'isPaused'), null), volume: safe(() => call(p, 'getVolume'), null),
        muted: safe(() => call(p, 'isMuted'), null),
      };
    },
    play() { call(pickPlayer(), 'play'); return true; },
    pause() { call(pickPlayer(), 'pause'); return true; },
    toggle() {
      const p = pickPlayer();
      const paused = call(p, 'isPaused');
      if (paused) call(p, 'play'); else call(p, 'pause');
      return !!paused; // now playing
    },
    // Args are seconds (the adapter's unit); Netflix wants milliseconds.
    seekTo(sec) {
      const p = pickPlayer();
      const d = durMs(p);
      const ms = Math.round(clamp(need(sec) * 1000, 0, d > 0 ? d : Infinity));
      call(p, 'seek', ms);
      return ms;
    },
    seekBy(delta) {
      const p = pickPlayer();
      const d = durMs(p);
      const ms = Math.round(clamp(need(call(p, 'getTime')) + need(delta) * 1000, 0, d > 0 ? d : Infinity));
      call(p, 'seek', ms);
      return ms;
    },
    volumeSet(frac) {
      const p = pickPlayer();
      const v = clamp(need(frac), 0, 1);
      call(p, 'setVolume', v);
      if (v > 0 && has(p, M.isMuted) && p[M.isMuted]()) call(p, 'setMuted', false);
      return v;
    },
    volumeBy(delta) {
      const p = pickPlayer();
      const v = clamp(need(call(p, 'getVolume')) + need(delta), 0, 1);
      call(p, 'setVolume', v);
      if (delta > 0 && v > 0 && has(p, M.isMuted) && p[M.isMuted]()) call(p, 'setMuted', false);
      return v;
    },
    muteToggle() {
      const p = pickPlayer();
      const next = !call(p, 'isMuted');
      call(p, 'setMuted', next);
      return next;
    },
  };
  g.__prRegister('nf', methods);
})();
