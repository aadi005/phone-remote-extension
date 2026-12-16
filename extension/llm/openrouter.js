// OpenRouter streaming client. Docs: https://openrouter.ai/docs
// done.usage may carry optional costUsd (number): the real cost OpenRouter reports in the usage chunk's `cost`.
import { checkArgs, parseChunk, postSSE, redact } from './http.js';

export const OPENROUTER_DEFAULT_MODEL = 'deepseek/deepseek-v4.1-flash-1017';
const URL_ = 'https://openrouter.ai/api/v1/chat/completions';

export function createOpenRouter({ apiKey, model, fetchImpl = fetch } = {}) {
  checkArgs('openrouter', apiKey, model);
  return {
    async *stream({ system, messages, schema, signal }) {
      const init = {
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
