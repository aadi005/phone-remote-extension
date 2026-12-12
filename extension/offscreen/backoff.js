// Pure retry/close-code policy helpers (no DOM, no chrome.*).
import { CLOSE } from '../shared/signal.js';

// Signaling reconnect delays in ms: 1, 2, 4, 8, 16, then 30 s forever (attempt starts at 0).
export function signalingBackoff(attempt) {
  const n = Math.max(0, Math.floor(attempt) || 0);
  return Math.min(30000, 1000 * 2 ** n);
}

// What to do when the signaling WebSocket closes.
//  'fatal'  : do not reconnect (our own token is wrong / we were replaced / bad request).
//  'slow'   : rate limited; reconnect but start from a long delay.
//  'retry'  : reconnect with normal backoff (network blip, room expired, server restart).
export function signalingCloseAction(code) {
  switch (code) {
    case CLOSE.BAD_TOKEN:
    case CLOSE.REPLACED:
    case CLOSE.BAD_REQUEST:
      return 'fatal';
    case CLOSE.RATE_LIMITED:
      return 'slow';
    default:
      return 'retry';
  }
}

// Delay before reconnecting the offscreen -> SW port (PLAN 2.3: "right away, retrying every 1 s").
// A port that lived a while and then dropped (SW restart) is retried immediately; one that dies at once waits 1 s.
export function portRetryDelay(livedMs) {
  return livedMs >= 1000 ? 0 : 1000;
}
