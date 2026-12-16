// Gemini streaming client. Docs: https://ai.google.dev/gemini-api/docs
import { checkArgs, parseChunk, postSSE, redact } from './http.js';

// Current free-tier Flash model, https://ai.google.dev/gemini-api/docs/pricing
export const GEMINI_DEFAULT_MODEL = 'gemini-3.5-flash-lite'; // owner, 2026-12-16: 3.8-flash was overloaded and its free quota exhausted
const BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';

// Thinking levels, https://aistudio.google.com/docs/thinking (was ai.google.dev/gemini-api/docs/thinking):
// `low` works on every Flash model used here (gemini-3.8-flash does not support `minimal`).
// Sent as generationConfig.thinkingConfig.thinkingLevel; lowercase verified with a live call on 2026-12-16.
const THINKING_LEVELS = ['low', 'medium', 'high'];
export const GEMINI_DEFAULT_THINKING = 'low';

export function createGemini({ apiKey, model, thinking, fetchImpl = fetch } = {}) {
  checkArgs('gemini', apiKey, model);
  thinking ??= GEMINI_DEFAULT_THINKING;
  if (!THINKING_LEVELS.includes(thinking)) throw new Error(`gemini: thinking must be one of ${THINKING_LEVELS.join(', ')}`);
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
          generationConfig: {
            responseMimeType: 'application/json',
            responseJsonSchema: schema,
            thinkingConfig: { thinkingLevel: thinking },
          },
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
