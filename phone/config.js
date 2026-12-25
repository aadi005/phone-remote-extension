// Phone page configuration (PLAN 7). Pure: resolveConfig takes the hostname so node:test can exercise it.
// Keep the signaling URLs in sync with extension/config.js (test/web-config.test.js checks this).

export const SIGNAL_URLS = Object.freeze({
  dev: 'ws://localhost:8787',
  prod: 'wss://phone-remote-signal.phone-remote-extension.workers.dev',
});

export const ICE_SERVERS = Object.freeze([
  Object.freeze({ urls: 'stun:stun.l.google.com:19302' }),
  Object.freeze({ urls: 'stun:stun.cloudflare.com:3478' }),
]);

export const TIMINGS = Object.freeze({
  connectTimeoutMs: 20 * 1000, // whole direct-connection attempt (offer -> auth) before "couldn't connect directly"
  signalOpenTimeoutMs: 10 * 1000, // signaling socket must open within this long
  gatherCapMs: 3 * 1000, // non-trickle ICE: wait at most this long for gathering
  iceDisconnectGraceMs: 5 * 1000,
  signalCloseDelayMs: 1500, // keep signaling open this long after auth so the host never sees us leave mid-auth
  cmdTimeoutMs: 3000, // sendCmd ack timeout (PLAN 12 T6)
  voiceTimeoutMs: 45 * 1000, // voice request; the laptop aborts at 30 s
  agentTimeoutMs: 200 * 1000, // agent run; the laptop aborts at 180 s
  maxMissedPings: 3,
});

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

// search: location.search. "?ice=none" forces an empty iceServers list (to test the ICE-failure screen).
export function resolveConfig(hostname, search = '') {
  const env = LOCAL_HOSTS.includes(hostname) ? 'dev' : 'prod';
  const forceNoIce = new URLSearchParams(search).get('ice') === 'none';
  return {
    env,
    signalUrl: SIGNAL_URLS[env],
    iceServers: forceNoIce ? [] : ICE_SERVERS.map((s) => ({ ...s })),
    timings: { ...TIMINGS },
  };
}
