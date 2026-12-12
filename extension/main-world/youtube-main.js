// YouTube MAIN-world wrapper around the #movie_player API (PLAN 6.4). Registered on the bridge as namespace "yt".
// Every method is try/catch-safe at the bridge; helpers return plain JSON values. Needs bridge-main.js first.
(() => {
  'use strict';
  const g = globalThis;
  if (typeof g.__prRegister !== 'function') return;
  const player = () => {
    const p = g.document && g.document.getElementById('movie_player');
    if (!p) throw new Error('no_player');
    // A hidden leftover #movie_player (after SPA navigation to /shorts or home) is not the active player.
    const path = g.location && g.location.pathname;
    if (typeof path === 'string' && !/^\/(watch|embed|live)(\/|$)/.test(path) && typeof p.getBoundingClientRect === 'function') {
      const r = p.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) throw new Error('no_player');
    }
    return p;
  };
  const call = (name, ...a) => {
    const p = player();
    if (typeof p[name] !== 'function') throw new Error(`no_${name}`);
    return p[name](...a);
  };
  const tryCall = (name, dflt, ...a) => { try { return call(name, ...a); } catch { return dflt; } };
  const num = (v, d = 0) => (Number.isFinite(v) ? v : d);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const need = (v) => { if (!Number.isFinite(v)) throw new Error('bad_arg'); return v; };

  const nearest = (list, r) => list.reduce((b, x) => (Math.abs(x - r) < Math.abs(b - r) ? x : b), list[0]);
  const rates = () => {
    const l = tryCall('getAvailablePlaybackRates', null);
    return Array.isArray(l) && l.length ? l.filter(Number.isFinite).sort((a, b) => a - b) : [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
  };

  const methods = {
    // One round trip with everything the adapter caches. Strings are bounded.
    snapshot() {
      const vd = tryCall('getVideoData', {}) || {};
      const pl = tryCall('getPlaylist', null);
      return {
        state: num(tryCall('getPlayerState', -1), -1),
        time: num(tryCall('getCurrentTime', 0)),
        duration: num(tryCall('getDuration', 0)),
        volume: num(tryCall('getVolume', 100), 100),
        muted: !!tryCall('isMuted', false),
        rate: num(tryCall('getPlaybackRate', 1), 1),
        title: String(vd.title || '').slice(0, 160),
        author: String(vd.author || '').slice(0, 100),
        videoId: String(vd.video_id || '').slice(0, 20),
        plLength: Array.isArray(pl) ? pl.length : 0,
        plIndex: Array.isArray(pl) ? num(tryCall('getPlaylistIndex', -1), -1) : -1,
      };
    },
    play() { call('playVideo'); return true; },
    pause() { call('pauseVideo'); return true; },
    toggle() {
      const playing = call('getPlayerState') === 1 || call('getPlayerState') === 3; // playing or buffering
      if (playing) call('pauseVideo'); else call('playVideo');
      return !playing;
    },
    seekTo(sec) {
      const d = num(tryCall('getDuration', 0), 0);
      call('seekTo', clamp(need(sec), 0, d > 0 ? d : Infinity), true);
      return true;
    },
    seekBy(delta) {
      const d = num(tryCall('getDuration', 0), 0);
      call('seekTo', clamp(num(call('getCurrentTime')) + need(delta), 0, d > 0 ? d : Infinity), true);
      return true;
    },
    volumeSet(frac) {
      const v = Math.round(clamp(need(frac), 0, 1) * 100);
      call('setVolume', v);
      if (v > 0 && call('isMuted')) call('unMute');
      return v;
    },
    volumeBy(delta) {
      const v = Math.round(clamp(num(call('getVolume'), 100) + need(delta) * 100, 0, 100));
      call('setVolume', v);
      if (delta > 0 && v > 0 && call('isMuted')) call('unMute');
      return v;
    },
    muteToggle() {
      if (call('isMuted')) call('unMute'); else call('mute');
      return !!call('isMuted');
    },
    rateSet(r) {
      const v = nearest(rates(), need(r));
      call('setPlaybackRate', v);
      return v;
    },
    rateStep(dir) {
      const cur = num(call('getPlaybackRate'), 1);
      const l = rates();
      const next = need(dir) > 0 ? l.find((x) => x > cur + 1e-9) : [...l].reverse().find((x) => x < cur - 1e-9);
      const v = next === undefined ? cur : next;
      call('setPlaybackRate', v);
      return v;
    },
    next() { call('nextVideo'); return true; },
    prev() { call('previousVideo'); return true; },
  };
  g.__prRegister('yt', methods);
})();
