// Phone retry policy (PLAN 3.5). Pure.
import { CLOSE } from './shared/signal.js';

// Host absent / network trouble: retry at 3, 6, 12, 24, 30, 30, ... seconds.
const DELAYS_S = [3, 6, 12, 24, 30];
export const RETRY_BUDGET_MS = 10 * 60 * 1000; // total time before offering a manual Retry

export function retryDelayMs(attempt) {
  const n = Math.max(0, Math.floor(attempt) || 0);
  return DELAYS_S[Math.min(n, DELAYS_S.length - 1)] * 1000;
}

// Remembered laptops are tried on every page open, so they get a shorter episode (a closed laptop costs less quota).
export const HOME_RETRY_BUDGET_MS = 3 * 60 * 1000;

export function budgetExhausted(startedAt, now, budgetMs = RETRY_BUDGET_MS) {
  return now - startedAt >= budgetMs;
}

// What to do when the signaling socket closes with `code`.
//  'bad_pairing' : token/request rejected -> "Scan a new QR code"
//  'replaced'    : another phone/tab took our place
//  'host_absent' : laptop not in the room -> bounded retries
//  'slow'        : rate limited -> retry, starting from the long delay
//  'retry'       : anything else (network blip, room expired, server restart)
export function closeAction(code) {
  switch (code) {
    case CLOSE.BAD_TOKEN:
    case CLOSE.BAD_REQUEST:
      return 'bad_pairing';
    case CLOSE.REPLACED:
      return 'replaced';
    case CLOSE.HOST_ABSENT:
      return 'host_absent';
    case CLOSE.RATE_LIMITED:
      return 'slow';
    default:
      return 'retry';
  }
}
