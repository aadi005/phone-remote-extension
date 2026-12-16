# Voice benchmark results

Models: gemini-3.5-flash-lite, deepseek/deepseek-v4.1-flash-1017  
Per-call timeout: 60000 ms; delay between calls: 4000 ms  
2 tasks needed provider retries  
Provider retries: on HTTP 429 or 503 the task is re-run after 5 s, then 15 s (up to 2 extra tries); only the final attempt counts.

Date: 2026-12-16  
Git sha: 054d2ad  
Tasks: 25

| model | success % | schema-valid first try % | schema-valid after retry % | provider errors | median / p90 first-token ms | median / p90 total ms | cost USD |
| --- | --- | --- | --- | --- | --- | --- | --- |
| gemini-3.5-flash-lite | 95.7 | 100.0 | 100.0 | 2 | 1213 / 4099 | 1572 / 4360 | $0 (paid tier $0.0116) |
| deepseek/deepseek-v4.1-flash-1017 | 100.0 | 100.0 | 100.0 | 0 | 1274 / 2224 | 1306 / 2224 | $0.0010 |

Schema-valid = the reply passed validation (JSON, allowed actions, valid args), on the first attempt or on either attempt. Provider errors include timeouts and are excluded from every percentage and latency figure.

## Failed tasks

- gemini-3.5-flash-lite: words-double-speed (wrong commands), words-two-hours (provider error), words-down-five (provider error)
- deepseek/deepseek-v4.1-flash-1017: none

## Notes

- **Models.** Gemini `gemini-3.5-flash-lite` (Google AI Studio free tier) and DeepSeek V4.1 Flash via OpenRouter.
  Gemini thinking level `low`. Same prompt, schema, validation and one-retry logic for both (`extension/llm/`).
- **Why Flash-Lite, not `gemini-3.8-flash`.** An earlier full run on 2026-12-16 with `gemini-3.8-flash` failed all
  25 tasks: 6 timeouts (no reply within 60 s), and HTTP 503 "high demand" or HTTP 429 "quota exceeded" for the
  rest, even after retries. DeepSeek scored 25/25 in that run too (median 1.2 s, $0.0015). The extension's options
  page lets you pick the Gemini model.
- **Gemini misses in this run.**
  - `words-double-speed` ("play at double speed"): Gemini answered `media.rateSet 2` plus `media.play`. The expected
    answer is `rateSet 2` only. Arguably correct, but scored as a miss; tasks were not changed after the run.
  - `words-two-hours`, `words-down-five`: Google's "high demand" error arrived inside the response stream instead
    of as an HTTP 503, so the benchmark's 429/503 retry did not catch it. Counted as provider errors (excluded from
    the percentages, listed above).
- **Schema-valid** means the reply parsed as JSON, matched the schema and every command passed the extension's
  own command checks. Both models were schema-valid on the first try for every answered task, so the one-retry
  path was never needed here (it is covered by unit tests).
- **Cost.** DeepSeek: actual cost reported by OpenRouter. Gemini: $0 on the free tier; the bracket shows what the
  same tokens would cost on the paid tier ($0.30 / $2.50 per 1M input/output tokens).
- Raw runs (model output, timings, token usage; no keys): [test/voice/last-run.json](../test/voice/last-run.json).
  Re-run: `GEMINI_MODEL=gemini-3.5-flash-lite npm run bench:voice` (see [VOICE.md](VOICE.md)).
