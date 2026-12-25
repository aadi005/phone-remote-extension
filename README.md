# Phone Remote Extension

A Chrome extension (Manifest V3) that turns your phone into a remote for the current browser tab: media
controls, a scroll pad and a keyboard. Click the extension, scan the QR code, and the phone opens a web page
that connects **peer to peer** (WebRTC) to the extension. A small Cloudflare Worker only relays the connection
handshake.

There is no Chrome Web Store release. You load the extension unpacked from this repository.

**Demo video:** [Phone Remote: control your Chrome tab by voice](https://youtu.be/U1VGstPinVw) (1:43)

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

## Point (D-pad)

The phone's **Point** tab moves a highlight ring over the page's clickable items with arrow buttons; **OK** clicks
the highlighted one. It needs access to the site, like the other controls.

## Agent panel

In the popup, **Open agent panel** opens Chrome's side panel. It shows each run of the Point agent live: the model's
text, every tool call with its full arguments, every result, confirm prompts (with Confirm and Cancel) and the final
reply. **Copy run as Markdown** copies the whole run for the logs, with API keys and URL queries and hashes removed,
and email addresses and numbers of 6 or more digits replaced. The log contains page titles and item labels: record in
a logged-out profile and read it before committing.
The last 5 runs are kept in memory only. The `sidePanel` permission is for this panel.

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
command text, plus the titles and site names (not URLs) of the tabs in your current window so "open the YouTube tab" works, goes to the AI provider you picked; on Gemini's free tier Google may use it to improve its products.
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
