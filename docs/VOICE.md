# Voice commands (LLM): plan

Speak or type a command on the phone ("go back 30 seconds and turn it down a bit"). An LLM turns it into
JSON commands from the existing whitelist (`shared/protocol.js` `ACTIONS`), the reply streams back to the
phone while it arrives, and the extension runs the commands through the normal command path.

Also covers the EAG session 2 assignment: two models, streaming, schema-checked JSON with one retry, and a
results table (success, valid-JSON rate, latency, cost) in [RESULTS.md](RESULTS.md).

## Decisions

| Topic | Decision |
| --- | --- |
| Models | Gemini Flash (Google AI Studio API, free tier) and DeepSeek V4.1 Flash via OpenRouter (`deepseek/deepseek-v4.1-flash-1017`, paid, about $0.045 / $0.25 per 1M tokens in/out). No local model. |
| Where the LLM call runs | Service worker: it owns `chrome.storage` and the command router. The offscreen document only relays. |
| API keys | Entered by the user on an extension options page, kept in `chrome.storage.local`. Never in the repo, never sent to the phone, never logged. |
| Benchmark model | Gemini is benchmarked with `gemini-3.5-flash-lite` (free tier, paid $0.30 / $2.50 per 1M tokens in/out), not `gemini-3.8-flash`: that one is overloaded (503, 60 s timeouts) and its free quota is exhausted (429); flash-lite answers in about 1.4 s (owner, 2026-12-16). Thinking stays `low` (flash-lite accepts minimal, low, medium, high). It is also the extension's default Gemini model; another can be set on the options page (owner, 2026-12-16). |
| Gemini thinking | Set to the lowest level the default model allows (`low`) for latency; voice commands are short (owner, 2026-12-16). |
| Speech to text | On the phone: Web Speech API (`SpeechRecognition` / `webkitSpeechRecognition`). A text box is the fallback and is what the benchmark uses. |
| Privacy | Only the command text goes to the chosen provider. Gemini's free tier may use prompts to improve Google's products; the README says so. |

## Output schema

```json
{"reply": "Going back 30 seconds and lowering the volume",
 "commands": [{"action": "media.seekBy", "args": {"seconds": -30}},
              {"action": "media.volumeBy", "args": {"delta": -0.1}}]}
```

- `reply` first (string, at most 200 chars), so the phone can show readable text while the rest streams.
- `commands`: 0 to 5 items. `action` is an enum of `ACTIONS` minus `tab.list`, `scroll.by`, `scroll.fling`
  (gesture details). `tab.activate` is valid only with an id from the tab list sent with that request (titles and
  site names of the current window, no URLs); any other id fails validation and is retried. `args` is an object with optional
  `seconds`, `value`, `delta`, `dir`, `rate`, `to`, `text`, `key`, `count`, `factor`.
- An empty `commands` list with a `reply` means "not understood"; that is a valid answer.
- Providers enforce the schema where they can (Gemini `responseJsonSchema`, OpenRouter `response_format`
  `json_schema` with `strict: true` and `provider.require_parameters: true`), but the extension never trusts
  that.

## Validation and retry

Every reply, from either provider:
1. `JSON.parse`.
2. Shape check against the schema (types, required fields, limits, no extra top-level keys).
3. Every command through `validateCmd` from `shared/protocol.js` (the same check phone buttons get).

If any step fails: retry once, sending the model its previous output and the exact error. If the retry also
fails, nothing runs and the phone shows the error. Result object:
`{ok, reply, commands, attempts, error?, usage: {inputTokens, outputTokens}, timings: {firstTokenMs, totalMs}}`.

## Streaming path

```
phone --DC 'voice' {text}--> offscreen --port {kind:'voice', id, text}--> SW
SW: provider stream -> port {kind:'voice-delta', id, text, attempt} -> offscreen -> DC 'voice-delta' -> phone (shown live)
SW: validate (+ retry) -> port {kind:'voice-result', id, ...} -> DC 'voice-result' -> phone
SW: run each valid command through the router, in order, like a phone 'cmd'
```

New DataChannel message types in `shared/protocol.js`: `voice` (phone to laptop, `text` 1 to 500 chars),
`voice-delta` and `voice-result` (laptop to phone). One voice request at a time per session; a new one while
busy is refused. A failed command gives `voice-result` `ok:false` with no top-level `error`; the phone reads
the failure from `ran` (`{action, ok, error?, info?}`; `info` is only `no_history`). A provider HTTP 429 maps to `provider_error`; `rate_limited` means
the local limit. Rate limit: the existing per-message limiter plus at most 10 voice requests per minute.

## Benchmark

`scripts/voice-bench.js` runs the same core code in Node (keys from a gitignored `.env`) over
`test/voice/tasks.json`: 29 utterances with the expected commands (simple, multi-step, numbers in words,
ambiguous, and nonsense that should give no commands). Per model it records:
- success: the final commands equal the expected ones (order-sensitive, numbers within a small tolerance)
- valid JSON on the first attempt, and after the retry
- latency: time to first token and total (median and p90)
- cost: from token usage; Gemini free tier is $0, with its paid-tier price shown too

It writes the table to `docs/RESULTS.md`.

### Overload retry and fallback

If the provider fails with an overload or quota error (HTTP 429/503, "high demand", UNAVAILABLE,
RESOURCE_EXHAUSTED, overloaded), the extension waits 1.5 s and retries once. If that fails the same way and a key
for the other provider is saved, it runs once with that provider's default model and prefixes the reply with
"(via DeepSeek) " or "(via Gemini) ". At most 3 provider calls per request (a run that already used its
invalid-output retry is not repeated), all within the 30 s timeout. A fallback may follow a partly streamed attempt
that was already billed. Timeouts, auth errors (401/403), a 404 and invalid output are never retried this way. Once
retry text has reached the phone, later tries are not streamed; the final result carries the reply. A fallback
answer is noted in the options page's last-error line.

### Running the benchmark

1. `cp .env.example .env` and fill `GEMINI_API_KEY` and/or `OPENROUTER_API_KEY` (`.env` is gitignored; keys are never printed).
2. `npm run bench:voice -- [flags]`. Flags: `--models gemini,openrouter` (default both), `--limit N`,
   `--delay-ms` (default 4000, pause between calls for free-tier rate limits), `--timeout-ms` (default 60000
   per call, counted as a timeout), `--out` (default `docs/RESULTS.md`), `--dry-run` (fake provider that answers
   with each task's expected commands: no network, no keys; expect 100%).
3. Model override: env `GEMINI_MODEL` and/or `OPENROUTER_MODEL`, e.g.
   `GEMINI_MODEL=gemini-3.5-flash-lite npm run bench:voice`. Unset means the defaults in `extension/llm/`; a blank or
   malformed id is an error. The ids used are listed in the results header. Add a `PRICES` entry for a new model.
4. Calls run one at a time. On HTTP 429 or 503 the task is re-run after 5 s, then 15 s (up to 2 extra tries);
   only the final attempt counts. Raw runs go to `test/voice/last-run.json` (never contains keys).

## Mic on iPhone

The mic uses WebKit's `SpeechRecognition` (Safari, and Brave on iOS, which is WebKit too). Owner report
(2026-12-16): sometimes "Listening…" shows but no words ever appear. Findings:

- The page plays no audio and holds no audio session: the wake lock is `navigator.wakeLock` only (no silent
  video or `AudioContext`), `haptic()` is `navigator.vibrate` (absent on iOS), and WebRTC is data channel only.
- Known WebKit behaviour: a recognizer can go deaf with no result, no error and no `end` event, typically when
  started right after another one, or after other audio changed the audio session (WebKit bug 317741, fixed
  in WebKit in 2026; web-speech-api issue 96). On iOS 18 results may never be final and the last interim can be
  empty.
- The phone therefore runs one recognizer at a time: a new tap waits until the previous one has ended plus 1 s
  ("Mic is still closing…"; 3 s if its `end` never comes), it never calls `abort()` on a recognizer that already
  ended or errored, the English retry (unsupported phone language) starts only after the first one's `end`, it
  keeps the last non-empty words, and Stop finishes once with what was heard after 2.5 s even if iOS never sends
  `end`.

The Voice tab shows a small mic log line (version, tap counter `n=`, language, event names and timings in ms) for diagnosis: screenshot
it after a failed tap. It never contains what was said, only lengths.

If the mic still fails:
1. Wait a second and tap again, or tap the text box and use the keyboard's dictation key (the keyboard mic).
2. Settings → Apps → Safari → Microphone → Allow, so Safari does not ask again on every page load.
3. Settings → General → Keyboard → Enable Dictation must be on (otherwise the error says so).
4. Brave on iOS is a separate app on WebKit: if it never works there, use Safari (WebKit bug 239816).

## Tasks (one PR each, base `development`, soft 300 lines)

| Task | Branch | Content | Depends on |
| --- | --- | --- | --- |
| V1 | `feat/llm-core` | `extension/llm/`: schema + validation, Gemini and OpenRouter streaming clients (SSE parsing), run-with-one-retry. Unit tests with mocked `fetch`. Runs in both the SW and Node. | — |
| V2 | `feat/voice-benchmark` | `test/voice/tasks.json`, `scripts/voice-bench.js`, `docs/RESULTS.md` generator, `.env.example`. | V1 |
| V3 | `feat/voice-extension` | Protocol message types (+ `npm run sync`), options page for provider/keys, SW handler and offscreen relay, `host_permissions` for the two API hosts. | V1 |
| V4 | `feat/voice-phone` | Phone Voice screen: mic button, text fallback, live streamed reply, result and errors. | V3 |
| V5 | `docs/voice-results` | Run the benchmark with real keys, commit `docs/RESULTS.md`, README voice + privacy section, demo video link. | V2, V4 |

V2 and V3 can run in parallel.
