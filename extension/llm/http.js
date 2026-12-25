// Shared by the provider clients: arg checks, key redaction, HTTP errors, SSE and JSON POST.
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

const httpError = (name, status, body, apiKey) =>
  Object.assign(new Error(`${name}: HTTP ${status} ${redact(body, apiKey).slice(0, 300)}`), { status });

// POST, then parse the JSON reply. Errors never contain the key (an invalid header error can quote it).
export async function postJSON(name, url, init, apiKey, fetchImpl) {
  let res, body;
  try {
    res = await fetchImpl(url, { method: 'POST', ...init });
    body = await res.text().catch((e) => { if (res.ok) throw e; return ''; });
  } catch (e) {
    if (!String(e?.message).includes(apiKey)) throw e; // keeps AbortError and friends as they are
    throw new Error(`${name}: ${redact(e.message, apiKey)}`);
  }
  if (!res.ok) throw httpError(name, res.status, body, apiKey);
  try {
    return JSON.parse(body);
  } catch {
    throw new Error(`${name}: bad JSON response`);
  }
}

// An error object inside a 200 reply. A numeric code is reported like an HTTP status (retry/fallback reads it).
export function bodyError(name, error, apiKey) {
  const status = typeof error.code === 'number' ? error.code : undefined;
  const text = `${status ? `HTTP ${status} ` : ''}${error.status ?? ''} ${error.message ?? 'error'}`;
  return Object.assign(new Error(`${name}: ${redact(text, apiKey).slice(0, 300)}`), status && { status });
}

// POST, then yield each SSE data payload. Errors never contain the key.
export async function* postSSE(name, url, init, apiKey, fetchImpl) {
  const res = await fetchImpl(url, { method: 'POST', ...init });
  if (!res.ok) {
    throw httpError(name, res.status, await res.text().catch(() => ''), apiKey);
  }
  if (!res.body) throw new Error(`${name}: empty response body`);
  yield* parseSSE(res.body);
}
