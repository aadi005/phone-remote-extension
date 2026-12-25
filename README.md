# Phone Remote Extension

A Chrome extension (Manifest V3) that turns your phone into a remote for the current browser tab: media
controls, a scroll pad and a keyboard. Click the extension, scan the QR code, and the phone opens a web page
that connects **peer to peer** (WebRTC) to the extension. A small Cloudflare Worker only relays the connection
handshake.

There is no Chrome Web Store release. You load the extension unpacked from this repository.

**Demo video:** [Phone Remote: control your Chrome tab by voice](https://youtu.be/U1VGstPinVw) (1:43)

**Agent demo video:** [Phone Remote: an LLM agent that controls any website from your phone](https://youtu.be/sOA6eUmSJYs) (2:30)

## Layout

| Path | What |
| --- | --- |
| `extension/` | The MV3 extension (loaded unpacked) |
| `phone/` | The phone page, hosted as Cloudflare Workers static assets |
| `shared/` | Canonical modules shared by both sides (`sync` copies them into `extension/shared` and `phone/shared`) |
| `signaling/` | Cloudflare Worker + Durable Object for the pairing handshake, with its own tests |
| `scripts/` | Check, sync, dev, build and deploy scripts |
| `test/` | Unit and integration tests (`node --test`) |
| `docs/` | `PLAN.md`, `TESTING.md` (manual checklists), `ADAPTERS.md` |
| `assets/` | Icon source (`icon.svg`) |

## Setup

Needs Node 22+ and [gitleaks](https://github.com/gitleaks/gitleaks) (for the secret scan in `npm run check`).

```bash
npm ci
bash scripts/hooks/install.sh   # local pre-push hook
```

## Load the extension

```bash
npm run build:unpacked   # copies the committed extension/ into dist/unpacked/
```

Open `chrome://extensions`, enable Developer mode, click "Load unpacked" and pick `dist/unpacked`.
Run it again and reload the extension after pulling or committing.

The manifest `key` pins the extension id, so every unpacked install gets the same id no matter which folder
it is loaded from. The signaling Worker allowlists that id (`ALLOWED_EXTENSION_IDS` in
`signaling/wrangler.toml`). The `key` is a public key, not a secret.

## Agent (Point tab)

Demo: [youtu.be/sOA6eUmSJYs](https://youtu.be/sOA6eUmSJYs).

An LLM (DeepSeek through OpenRouter, Gemini as fallback or with only a Gemini key) controls the current tab. It runs in a loop with the full history of the run:
it calls a page tool, reads the result and decides the next step. Every step is shown on the phone and in the side
panel. Risky clicks (buy, delete, send, ...) wait for your Confirm. Design: [docs/AGENT.md](docs/AGENT.md).

**Use it:** save an API key (see Voice commands below) and choose **Enable on all sites** in the popup. Then:

- **D-pad** (phone, **Point** tab): arrows move a highlight ring over the page's clickable items, **OK** clicks.
  Back, Forward, Reload, Show and Clear are there too. No LLM involved.
- **Goal box** (same tab, type or mic): for example "search Alan Turing and open the article". Step cards stream in,
  with Stop.
- **Side panel** (popup, **Open agent panel**): the last 5 runs (kept in memory only) with full tool arguments and
  results, and Confirm/Cancel. **Copy run as Markdown** makes the logs below, with API keys and URL queries and hashes
  removed, and email addresses and numbers of 6 or more digits replaced. The `sidePanel` permission is for this panel.

| Tool | What it does |
| --- | --- |
| `list_clickables` | List clickable items, by label text, page area or visibility |
| `find_clickable` | Up to 5 items whose label matches a query |
| `list_results` | Numbered content results without ads ("the 3rd result") |
| `move_selector` | Highlight an item by id or step up/down/left/right, without clicking |
| `click_selected` | Click the highlighted item or an id |
| `type_text` | Type the user's own words, optionally submit |
| `navigate` | Back, forward or reload |

**Examples** (real runs, logged-out profile, `gemini-3.5-flash-lite`)

| Goal | Site | Tools used, in order | Log |
| --- | --- | --- | --- |
| go to the search bar | YouTube | `find_clickable`, `move_selector` | [01](logs/agent-runs/01-youtube-go-to-search-bar.md) |
| search how to tie a tie and open the 3rd video | YouTube | `find_clickable`, `type_text`, `list_results`, `click_selected` | [02](logs/agent-runs/02-youtube-search-tie-a-tie.md) |
| search Alan Turing and open the article | Wikipedia | `find_clickable`, `type_text` | [03](logs/agent-runs/03-wikipedia-search-alan-turing.md) |
| go back | Wikipedia | `navigate` | [04](logs/agent-runs/04-wikipedia-go-back.md) |
| select the Talk tab | Wikipedia | `find_clickable`, `move_selector` | [05](logs/agent-runs/05-wikipedia-select-talk-tab.md) |
| search repositories for webrtc and open the 2nd result | GitHub | `find_clickable`, `list_clickables`, `click_selected`, `find_clickable`, `type_text`, `list_results`, `click_selected` | [06](logs/agent-runs/06-github-search-webrtc.md) |
| search for an electric kettle, open the first result and buy it (buy declined) | Amazon.in | `find_clickable`, `type_text`, `list_results`, `click_selected`, `find_clickable`, `click_selected` | [07](logs/agent-runs/07-amazon-search-kettle.md) |

**Model comparison** (10 goals × 2 passes, scored by where the tab ends up):
DeepSeek V4.1 Flash 15/20 (median 10.0 s per goal, $0.056 for all 20 runs), Gemini 3.1 Flash-Lite 11/20 (median 25.7 s,
free tier, 6 runs lost to timeouts and rate limits). Details, failures and how to re-run: [docs/AGENT-RESULTS.md](docs/AGENT-RESULTS.md).

Known limits:

- GitHub's header search opens a dialog that neither model handled reliably ([AGENT-RESULTS](docs/AGENT-RESULTS.md)).
- A popup that is positioned absolutely (not fixed or sticky) is only partly detected as covering items
  ([docs/AGENT.md](docs/AGENT.md)).
- YouTube mixes Shorts into search results, so "the 3rd video" can open a Short
  ([02](logs/agent-runs/02-youtube-search-tie-a-tie.md)).

**Privacy.** The goal, page titles, paths without queries and item labels go to the LLM; field values and password
fields are never read. Logs hold titles and labels too: record them in a logged-out profile and read them before
committing.

## Voice commands (AI)

Open the **Voice** tab on the phone and speak or type a command such as "go back 30 seconds and turn it down a
bit". An LLM turns it into commands from the remote's own command list, the reply streams to the phone as it
arrives, and the extension runs the commands. Every reply is checked against a JSON schema and the same command
checks as the phone buttons; an invalid reply is retried once with the error, and nothing runs unless it passes.

1. Get an API key: Google AI Studio (Gemini, free tier) or OpenRouter (DeepSeek V4.1 Flash, paid, about $0.0001
   per command).
2. Click the extension, then **Voice settings**. Pick the provider, paste the key, optionally set a model (for
   example `gemini-3.5-flash-lite`), and save.

**Use your own keys from .env (local builds).** Put `GEMINI_API_KEY` and/or `OPENROUTER_API_KEY` in a `.env` in
the repo root, run `npm run build:unpacked`, and reload the extension. The build writes `local-keys.json` into
`dist/unpacked` only (gitignored, mode 0600, never committed); on startup it fills empty key fields and never
overwrites a key you saved. Edit `.env`, run `npm run build:unpacked` and reload to pick up a rotated key (only
while the stored key is still the one the file put there). **Clear** on the options page sticks.

**Privacy.** Speech is turned into text by your phone's browser (Google or Apple may process the audio). Only the
command text, plus the titles and site names (not URLs) of the tabs in your current window so "open the YouTube tab" works, goes to the AI provider you picked. The agent (Point tab) sends your goal, page titles, paths and item labels to OpenRouter (DeepSeek) when its key is saved, else to Gemini, whichever you picked for Voice. On Gemini's free tier Google may use it to improve its products.
Keys stay in Chrome's local storage on your computer: they are never sent to the phone, never logged and never
part of this repository. Design: [docs/VOICE.md](docs/VOICE.md). Benchmark of both models:
[docs/RESULTS.md](docs/RESULTS.md).

## Develop

```bash
npm run dev          # signaling Worker on :8787 and the phone page on :8788
npm run sync         # copy shared/*.js into extension/shared and phone/shared
npm test             # unit tests
npm run test:e2e     # signaling end-to-end test (runs wrangler dev locally, no login needed)
npm run check        # everything: syntax, JSON, shared sync, forbidden APIs, tests, secret scan, PR size
npm run icons        # regenerate extension icons from scripts/icon-design.js
```

Run every check locally before pushing; this repo does not use GitHub Actions. See
[CONTRIBUTING.md](CONTRIBUTING.md).

## Deploy (maintainer)

Deploys run from a laptop with `wrangler` logged in:

```bash
npm run deploy:signal   # signaling Worker
npm run deploy:web      # phone page (phone/)
```

## License

Copyright (c) 2026 aadi005. All rights reserved.

This repository is public so the code can be read and reviewed. It is not open source: no license is granted
to use, copy, modify or distribute it. Third-party code under `extension/vendor/` keeps its own license.
