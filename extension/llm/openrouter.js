// OpenRouter streaming and tool-calling clients. Docs: https://openrouter.ai/docs
// done.usage may carry optional costUsd (number): the real cost OpenRouter reports in the usage chunk's `cost`.
import { bodyError, checkArgs, parseChunk, postJSON, postSSE, redact } from './http.js';

export const OPENROUTER_DEFAULT_MODEL = 'deepseek/deepseek-v4.1-flash-1017';
const URL_ = 'https://openrouter.ai/api/v1/chat/completions';

const headers = (apiKey) => ({
  'content-type': 'application/json',
  authorization: `Bearer ${apiKey}`,
  'HTTP-Referer': 'https://github.com/aadi005/phone-remote-extension',
  'X-Title': 'Phone Remote',
});

// Provider-neutral history -> OpenAI-style messages. `raw` is only read for reasoning_details (another
// provider's raw has none).
function toMessage(m) {
  if (m.role === 'tool') return { role: 'tool', tool_call_id: m.callId, content: JSON.stringify(m.result) };
  if (m.role === 'user') return { role: 'user', content: m.text };
  const details = m.raw?.reasoning_details;
  return {
    role: 'assistant',
    content: m.text ?? '',
    ...(m.calls?.length && { tool_calls: m.calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } })) }),
    ...(details && { reasoning_details: details }),
  };
}

function parseArgs(json) {
  try {
    const args = JSON.parse(json);
    if (args && typeof args === 'object' && !Array.isArray(args)) return { args };
  } catch { /* reported below */ }
  return { argsError: 'arguments are not a valid JSON object' };
}

// One non-streaming model turn with tools: {text, calls, raw, usage}. A call has `args` or `argsError`.
export async function chat({ messages, tools, system, model, key, signal, fetchImpl = fetch } = {}) {
  checkArgs('openrouter', key, model);
  const init = {
    headers: headers(key),
    body: JSON.stringify({
      model,
      messages: [{ role: 'system', content: system }, ...messages.map(toMessage)],
      tools: tools.map((f) => ({ type: 'function', function: f })),
      tool_choice: 'auto',
      temperature: 0,
      provider: { require_parameters: true },
    }),
    signal,
  };
  const data = await postJSON('openrouter', URL_, init, key, fetchImpl);
  const choice = data?.choices?.[0];
  const error = data?.error ?? choice?.error;
  if (error) throw bodyError('openrouter', error, key);
  if (!['stop', 'tool_calls'].includes(choice?.finish_reason)) throw new Error(`openrouter: finish_reason ${choice?.finish_reason ?? 'none'}`);
  const raw = choice.message ?? {};
  const step = messages.filter((m) => m.role === 'assistant').length + 1;
  const usage = { inputTokens: data.usage?.prompt_tokens ?? 0, outputTokens: data.usage?.completion_tokens ?? 0 };
  if (typeof data.usage?.cost === 'number') usage.costUsd = data.usage.cost;
  return {
    text: typeof raw.content === 'string' ? raw.content : '',
    calls: (raw.tool_calls ?? []).map((c, i) => ({ id: c.id || `call_${step}_${i}`, name: c.function?.name ?? '', ...parseArgs(c.function?.arguments) })),
    raw,
    usage,
  };
}

export function createOpenRouter({ apiKey, model, fetchImpl = fetch } = {}) {
  checkArgs('openrouter', apiKey, model);
  return {
    async *stream({ system, messages, schema, signal }) {
      const init = {
        headers: headers(apiKey),
        body: JSON.stringify({
          model,
          messages: [{ role: 'system', content: system }, ...messages],
          stream: true,
          temperature: 0,
          response_format: { type: 'json_schema', json_schema: { name: 'voice_commands', strict: true, schema } },
          provider: { require_parameters: true },
        }),
        signal,
      };
      let seen = false;
      let done = false;
      let usage = { inputTokens: 0, outputTokens: 0 };
      for await (const payload of postSSE('openrouter', URL_, init, apiKey, fetchImpl)) {
        if (payload === '[DONE]') {
          done = true;
          break;
        }
        seen = true;
        const chunk = parseChunk('openrouter', payload);
        if (chunk.error) {
          const code = chunk.error.code;
          throw Object.assign(new Error(`openrouter: ${redact(chunk.error.message ?? 'stream error', apiKey)}`), typeof code === 'number' ? { status: code } : {});
        }
        const text = chunk.choices?.[0]?.delta?.content;
        if (typeof text === 'string' && text) yield { type: 'delta', text };
        if (chunk.usage) {
          usage = { inputTokens: chunk.usage.prompt_tokens ?? 0, outputTokens: chunk.usage.completion_tokens ?? 0 };
          if (typeof chunk.usage.cost === 'number') usage.costUsd = chunk.usage.cost;
        }
      }
      if (!seen) throw new Error('openrouter: stream ended without data');
      if (!done) throw new Error('openrouter: stream ended before [DONE]');
      yield { type: 'done', usage };
    },
  };
}
