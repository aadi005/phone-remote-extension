// Pure view helpers for the Media tab (unit-tested in test/media-view.test.js). No DOM access.
export function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

export const progressPct = (cur, dur) => (Number.isFinite(cur) && Number.isFinite(dur) && dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0);

export const fmtRate = (r) => `${Number.isFinite(r) ? Math.round(r * 100) / 100 : 1}x`;

// Which controls are enabled for a state. Next/prev/skip-ad depend on capability flags set by the content script.
export function controls(st) {
  const has = !!st?.hasMedia;
  return {
    transport: has, volume: has, rate: has && !st?.live, seek: has && !st?.live, fullscreen: has,
    next: has && !!st?.canNext, prev: has && !!st?.canPrev, skipAd: has && !!st?.canSkipAd,
  };
}

// Estimated position between state pushes (the laptop pushes about once a second).
export function estimateTime(st, receivedAt, now) {
  if (!st) return 0;
  const t = Number.isFinite(st.currentTime) ? st.currentTime : 0;
  if (!st.playing) return t;
  const est = t + ((now - receivedAt) / 1000) * (st.rate || 1);
  return st.duration > 0 ? Math.min(est, st.duration) : est;
}

// Label for the Skip ad button: ads show a countdown until YouTube's Skip button appears.
export function skipLabel(st) {
  if (st?.canSkipAd) return 'Skip ad';
  if (st?.adShowing || st?.adPlaying) return Number.isFinite(st.adSkipIn) ? `Ad · skippable in ${st.adSkipIn}s` : 'Ad playing';
  return 'Skip ad';
}
