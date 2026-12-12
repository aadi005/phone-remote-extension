// Per-IP rate limit for /ws upgrades (20/min, PLAN.md section 4.1).
//
// Primary: the Workers Rate Limiting binding (env.IP_LIMITER, `[[ratelimits]]` in wrangler.toml). It is GA and
// not plan-gated (available on Free), and wrangler dev emulates it. It is per-location and eventually
// consistent, which is fine for abuse control.
// Fallback: if the binding is missing (tests, misconfiguration), a per-isolate in-memory bucket. Best effort,
// free, resets when the isolate is recycled.
import { bucketTake } from './room-logic.js';

const LIMIT = 20;
const PERIOD_MS = 60_000;
const memory = new Map();

export async function allowRequest(env, request, now = Date.now()) {
  const key = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (env?.IP_LIMITER && typeof env.IP_LIMITER.limit === 'function') {
    try {
      const { success } = await env.IP_LIMITER.limit({ key });
      return success;
    } catch {
      // fall through to the in-memory bucket
    }
  }
  return bucketTake(memory, key, now, { limit: LIMIT, periodMs: PERIOD_MS });
}

export function _resetMemoryLimiter() {
  memory.clear();
}
