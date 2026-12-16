// Shared by the provider clients: arg checks, key redaction, HTTP errors, SSE POST.
import { parseSSE } from './sse.js';

export const redact = (text, key) => String(text).split(key).join('[redacted]');

export function checkArgs(name, apiKey, model) {
  if (typeof apiKey !== 'string' || !apiKey) throw new Error(`${name}: apiKey must be a non-empty string`);
  if (typeof model !== 'string' || !model) throw new Error(`${name}: model must be a non-empty string`);
}

export function parseChunk(name, payload) {
  try {
    return JSON.parse(payload);
  } catch {
    throw new Error(`${name}: bad SSE chunk`);
  }
}

// POST, then yield each SSE data payload. Errors never contain the key.
export async function* postSSE(name, url, init, apiKey, fetchImpl) {
  const res = await fetchImpl(url, { method: 'POST', ...init });
  if (!res.ok) {
    const body = redact(await res.text().catch(() => ''), apiKey).slice(0, 300);
    throw Object.assign(new Error(`${name}: HTTP ${res.status} ${body}`), { status: res.status });
  }
  if (!res.body) throw new Error(`${name}: empty response body`);
  yield* parseSSE(res.body);
}
