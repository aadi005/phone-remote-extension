// OpenRouter streaming client. Docs: https://openrouter.ai/docs
// done.usage may carry optional costUsd (number): the real cost OpenRouter reports in the usage chunk's `cost`.
import { parseSSE } from './sse.js';

export const OPENROUTER_DEFAULT_MODEL = 'deepseek/deepseek-v4.1-flash-1017';
const URL_ = 'https://openrouter.ai/api/v1/chat/completions';

export function createOpenRouter({ apiKey, model, fetchImpl = fetch } = {}) {
  if (typeof apiKey !== 'string' || !apiKey) throw new Error('openrouter: apiKey must be a non-empty string');
  if (typeof model !== 'string' || !model) throw new Error('openrouter: model must be a non-empty string');
  const redact = (s) => String(s).split(apiKey).join('[redacted]');
  return {
    async *stream({ system, messages, schema, signal }) {
      const res = await fetchImpl(URL_, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
          'HTTP-Referer': 'https://github.com/aadi005/phone-remote-extension',
          'X-Title': 'Phone Remote',
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'system', content: system }, ...messages],
          stream: true,
          temperature: 0,
          response_format: { type: 'json_schema', json_schema: { name: 'voice_commands', strict: true, schema } },
          provider: { require_parameters: true },
        }),
        signal,
      });
      if (!res.ok) {
        const body = redact((await res.text().catch(() => '')).slice(0, 300));
        throw Object.assign(new Error(`openrouter: HTTP ${res.status} ${body}`), { status: res.status });
      }
      if (!res.body) throw new Error('openrouter: empty response body');
      let seen = false;
      let usage = { inputTokens: 0, outputTokens: 0 };
      for await (const payload of parseSSE(res.body)) {
        if (payload === '[DONE]') break;
        seen = true;
        const chunk = JSON.parse(payload);
        if (chunk.error) throw new Error(`openrouter: ${redact(chunk.error.message ?? 'stream error')}`);
        const text = chunk.choices?.[0]?.delta?.content;
        if (typeof text === 'string' && text) yield { type: 'delta', text };
        if (chunk.usage) {
          usage = { inputTokens: chunk.usage.prompt_tokens ?? 0, outputTokens: chunk.usage.completion_tokens ?? 0 };
          if (typeof chunk.usage.cost === 'number') usage.costUsd = chunk.usage.cost;
        }
      }
      if (!seen) throw new Error('openrouter: stream ended without data');
      yield { type: 'done', usage };
    },
  };
}
