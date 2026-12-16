// Gemini streaming client. Docs: https://ai.google.dev/gemini-api/docs
import { parseSSE } from './sse.js';

// Current free-tier Flash model, https://ai.google.dev/gemini-api/docs/pricing
export const GEMINI_DEFAULT_MODEL = 'gemini-3.8-flash';
const BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';

export function createGemini({ apiKey, model, fetchImpl = fetch } = {}) {
  if (typeof apiKey !== 'string' || !apiKey) throw new Error('gemini: apiKey must be a non-empty string');
  if (typeof model !== 'string' || !model) throw new Error('gemini: model must be a non-empty string');
  return {
    async *stream({ system, messages, schema, signal }) {
      const res = await fetchImpl(`${BASE}${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: messages.map((m) => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content }],
          })),
          generationConfig: { responseMimeType: 'application/json', responseJsonSchema: schema, temperature: 0 },
        }),
        signal,
      });
      if (!res.ok) {
        const body = (await res.text().catch(() => '')).slice(0, 300).split(apiKey).join('[redacted]');
        throw Object.assign(new Error(`gemini: HTTP ${res.status} ${body}`), { status: res.status });
      }
      if (!res.body) throw new Error('gemini: empty response body');
      let seen = false;
      let usage = { inputTokens: 0, outputTokens: 0 };
      for await (const payload of parseSSE(res.body)) {
        seen = true;
        const chunk = JSON.parse(payload);
        if (chunk.error) throw new Error(`gemini: ${String(chunk.error.message ?? 'stream error').split(apiKey).join('[redacted]')}`);
        for (const p of chunk.candidates?.[0]?.content?.parts ?? []) {
          if (typeof p.text === 'string' && p.text) yield { type: 'delta', text: p.text };
        }
        const u = chunk.usageMetadata;
        if (u) usage = { inputTokens: u.promptTokenCount ?? 0, outputTokens: u.candidatesTokenCount ?? 0 };
      }
      if (!seen) throw new Error('gemini: stream ended without data');
      yield { type: 'done', usage };
    },
  };
}
