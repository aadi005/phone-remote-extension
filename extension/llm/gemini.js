// Gemini streaming and tool-calling clients. Docs: https://ai.google.dev/gemini-api/docs
import { bodyError, checkArgs, parseChunk, postJSON, postSSE, redact } from './http.js';

// Current free-tier Flash model, https://ai.google.dev/gemini-api/docs/pricing
export const GEMINI_DEFAULT_MODEL = 'gemini-3.5-flash-lite'; // owner, 2026-12-16: 3.8-flash was overloaded and its free quota exhausted
const BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';

// Thinking levels, https://aistudio.google.com/docs/thinking (was ai.google.dev/gemini-api/docs/thinking):
// `low` works on every Flash model used here (gemini-3.8-flash does not support `minimal`).
// Sent as generationConfig.thinkingConfig.thinkingLevel; lowercase verified with a live call on 2026-12-16.
const THINKING_LEVELS = ['low', 'medium', 'high'];
export const GEMINI_DEFAULT_THINKING = 'low';

// Set on a function call that another provider made: Gemini 3 answers 400 without a signature.
// https://ai.google.dev/gemini-api/docs/generate-content/thought-signatures (FAQ)
const FOREIGN_SIGNATURE = 'skip_thought_signature_validator';

// Provider-neutral history -> Gemini contents. Our own assistant turns go back as `raw` (thought signatures);
// consecutive tool results become one user turn.
function toContents(messages) {
  const out = [];
  let ids = new Set(); // call ids actually sent on the last model turn; a response may only name those
  let results = null;
  for (const m of messages) {
    if (m.role === 'tool') {
      if (!results) out.push({ role: 'user', parts: (results = []) });
      results.push({ functionResponse: { ...(ids.has(m.callId) && { id: m.callId }), name: m.name, response: m.result } });
      continue;
    }
    results = null;
    if (m.role === 'user') {
      out.push({ role: 'user', parts: [{ text: m.text }] });
      continue;
    }
    const parts = Array.isArray(m.raw) ? m.raw : [
      ...(m.text ? [{ text: m.text }] : []),
      ...(m.calls ?? []).map((c, i) => ({ functionCall: { id: c.id, name: c.name, args: c.args ?? {} }, ...(i === 0 && { thoughtSignature: FOREIGN_SIGNATURE }) })),
    ];
    ids = new Set(parts.flatMap((p) => p.functionCall?.id ?? []));
    out.push({ role: 'model', parts });
  }
  return out;
}

// One non-streaming model turn with tools: {text, calls, raw, usage}.
export async function chat({ messages, tools, system, model, key, signal, fetchImpl = fetch } = {}) {
  checkArgs('gemini', key, model);
  const init = {
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: toContents(messages),
      tools: [{ functionDeclarations: tools }],
      toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
      generationConfig: { thinkingConfig: { thinkingLevel: GEMINI_DEFAULT_THINKING } },
    }),
    signal,
  };
  const data = await postJSON('gemini', `${BASE}${encodeURIComponent(model)}:generateContent`, init, key, fetchImpl);
  if (data?.error) throw bodyError('gemini', data.error, key);
  const cand = data?.candidates?.[0];
  const step = messages.filter((m) => m.role === 'assistant').length + 1;
  // A malformed call goes back to the model as a bad-args result (same as OpenRouter's bad JSON), not a provider error.
  if (cand?.finishReason === 'MALFORMED_FUNCTION_CALL') {
    return { text: '', calls: [{ id: `call_${step}_0`, name: '', argsError: 'malformed function call' }], raw: [], usage: { inputTokens: 0, outputTokens: 0 } };
  }
  if (cand?.finishReason !== 'STOP') throw new Error(`gemini: finishReason ${cand?.finishReason ?? data?.promptFeedback?.blockReason ?? 'none'}`);
  const raw = cand.content?.parts ?? [];
  const u = data.usageMetadata;
  return {
    text: raw.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join(''),
    calls: raw.filter((p) => p.functionCall).map(({ functionCall: f }, i) => ({ id: f.id || `call_${step}_${i}`, name: f.name, args: f.args ?? {} })),
    raw,
    usage: { inputTokens: u?.promptTokenCount ?? 0, outputTokens: (u?.candidatesTokenCount ?? 0) + (u?.thoughtsTokenCount ?? 0) },
  };
}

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
