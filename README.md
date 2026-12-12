# Phone Remote Extension

A Chrome extension (Manifest V3) that turns your phone into a remote for the current browser tab: media
controls, a scroll pad and a keyboard. Click the extension, scan the QR code, and the phone opens a web page
that connects **peer to peer** (WebRTC) to the extension. A small Cloudflare Worker only relays the connection
handshake.

There is no Chrome Web Store release. You load the extension unpacked from this repository.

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

[MIT](LICENSE)
