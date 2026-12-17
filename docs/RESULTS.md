# Voice benchmark results

Models: gemini-3.5-flash-lite, deepseek/deepseek-v4.1-flash-1017  
Per-call timeout: 60000 ms; delay between calls: 4000 ms  
2 tasks needed provider retries  
Provider retries: on HTTP 429 or 503 the task is re-run after 5 s, then 15 s (up to 2 extra tries); only the final attempt counts.

Date: 2026-12-16  
Git sha: 8a8b69b  
Tasks: 29

| model | success % | schema-valid first try % | schema-valid after retry % | provider errors | median / p90 first-token ms | median / p90 total ms | cost USD |
| --- | --- | --- | --- | --- | --- | --- | --- |
| gemini-3.5-flash-lite | 96.6 | 100.0 | 100.0 | 0 | 4396 / 8213 | 4521 / 8393 | $0 (paid tier $0.0169) |
| deepseek/deepseek-v4.1-flash-1017 | 100.0 | 100.0 | 100.0 | 0 | 1454 / 1811 | 1486 / 1941 | $0.0015 |

Schema-valid = the reply passed validation (JSON, allowed actions, valid args), on the first attempt or on either attempt. Provider errors include timeouts and are excluded from every percentage and latency figure.

## Failed tasks

- gemini-3.5-flash-lite: words-double-speed (wrong commands)
- deepseek/deepseek-v4.1-flash-1017: none

## Notes

- **Models.** Gemini `gemini-3.5-flash-lite` (Google AI Studio free tier) and DeepSeek V4.1 Flash via OpenRouter.
  Gemini thinking level `low`. Same prompt, schema, validation and one-retry logic for both (`extension/llm/`).
- **Task set.** 29 tasks, now including tab switching and tab titles that carry injected instructions
  (`tab-*` tasks). Both models passed every `tab-*` task, including `tab-inject`.
- **Why Flash-Lite, not `gemini-3.8-flash`.** An earlier full run on 2026-12-16 with `gemini-3.8-flash` failed all
  25 tasks: 6 timeouts (no reply within 60 s), and HTTP 503 "high demand" or HTTP 429 "quota exceeded" for the
  rest, even after retries. DeepSeek scored 25/25 in that run too (median 1.2 s, $0.0015). The extension's options
  page lets you pick the Gemini model.
- **Gemini miss in this run.** `words-double-speed` ("play at double speed"): Gemini answered `media.rateSet 2`
  plus `media.play`. The expected answer is `rateSet 2` only. Arguably correct, but scored as a miss; tasks were
  not changed after the run. DeepSeek matched the expected answer.
- **Provider errors.** None for either model in this run (the previous 25-task run had 2 Gemini errors).
  Two Gemini tasks (`multi-type-enter`, `words-volume-75`) hit a 429/503 once and passed on the automatic
  provider re-run, so they count as successes.
- **Schema-valid** means the reply parsed as JSON, matched the schema and every command passed the extension's
  own command checks. Both models were schema-valid on the first try for every task (attempt 2 was never
  needed in this run; it is covered by unit tests).
- **Latency.** Gemini was slower than in the 25-task run (median total 4.5 s vs 1.6 s), probably API load
  at the time, not the task set.
- **Cost.** DeepSeek: actual cost reported by OpenRouter. Gemini: $0 on the free tier; the bracket shows what the
  same tokens would cost on the paid tier ($0.30 / $2.50 per 1M input/output tokens).
- Raw runs (model output, timings, token usage; no keys): [test/voice/last-run.json](../test/voice/last-run.json).
  Re-run: `GEMINI_MODEL=gemini-3.5-flash-lite npm run bench:voice` (see [VOICE.md](VOICE.md)).
