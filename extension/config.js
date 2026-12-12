// Extension configuration (PLAN sections 1.1, 4, 7). ESM; imported by the service worker only.
// The offscreen document cannot read chrome.storage, so the SW sends it the resolved config in `init`.

export const ENVS = Object.freeze({
  dev: Object.freeze({
    signalUrl: 'ws://localhost:8787',
    phoneOrigin: 'http://localhost:8788',
  }),
  prod: Object.freeze({
    signalUrl: 'wss://phone-remote-signal.phone-remote-extension.workers.dev',
    // The phone page is on Workers static assets (not Pages as PLAN.md says).
    phoneOrigin: 'https://phone-remote.phone-remote-extension.workers.dev',
  }),
});

// Store builds must default to 'prod' (T20 refuses to package otherwise). Unpacked builds can switch
// with the dev overrides stored in chrome.storage.local.devOverrides (see session.setDevOverrides).
export const DEFAULT_ENV = 'prod';

export const ICE_SERVERS = Object.freeze([
  Object.freeze({ urls: 'stun:stun.l.google.com:19302' }),
  Object.freeze({ urls: 'stun:stun.cloudflare.com:3478' }),
]);

export const TIMINGS = Object.freeze({
  waitWindowMs: 10 * 60 * 1000, // no phone for this long -> dormant (PLAN 2.4)
  heartbeatMs: 20 * 1000, // offscreen -> SW keepalive (PLAN 2.4)
  connectTimeoutMs: 20 * 1000, // negotiating/connecting/authenticating -> p2p_failed
  iceDisconnectGraceMs: 5 * 1000, // ICE "disconnected" is only fatal after this long
  gatherCapMs: 3 * 1000, // non-trickle ICE: wait at most this long for gathering
});

const SIGNAL_RE = /^wss?:\/\/[^\s/?#]+$/i;
const ORIGIN_RE = /^https?:\/\/[^\s/?#]+$/i;

// overrides: {env?, signalUrl?, phoneOrigin?}. Ignored unless allowOverrides (unpacked builds).
export function resolveConfig(overrides, allowOverrides = false) {
  const o = allowOverrides && overrides && typeof overrides === 'object' ? overrides : {};
  const env = Object.hasOwn(ENVS, o.env) ? o.env : DEFAULT_ENV;
  const signalUrl = typeof o.signalUrl === 'string' && SIGNAL_RE.test(o.signalUrl) ? o.signalUrl : ENVS[env].signalUrl;
  const phoneOrigin =
    typeof o.phoneOrigin === 'string' && ORIGIN_RE.test(o.phoneOrigin.replace(/\/+$/, ''))
      ? o.phoneOrigin.replace(/\/+$/, '')
      : ENVS[env].phoneOrigin;
  return { env, signalUrl, phoneOrigin, iceServers: ICE_SERVERS.map((s) => ({ ...s })), timings: { ...TIMINGS } };
}

// Chrome Web Store builds get an update_url injected into the installed manifest; unpacked ones do not.
export function isUnpacked(manifest) {
  return !manifest || !('update_url' in manifest);
}
