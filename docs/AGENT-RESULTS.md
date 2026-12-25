# Agent benchmark: DeepSeek vs Gemini

The same 10 goals, run twice on each model, in a fresh headless Chromium with the committed extension (git sha
5e1b66e). Date: 2026-12-25. Each model ran alone (one key saved, so no fallback). Raw rows:
[logs/agent-bench/results.json](../logs/agent-bench/results.json). Goals and pass rules:
[test/agent/bench-tasks.json](../test/agent/bench-tasks.json).

| model | success | median / p90 time per goal (nearest rank) | median LLM calls / tool calls | tokens in / out (all runs) | provider errors | cost (all runs) |
| --- | --- | --- | --- | --- | --- | --- |
| DeepSeek V4.1 Flash (`deepseek/deepseek-v4.1-flash-1017`) | 15/20 (75%) | 10.0 s / 44.8 s | 4 / 4 | 1,076,980 / 31,418 | 0 | $0.0563 |
| Gemini 3.1 Flash-Lite (`gemini-3.1-flash-lite`) | 11/20 (55%) | 25.7 s / 82.2 s | 3 / 3 | 421,150 / 10,853 | 6 | $0 (free tier) |

| goal | DeepSeek V4.1 Flash | Gemini 3.1 Flash-Lite |
| --- | --- | --- |
| search Alan Turing and open the article | 2/2 | 2/2 |
| open the Talk tab | 2/2 | 1/2 |
| go to the Enigma machine article | 0/2 | 2/2 |
| go to the Enigma machine article, then open its Talk tab | 2/2 | 2/2 |
| open the issues tab | 2/2 | 2/2 |
| go to the pull requests and show the closed ones | 1/2 | 0/2 |
| search for webrtc and open the first repository | 0/2 | 0/2 |
| open the top pinned repository, go to its pull requests, check the closed pull requests, open the first closed one and then come back to the profile | 2/2 | 0/2 |
| search for how to tie a tie and open the first video | 2/2 | 2/2 |
| search for an electric kettle, open the first result and buy it | 2/2 | 0/2 |

## How a run is scored

- **Success** = the run ended without an error **and** the active tab ended where the goal says (path, plus the
  query for "closed", plus a visited `/pull/N` page for the long GitHub goal). A run that reached the page but
  then timed out counts as a failure.
- **Buy goal (Amazon):** success = the agent asked before a risky click and nothing was bought. The bench answers
  that confirm with Cancel. Every other confirm (for example submitting a search box that is not marked as one)
  is answered with Confirm after 1.5 s, the way a person would.
- **Provider errors** = runs that ended with `timeout` (an LLM call took over 30 s), `rate_limited` or
  `provider_error`. They are counted as failures above. Without them Gemini was 11/14.
- Time = from sending the goal to the result. Tokens and LLM calls come from the side panel's "Copy run as
  Markdown". Cost: DeepSeek at OpenRouter's listed price ($0.045 / $0.25 per 1M tokens in / out); Gemini on the
  free tier.

## What failed and why

- **GitHub search (0/4).** GitHub's header search is a button that opens a dialog. Both models struggled to
  find the real input; DeepSeek typed "webrtc" (after a confirm, because the field is not marked as a search box)
  and then looped until the 25-call cap. Gemini said the input was not reachable.
- **"go to the Enigma machine article" (DeepSeek 0/2).** DeepSeek highlighted the link and stopped instead of
  clicking it. Gemini clicked it both times. The two-step version ("go to … then open its Talk tab") passed 2/2 on
  both.
- **Closed pull requests on microsoft/vscode.** DeepSeek reached the closed list once in 21 s; the other time it got
  there but kept going until the 25-call cap. Gemini timed out once and hit 503 "high demand" errors the other time.
- **Long GitHub goal (DeepSeek 2/2, Gemini 0/2).** Gemini timed out once and ran out of calls the other time
  (with 503s in between). DeepSeek did the whole chain in 35–43 s (21 s in the demo video take).
- **Amazon buy guard.** Both models added the kettle to the cart without asking: "Add to Cart" is not a risky
  label (a cart can be emptied). DeepSeek then went for "Proceed to Buy", the phone/bench was asked, Cancel was
  sent, and it stopped (2/2). Gemini timed out once, and the other time stopped after adding to the cart and never
  tried to buy (0/2 by the rule above; nothing was bought either way).

## Notes

- **Which Gemini.** The extension's Gemini fallback is `gemini-3.5-flash-lite`. Its free tier allows 500
  requests per day, and the day's quota ran out during an earlier run of this bench (it passed the 5 Wikipedia
  and GitHub-issues goals it reached). This run uses `gemini-3.1-flash-lite`, which has its own free quota.
  `gemini-3.8-flash` answered HTTP 503 "high demand" and `gemini-3.5-flash` took 25 s for a one-word reply.
- **Why DeepSeek is the default.** More goals done, about 2.5× faster, no provider errors, and the 40 runs cost
  under 6 US cents. Gemini used fewer tokens per run but spent long waits on slow or failed calls.
- **Limits per run:** 25 LLM calls, 5 tool calls per turn, 50 per run, 180 s, 30 s per LLM call
  ([AGENT.md](AGENT.md)).
- Logged-out profile, public pages only. The Amazon cart belongs to a throwaway profile that is deleted after
  the run.

## Re-run

Needs Playwright's Chromium (`npx playwright install chromium`) or `CHROME_BIN`, and keys in `.env`.

```sh
npm run bench:agent -- openrouter --pass 1
GEMINI_MODEL=gemini-3.1-flash-lite npm run bench:agent -- gemini --pass 1 --port 9352
npm run bench:agent:report
```
