// Gemini streaming client. Docs: https://ai.google.dev/gemini-api/docs
import { checkArgs, parseChunk, postSSE, redact } from './http.js';

// Current free-tier Flash model, https://ai.google.dev/gemini-api/docs/pricing
export const GEMINI_DEFAULT_MODEL = 'gemini-3.8-flash';
const BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';

export function createGemini({ apiKey, model, fetchImpl = fetch } = {}) {
  checkArgs('gemini', apiKey, model);
  return {
    async *stream({ system, messages, schema, signal }) {
      const init = {
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
        // No temperature: ignored on Gemini 3.6+ Flash (API reference).
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: messages.map((m) => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content }],
          })),
          generationConfig: { responseMimeType: 'application/json', responseJsonSchema: schema },
        }),
        signal,
      };
      const url = `${BASE}${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
      let seen = false;
      let finish;
      let usage = { inputTokens: 0, outputTokens: 0 };
      for await (const payload of postSSE('gemini', url, init, apiKey, fetchImpl)) {
        seen = true;
        const chunk = parseChunk('gemini', payload);
        if (chunk.error) throw new Error(`gemini: ${redact(chunk.error.message ?? 'stream error', apiKey)}`);
        const cand = chunk.candidates?.[0];
        for (const p of cand?.content?.parts ?? []) {
          if (typeof p.text === 'string' && p.text) yield { type: 'delta', text: p.text };
        }
        if (cand?.finishReason) finish = cand.finishReason;
        const u = chunk.usageMetadata;
        // Output includes thinking tokens, which are billed as output.
        if (u) usage = { inputTokens: u.promptTokenCount ?? 0, outputTokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0) };
      }
      if (!seen) throw new Error('gemini: stream ended without data');
      if (finish !== 'STOP') throw new Error(`gemini: stream ended with finishReason ${finish ?? 'none'}`);
      yield { type: 'done', usage };
    },
  };
}
