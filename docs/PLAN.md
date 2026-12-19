# PLAN.md — Phone Remote

A Manifest V3 Chrome extension that turns your phone into a remote for the current browser tab: media controls, a scroll pad and a keyboard. You click the extension, scan a QR code, and the phone opens an HTTPS web page. That page connects **peer to peer** to the extension with **WebRTC**. Users install nothing besides the extension.

- **Repo:** github.com/aadi005/phone-remote-extension (public, all rights reserved)
- **Stack:** vanilla JS, MV3, no bundler. `wrangler` is used only to run and deploy the Cloudflare parts. Node 22+ for local tests.
- **Hosting (free only):** Cloudflare Pages for the phone page and privacy policy. A Cloudflare Worker plus a Durable Object (SQLite-backed, free plan) for signaling.
- **Never use GitHub Actions.** Deploy with `wrangler` from the laptop. Run all checks locally (`npm run check`). Do not connect Pages to Git for builds; use direct upload.

---

## 1. Architecture

### 1.1 Decisions (fixed)

| Topic | Decision |
|---|---|
| Transport | WebRTC DataChannel, phone page ↔ extension offscreen document, peer to peer. |
| NAT traversal | Public STUN only: `stun:stun.l.google.com:19302` and `stun:stun.cloudflare.com:3478`. **No TURN.** If P2P fails, the phone shows a clear "Couldn't connect directly" screen with tips. |
| Signaling | Cloudflare Worker plus one Durable Object per pairing room, using the WebSocket Hibernation API. It relays only the SDP offer and answer, then both sides disconnect from it. |
| Phone page | Static site on Cloudflare Pages (HTTPS), `https://<project>.pages.dev`. |
| Distribution | Unpacked extension loaded from GitHub (no Chrome Web Store release). All JS ships in the extension folder; no eval, no remote code. |

### 1.2 Topology

```
 Phone (HTTPS page on Pages)                         Laptop Chrome
 ┌──────────────────────────┐                        ┌──────────────────────────────────────┐
 │ phone/ app.js             │                        │ popup (QR, status)   ─ ephemeral ─   │
 │  signaling.js  rtc.js    │                        │        │ runtime msgs                │
 └──────┬─────────────▲─────┘                        │ service worker (router, perms,       │
        │ wss (SDP)   │                              │   offscreen lifecycle)               │
        ▼             │ DataChannel (DTLS, P2P)      │        ▲ runtime Port "offscreen"    │
 ┌──────────────────┐ │                              │        ▼                             │
 │ CF Worker /ws    │ └────────────────────────────▶ │ offscreen doc (WEB_RTC):             │
 │  → DO Room(room) │ ◀── wss (SDP) ──────────────── │   signaling WS + RTCPeerConnection   │
 └──────────────────┘   (closed after DC opens)      │        │ SW → chrome.tabs.sendMessage │
                                                     │ content scripts (ISOLATED) ⇄ MAIN    │
                                                     └──────────────────────────────────────┘
```

**Flow:**
1. The popup starts a session.
2. The service worker (SW) creates the offscreen document.
3. The offscreen document opens `wss://signal…/ws?room=R&role=host&token=…`.
4. The popup shows a QR code for `https://<pages>/#r=R&k=K`.
5. The phone opens the page and connects to signaling as `phone`.
6. The Durable Object (DO) notifies the host.
7. The host sends an offer with a MAC. The phone checks the MAC and sends back an answer with a MAC.
8. ICE runs and the DataChannel opens.
9. Both sides prove they hold `K` over the DataChannel.
10. Both sides close their signaling sockets.
11. Commands then flow phone → DataChannel → offscreen → SW → tab.

---

## 2. MV3 runtime design

### 2.1 Why an offscreen document

`RTCPeerConnection` does not exist in service workers. The popup closes whenever it loses focus. So the peer connection lives in an **offscreen document**:

```js
chrome.offscreen.createDocument({
  url: 'offscreen/offscreen.html',
  reasons: ['WEB_RTC'],
  justification: 'Holds the WebRTC peer connection to the user\'s paired phone remote.'
});
```

Facts the design relies on:
- Only one offscreen document can exist per extension.
- An offscreen document can use DOM and web APIs such as WebSocket, RTCPeerConnection and WebCrypto, but the **only** extension API it can use is `chrome.runtime`. It cannot call `chrome.tabs` or `chrome.storage`, so the SW does all tab work.
- Only `AUDIO_PLAYBACK` imposes a lifetime limit. `WEB_RTC` documents live until they are closed.
- Use `chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']})` (Chrome 116+) to check whether the document exists. Guard creation with a module-level `creating` promise so concurrent calls cannot race.

### 2.2 Who owns what

| Context | Responsibilities | State |
|---|---|---|
| **Popup** (`popup/`) | Start/End/Resume session, render QR, show status and P2P diagnostics, permission buttons ("Enable on this site", "Enable on all sites"), dev overrides panel (unpacked builds only). | None. Reads everything from the SW. **Closing it has no effect.** |
| **Service worker** (`background/`) | Session lifecycle, create/close the offscreen document, command router to tabs, target-tab selection, injection, permissions and dynamic content-script registration, relaying state from content scripts to the offscreen document. | `chrome.storage.session`: `{session:{room,k,createdAt,phase}, mediaFrameByTab}`. `chrome.storage.local`: settings, remembered devices (Phase 3). |
| **Offscreen doc** (`offscreen/`) | Signaling WS client (host), RTCPeerConnection (offerer), SDP MAC signing and checking, DataChannel auth, command rate limit, heartbeat to the SW. | In memory only. Gets `{room,k}` from the SW on startup over the port. |
| **Content scripts** (`content/`, `main-world/`) | Execute media, scroll and keyboard commands; report state. | Per page. |

### 2.3 Messaging

- **Offscreen ↔ SW:** a long-lived port. The offscreen document runs `chrome.runtime.connect({name:'offscreen'})`.
  - Offscreen → SW: `{kind:'hello'}`, `{kind:'phase', phase, detail}`, `{kind:'cmd', id, action, args}`, `{kind:'heartbeat'}`, `{kind:'diag', candidates, selectedPair}`, `{kind:'voice', id, text}` (see `docs/VOICE.md`).
  - SW → offscreen: `{kind:'init', room, k, config}`, `{kind:'ack', id, ok, error?}`, `{kind:'state', state}`, `{kind:'voice-delta', id, text, attempt}`, `{kind:'voice-result', id, ok, reply?, ran?, error?}`, `{kind:'end'}`, `{kind:'resume'}`.
  - If the SW restarts, the port disconnects. The offscreen document reconnects the port right away (retrying every 1 s) and sends `hello`. The SW re-sends `init`.
- **Popup ↔ SW:**
  - `chrome.runtime.sendMessage({type:'getStatus'|'startSession'|'endSession'|'resumeSession'|'newQr'|'grantSite'|'grantAll'|'setDevOverrides'})`.
  - Live updates go over a `chrome.runtime.connect({name:'popup'})` port.
  - Permission requests (`chrome.permissions.request`) are called **in the popup**, because they need a user gesture. The popup then tells the SW to register content scripts.
- **SW ↔ content:** `chrome.tabs.sendMessage(tabId, {pr:'cmd', action, args}, {frameId})` with replies `{ok, error?, info?}`. Content scripts send state with `chrome.runtime.sendMessage({pr:'state', state})`.

### 2.4 Lifetimes

- **Create the offscreen document** on `startSession` or `resumeSession`, or on SW startup if `storage.session.session.phase` is `waiting` or `connected` (for example after an extension reload).
- **Close it (`chrome.offscreen.closeDocument`)** on End session, or when the waiting window (10 min with no phone) expires. The session then becomes **dormant**: `{room,k}` stay in `storage.session`, and the popup shows "Resume".
- **SW keepalive:** while the offscreen document's phase is not `idle`, it sends `heartbeat` over the port every **20 s**. Each extension message resets the SW's 30 s idle timer. Commands from the phone also wake the SW. Set `minimum_chrome_version: "116"`.
- **Browser restart:** `storage.session` is cleared, so the session ends and the phone must rescan. Phase 3 "remembered devices" removes the rescan.

### 2.5 Session state machine (offscreen document)

```
idle ─start─▶ waiting (signaling WS open, room joined as host)
waiting ─peer-joined─▶ negotiating (offer+MAC sent) ─answer verified─▶ connecting (ICE)
connecting ─DC open─▶ authenticating ─proof ok─▶ connected (signaling WS closed)
connecting ─20 s timeout / ICE failed─▶ p2p_failed (tell phone via signaling, stay in room for "Try again")
connected ─DC close / ICE failed─▶ waiting (reopen signaling to the same room; 10 min window)
waiting ─10 min no phone─▶ dormant (offscreen closed; popup offers Resume)
any ─End session─▶ idle (offscreen closed, session deleted)
```

On `iceConnectionState === 'disconnected'`, wait 5 s before treating it as failed. Wi-Fi blips often recover on their own.

---

## 3. Pairing and security

### 3.1 Secrets

- `room`: 16 random bytes, base64url (22 characters). Used publicly as the DO name.
- `k`: 32 random bytes, base64url (43 characters). Shared secret. **Never sent to any server.**
- QR URL: `https://<pages>/#r=<room>&k=<k>`. The fragment is never sent to Pages and never appears in `Referer`. The phone page reads it, stores it in `sessionStorage` (so it survives a refresh), and removes it from the address bar with `history.replaceState`.

### 3.2 Derived values (`shared/pairing.js`, HMAC-SHA256 via WebCrypto, parts joined with `\n`)

| Value | Formula | Purpose |
|---|---|---|
| `joinToken` | `HMAC(k, "join", room)` | Admission to the signaling room. Room-id guessers without `k` are rejected. |
| `sdpMac` | `HMAC(k, "sdp", room, role, type, sdp)` over the **exact SDP string** | **Binds the DTLS fingerprints** (inside the SDP) to `k`. A malicious or compromised signaling server, or anyone who knows the room id, cannot swap in its own fingerprint to sit in the middle. |
| `dcProof` | `HMAC(k, "dc", room, role, myNonce, peerNonce)` | Application-level mutual auth on the DataChannel (defense in depth). |
| `homeRoom` (Phase 3) | `b64url(HMAC(k, "home"))[:22]` | Stable room for remembered devices. |

The signaling server sees `joinToken`, so it could join a room itself. It still cannot produce a valid `sdpMac` or `dcProof`, so the attack fails at the MAC check. Checks use `crypto.subtle.verify`, which is constant time.

### 3.3 DataChannel auth handshake

Both sides send `{type:'auth', nonce}` (16 random bytes). Each side then answers with `{type:'proof', mac: dcProof(...)}`. Each side verifies the other's proof. Until verification passes, any other message is ignored, and after 5 s the channel is closed. Only after `auth-ok` does the offscreen document forward commands to the SW.

### 3.4 Other protections

- **One phone per session** (MVP). A second phone is refused by the DO. A new phone joining replaces the old socket only if its `joinToken` is valid; for example, the same phone refreshing.
- **Command rate limit** in the offscreen document: 120 messages/s. **Command allowlist**: the phone cannot cause any code to run, only the allowlisted actions.
- **Ending a session:** "End session" wipes `k`. "New QR" (`newQr`) generates a new `room`/`k` and drops the current phone.
- **Popup notice:** "Anyone who sees this QR can control this tab". Use "New QR" if the screen was shared.

### 3.5 Reconnect behaviour

| Event | Behaviour |
|---|---|
| Phone page refresh | Reads `{room,k}` from `sessionStorage` and rejoins the room. The extension is in `waiting` (the DataChannel close triggered it). A new offer is made. No rescan. |
| Laptop sleep/wake | ICE fails. The offscreen document goes to `waiting` and reopens signaling. The phone (reconnect loop) rejoins. If more than 10 minutes pass, the session goes dormant and the phone shows "Laptop isn't listening — click the extension icon → Resume". |
| Phone retry policy | When the host is absent (close code 4004), retry at 3, 6, 12, 24, 30, 30, … s, capped at 10 min in total, then offer a manual "Retry" button. This bounds signaling cost. |
| Chrome restart | Session gone; rescan. (Phase 3: remembered devices.) |
| **Phase 3: remembered devices** | Checkbox "Remember this laptop" on the phone. The pairing `{label, k}` goes into phone `localStorage` and extension `chrome.storage.local`. The popup's "Start remote" listens on `homeRoom(k)` for each remembered device (or one "home" listener at a time). The phone, installed as a PWA, opens straight to that room. The device list in the popup has "Forget" buttons. |

---

## 4. Signaling service (`signaling/`)

### 4.1 Endpoints (Worker `src/index.js`)

| Method/path | Behaviour |
|---|---|
| `GET /health` | `{"ok":true}`. CORS: `Access-Control-Allow-Origin` echoes the origin if it is allowed. |
| `GET /ws?room=<22>&role=host\|phone&token=<43>` + `Upgrade: websocket` | Worker checks: Upgrade header; `room`/`token` regexes; `role` enum; **`Origin` in `ALLOWED_ORIGINS`**; per-IP rate limit. It then calls `env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(request)`. Rejects with 400, 403 or 429 before touching the DO. |
| anything else | 404 |

`ALLOWED_ORIGINS` is a wrangler var, comma-separated:
- prod: `https://<project>.pages.dev,chrome-extension://<STORE_ID>`
- dev env: adds `http://localhost:8788`, `https://dev.<project>.pages.dev`, `chrome-extension://<UNPACKED_ID>`

Pin the unpacked ID to the Store ID by copying the Store public key into manifest `"key"` after the first upload. Origin checks only stop browser-based abuse; the real protection is the HMAC (§3).

### 4.2 Durable Object `Room` (`src/room.js`, SQLite-backed class, Hibernation API)

- `fetch(req)`: validates the token rule, then `this.ctx.acceptWebSocket(server, [role])` (**never** `ws.accept()`). State goes in `ws.serializeAttachment({role, token, joinedAt, msgCount})`. **No storage reads or writes** except the alarm.
  - `role=host`: if a host socket exists with a different token → 4001. If it has the same token → replace (close the old one with 4009). Otherwise accept. Arm the alarm.
  - `role=phone`: no host → accept, send `{t:'error',code:'host_absent'}`, close 4004. Token ≠ host attachment token → 4001. Phone already present → replace (4009). Otherwise accept, send `{t:'joined'}` to the phone and `{t:'peer-joined'}` to the host. Re-arm the alarm.
- `webSocketMessage(ws, data)`: string only, at most 16 KB, at most 40 messages per socket (else 4029). Parse with `validateClientMsg`. **Relay** `offer`/`answer`/`p2p-failed`/`bye` unchanged to the other role. The DO never inspects SDP.
- `webSocketClose` / `webSocketError`: notify the peer with `{t:'peer-left'}`.
- `alarm()`: 15 min after the last join, close all sockets with 4008. Since there is no stored data, the DO is evicted cleanly.
- `this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping','pong'))` handles the host's 30 s keepalive while it waits. This costs no duration.
- Room logic (role and admission rules, limits) lives in **pure functions** in `src/room-logic.js` so `node:test` can unit-test it.

`wrangler.toml` (sketch):
```toml
name = "phone-remote-signal"
main = "src/index.js"
compatibility_date = "2026-11-01"
[[durable_objects.bindings]]
name = "ROOMS"
class_name = "Room"
[[migrations]]
tag = "v1"
new_sqlite_classes = ["Room"]
[vars]
ALLOWED_ORIGINS = "https://<project>.pages.dev,chrome-extension://<STORE_ID>"
# Rate limiting binding (verify free-plan availability at implementation time; fallback below)
[[ratelimits]]
name = "IP_LIMITER"
namespace_id = "1001"
simple = { limit = 20, period = 60 }
[env.dev]
# same bindings; ALLOWED_ORIGINS includes localhost + dev preview + unpacked extension id
```

If the rate-limit binding is not on the free plan, use a per-isolate in-memory token bucket keyed on `CF-Connecting-IP`. It is best effort but costs nothing. Requires wrangler 4.36 or later for `ratelimits`.

### 4.3 Signaling message schema (`shared/signal.js`)

Client → DO (relayed):
```json
{"t":"offer",  "sdp":"<string ≤ 12000>", "mac":"<b64url 43>"}
{"t":"answer", "sdp":"<string ≤ 12000>", "mac":"<b64url 43>"}
{"t":"p2p-failed", "reason":"timeout|ice_failed"}
{"t":"bye"}
```
DO → client: `{"t":"joined"}`, `{"t":"peer-joined"}`, `{"t":"peer-left"}`, `{"t":"error","code":"host_absent|bad_token|rate_limited|too_large|bad_message"}`.

Close codes: `4000` bad request, `4001` bad token, `4004` host absent, `4008` room expired, `4009` replaced, `4029` rate limited / too many messages.

**Non-trickle ICE:** wait for `iceGatheringState === 'complete'` (or 3 s, whichever is first) and send one SDP with all candidates. This keeps signaling to about 2 relayed messages per pairing.

### 4.4 Free-tier budget (worst case: incoming WebSocket messages counted 1:1)

Free limits verified December 2026:
- Workers: 100,000 requests/day.
- Durable Objects: 100,000 requests/day (HTTP, WebSocket connects, incoming WebSocket messages, alarms), 13,000 GB-s/day duration, SQLite 100k rows written/day, 5 M rows read/day, 5 GB storage.
- Limits reset at 00:00 UTC. When a limit is exceeded, operations fail with an error; there is no billing.
- Pages static requests are free and unlimited.

| Per pairing (or per reconnect) | Count |
|---|---|
| Worker requests | 2 (host and phone upgrades) |
| DO requests | 2 connects + ~4 messages (offer, answer, bye×2) + ~2 host keepalive pings + 1 alarm ≈ **9–11** |
| DO rows written | 1–2 (`setAlarm`) |
| DO duration | handlers take milliseconds and the object hibernates between events: < 0.1 GB-s (10 s at 128 MB = 1.25 GB-s even in a pessimistic case) |

**Capacity:** the DO request limit binds first, at about 100,000 / 11 ≈ **9,000 pairings or reconnects per day**. The Worker limit allows about 50k, rows about 50k, duration at least 10k. A class project with a few users uses well under 1%. Existing P2P sessions are **not affected** if signaling runs out of quota; only new pairings fail. The phone shows "Pairing service busy, try again later".

Rules that keep usage inside the limits:
- Hibernation API only.
- Non-trickle ICE.
- Close signaling after the DataChannel opens.
- No polling.
- Bounded phone retries (§3.5) and a bounded host waiting window (10 min).
- Per-IP limit of 20 upgrades/min.
- Per-socket message cap.
- No storage except alarms.

---

## 5. DataChannel protocol (`shared/protocol.js`)

- One reliable, ordered channel `"remote"` created by the host. (Later optimisation: a second unordered channel `{ordered:false, maxRetransmits:0}` for `scroll.by` only.)
- Envelope: `{ "v":1, "type":"…", "id":"optional", "payload":{} }`.

| type | direction | payload |
|---|---|---|
| `auth` / `proof` / `auth-ok` | both | see §3.3 |
| `cmd` | phone → ext | `{action, args}` (has `id`) |
| `ack` | ext → phone | `{ok, error?, info?}` (same `id`) |
| `voice` | phone → ext | `{text}` 1..500 chars, trimmed (has `id`; 10 per minute) |
| `voice-delta` | ext → phone | `{text ≤400, attempt 1\|2}` (same `id`) |
| `voice-result` | ext → phone | `{ok, reply? ≤200, ran? ≤5 of {action, ok, error?}, error? ∈ bad_text, busy, rate_limited, no_key, provider_error, invalid_output, timeout}` |
| `state` | ext → phone | see below |
| `ping` / `pong` | both | `{}`, every 10 s; 3 missed pings = dead link |
| `bye` | both | `{reason}` |

Actions and args:

| action | args |
|---|---|
| `media.toggle` / `media.play` / `media.pause` | — |
| `media.seekBy` | `{seconds}` (−3600..3600; the phone sends ±10) |
| `media.seekTo` | `{seconds}` |
| `media.volumeSet` | `{value:0..1}` |
| `media.volumeBy` | `{delta:-1..1}` |
| `media.muteToggle` | — |
| `media.rateBy` | `{dir:1\|-1}` (steps `[0.25,0.5,0.75,1,1.25,1.5,1.75,2,2.5,3]`) |
| `media.rateSet` | `{rate}` |
| `media.skipAd` / `media.next` / `media.prev` / `media.fullscreen` | — |
| `scroll.by` | `{dx, dy, g}` (clamped ±2000; `g` = gesture id) |
| `scroll.fling` | `{vx, vy, g}` (px/s) |
| `scroll.stop` | — |
| `scroll.page` | `{to:'up'\|'down'\|'top'\|'bottom'}` |
| `key.text` | `{text}` (≤ 1000 chars) |
| `key.special` | `{key:'Enter'\|'Backspace'\|'Delete'\|'Tab'\|'ShiftTab'\|'ArrowLeft'\|'ArrowRight'\|'ArrowUp'\|'ArrowDown'\|'Escape', count?:1..50}` |
| `tab.next` / `tab.prev` / `zoom.in` / `zoom.out` / `zoom.reset` | Phase 3 |

State payload:
```json
{"tabTitle":"…","site":"youtube|netflix|prime|spotify|generic|none","hasMedia":true,
 "title":"…","artist":"…","playing":true,"currentTime":63.2,"duration":600,
 "volume":0.8,"muted":false,"rate":1.25,"canSkipAd":false,"adPlaying":false,
 "focusEditable":true,"needsPermission":false}
```

Exports:
- `PROTOCOL_VERSION`, `MAX_MSG_BYTES = 4096`, `ACTIONS`, `RATE_STEPS`, `ERRORS`
- `encode(type,payload,id)`, `decode(raw)`, `validateCmd(msg)`, `nextRate(cur,dir)`

Error codes: `restricted_page`, `needs_permission`, `no_media`, `no_focused_field`, `autoplay_blocked`, `unsupported`, `main_unavailable`, `rate_limited`.

---

## 6. Executing commands in the page (unchanged in design)

### 6.1 Routing (SW `background/router.js`, `background/targets.js`)

- **Target tab:**
  - media: the audible tab in the last-focused window, otherwise any audible tab, otherwise the active tab of the last-focused window.
  - scroll/keys: the active tab of the last-focused window.
- **Frames:**
  - media → the frame that last reported `hasMedia && playing` (from `sender.frameId`, mirrored in `storage.session`), otherwise frame 0.
  - keys → all frames; only the frame where `document.hasFocus()` is true and the active element is editable acts and replies.
  - scroll → frame 0, or the focused frame.
- **Restricted pages** (`chrome://`, `chrome-extension://`, the Web Store) return `restricted_page`.
- If the tab's origin has no host permission, return `needs_permission`. The phone shows "Open the extension popup on the laptop and click *Enable on this site*".
- `ensureInjected(tabId)`: ping the content script. If it does not answer and permission exists, call `chrome.scripting.executeScript` with the core files (plus MAIN files on YouTube, Netflix and Spotify).

### 6.2 Content script core

- `content/core.js` defines `globalThis.PR`, guards against double load, runs the dispatcher and the MAIN bridge client.
- **Adapter interface:**
  ```js
  { id, priority, match(), getMedia?(), getState?(),
    actions:{ toggle?, play?, pause?, seekBy?, seekTo?, volumeSet?, volumeBy?, muteToggle?,
              rateBy?, rateSet?, skipAd?, next?, prev?, fullscreen? } }
  ```
  Each action returns `Promise<{ok, error?, info?}>`. If the site adapter lacks an action, the generic adapter's action is used.
- **MAIN world** is needed when page JS objects must be called: Netflix player API, YouTube `movie_player`, the Spotify media hook.
  - Static: `content_scripts[].world:"MAIN"` at `document_start` on the supported sites.
  - Dynamic re-inject: `chrome.scripting.executeScript({target:{tabId}, world:'MAIN', files:[...]})`.
  - Bridge: the isolated world dispatches `CustomEvent('__pr_req', {detail: JSON.stringify({nonce, method, args})})`. MAIN replies with `'__pr_res'`. The MAIN side exposes a fixed method table with no eval. Timeout 500 ms gives `main_unavailable`.
- **State reporter:** media events, debounced; `timeupdate` at most once per second; on `tabs.onActivated` the SW pulls state.

### 6.3 Generic HTML5 media

Score all `video, audio` elements, plus open shadow roots, plus elements captured by `media-hook-main.js`:
- playing: +1000
- visible area
- `readyState ≥ 2`: +100

Actions:
- `play()` rejection gives `autoplay_blocked`.
- Seeking is clamped to the media duration.
- Skip: click a visible button matching `/^skip( ad)?s?$/i`.

### 6.4 Site adapters

Selectors are starting points. Verify each on the live site and date it in a `SELECTORS` constant.

| Site | Approach |
|---|---|
| **YouTube** | MAIN: `#movie_player` API (`playVideo/pauseVideo/getPlayerState/seekTo/getCurrentTime/setVolume/mute/unMute/isMuted/setPlaybackRate/getAvailablePlaybackRates/nextVideo/previousVideo/getVideoData`). Skip ad: click `.ytp-skip-ad-button, .ytp-ad-skip-button-modern, .ytp-ad-skip-button`. `adPlaying` = `#movie_player.ad-showing`. Re-report state on `yt-navigate-finish`. |
| **Netflix** | **Never set `video.currentTime`** (it causes playback errors such as M7375). MAIN: `netflix.appContext.state.playerApp.getAPI().videoPlayer`, then `getVideoPlayerBySessionId(getAllPlayerSessionIds().at(-1))`, then `seek(ms)`/`play`/`pause`/`isPaused`/`getCurrentTime`/`getDuration`/`setVolume`/`setMuted`. Verify names first; wrap everything in try/catch. Next: `[data-uia="next-episode-seamless-button"]`. Skip intro/recap: `[data-uia="player-skip-intro"]`, `[data-uia="player-skip-recap"]`. Title: `[data-uia="video-title"]`. |
| **Prime Video** | Isolated world. The largest ready `<video>` in `.webPlayerSDKContainer`/`.rendererContainer`. Skip ad: `.atvwebplayersdk-adskipbutton`. Skip intro: `.atvwebplayersdk-skipelement-button`. Next: `.atvwebplayersdk-nextupcard-button`. Title: `.atvwebplayersdk-title-text`. |
| **Spotify** | UI buttons: `[data-testid="control-button-playpause"]`, `control-button-skip-forward`, `control-button-skip-back`, `volume-bar-toggle-mute-button`. Volume and seek: native value setter plus `input`/`change` events on `[data-testid="volume-bar"] input[type=range]` and `[data-testid="playback-progressbar"] input[type=range]`. Fallback is the hooked detached media element (`media-hook-main.js` wraps `HTMLMediaElement.prototype.play` at `document_start`). Rate: `unsupported`. |

**Fullscreen:** `requestFullscreen()` needs user activation, and remote commands have none. The default is `chrome.windows.update(winId,{state:'fullscreen'})` (no permission needed) plus a pseudo-fullscreen CSS class on the player (YouTube: the theater button `.ytp-size-button`). True fullscreen is only possible in the optional debugger mode (§12 T19).

### 6.5 Scrolling

- **Phone:** pointer deltas are batched per `requestAnimationFrame` into `scroll.by` (sensitivity 2.5×, natural scrolling toggle). On release, velocity over the last 100 ms is sent as `scroll.fling` if `|v| > 150 px/s`. `pointerdown` sends `scroll.stop`. Buttons for page up/down, top and bottom.
- **Laptop target, chosen once per gesture:**
  1. the scrollable ancestor of `document.activeElement` (if not body);
  2. otherwise `elementFromPoint(viewport center)` walking up through ancestors and shadow hosts. Scrollable means `scrollHeight > clientHeight + 1` and `overflowY ∈ {auto, scroll, overlay}`;
  3. otherwise `document.scrollingElement`.
- `scrollBy({behavior:'instant'})`, with **chaining** to the parent at a boundary.
- **Fling:** rAF momentum with `v *= 0.95^(dt/16.67)`; stop below 20 px/s or on `scroll.stop` or a new gesture.
- `PR.scroll.findScrollTarget(el, axis)` is pure and unit-tested.

### 6.6 Typing

| Approach | Pros | Cons |
|---|---|---|
| `execCommand('insertText')` (**primary**) | Works on input, textarea and contenteditable. Fires real `beforeinput`/`input`. Keeps the undo stack. Works with React/Vue. | Deprecated in spec (still supported in Chrome). Fails on Google Docs, canvas apps and `isTrusted` checks. |
| Native value setter + `InputEvent('input')` (**fallback** for input/textarea) | Works when `execCommand` fails; works with React. | No undo; caret handled manually; not for contenteditable. |
| `chrome.debugger` `Input.insertText` / `dispatchKeyEvent` (optional, Phase 4) | Trusted events, work everywhere. | `debugger` permission (strong warning plus Store scrutiny), "is debugging this browser" infobar, conflicts with DevTools. |

Special keys must be implemented by hand, because synthetic events are untrusted and the browser performs no default action:
- **Backspace / Delete:** `execCommand('delete')` / `execCommand('forwardDelete')`.
- **Enter:**
  - textarea and contenteditable: `insertLineBreak` / `insertParagraph`;
  - `<input>`: synthetic `keydown`/`keypress`/`keyup` (`keyCode 13`), then `form.requestSubmit()` if the keydown was not prevented.
- **Tab / Shift+Tab:** a manual focus cycle over focusable elements.
- **Arrows:**
  - inputs: adjust `selectionStart`/`selectionEnd`;
  - contenteditable: `getSelection().modify()`;
  - also dispatch a synthetic keydown.
- **Escape:** a synthetic keydown.
- **No focused field:** `no_focused_field`.

**Phone keyboard:**
- **Live mode (default):** `textdiff.diff(prev, next)` (common prefix and suffix, by code point) is sent as N×Backspace plus inserted text. This works with Android IMEs, autocorrect and dictation.
- **Send mode:** type the whole text, then press Send.
- A special-key grid.

---

## 7. Phone web app (`phone/`, HTTPS on Pages)

**What HTTPS gives us:**
- **`crypto.subtle`** for the HMACs. This is required: it exists only in secure contexts.
- **Wake Lock** (`navigator.wakeLock.request('screen')`) keeps the phone screen on while the remote is open. It is re-acquired on `visibilitychange`.
- **PWA:** `manifest.webmanifest` plus a small service worker that caches the app shell, so "Add to Home Screen" opens it full-screen (`display: standalone`). This pairs well with remembered devices.
- **Clipboard:** "Paste from phone" reads `navigator.clipboard.readText()` on a tap and sends it as `key.text`.

**UI:**
- Mobile first, dark theme, `touch-action: manipulation`, safe-area insets.
- Bottom tabs **Media | Scroll | Keyboard** from a tab registry (more tabs later).
- Touch targets at least 64 px.
- Haptics with `navigator.vibrate?.(10)`. Android only; iOS has no vibration and the call is feature-detected.
- Media tab: a now-playing card (title, progress, rate, volume). Skip-ad is highlighted when `canSkipAd`.
- Toasts for `ack` errors.

**Connection screens:** connecting steps ("Contacting laptop…" → "Connecting directly…" → "Connected"), plus three failure screens:
- **Couldn't connect directly** (P2P failure): tips are (1) put phone and laptop on the same Wi-Fi; (2) university and office Wi-Fi often blocks device-to-device traffic, so turn on your phone's hotspot and join it from the laptop; (3) turn off VPNs on both devices; (4) Try again. A "Details" disclosure shows the gathered candidate types and the failure reason.
- **Laptop isn't listening** (host absent or dormant): "Click the extension icon → Resume".
- **Pairing expired / invalid** (bad token): "Scan a new QR code".

**Static hardening (`phone/_headers`):**
- `Content-Security-Policy: default-src 'self'; connect-src 'self' wss://phone-remote-signal.<acct>.workers.dev; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'`
- `Referrer-Policy: no-referrer`

The dev branch gets an equivalent with the dev Worker URL.

**`phone/config.js`:** picks `SIGNAL_URL` by hostname:
- `localhost` → `ws://localhost:8787`
- `dev.<project>.pages.dev` → dev Worker
- otherwise → prod

Also holds `ICE_SERVERS`.

---

## 8. Permissions and Chrome Web Store readiness

### 8.1 Host permission options

| Option | Install warning | Review friction | UX |
|---|---|---|---|
| `<all_urls>` / `*://*/*` required | "Read and change all your data on all websites" | Broad host permissions get extra scrutiny and usually a longer review; needs a strong justification. | Works on every site immediately. |
| **Specific supported sites required + `optional_host_permissions: ["https://*/*","http://*/*"]` (CHOSEN)** | Lists only YouTube, Netflix, Prime Video, Amazon and Spotify | Narrower warning and an easier justification. Broad optional patterns may still be examined; justify them as user-initiated. | Supported sites work out of the box. Other sites need one click: "Enable on this site" (origin-specific `chrome.permissions.request`) or "Enable on all sites". |
| `activeTab` only | none | lowest | Granted only after a user gesture on the extension, per tab. Remote commands are not gestures, and switching tabs needs a new click. Too fragile as the main mechanism. |

**Chosen manifest (sketch):**
```json
{
  "manifest_version": 3,
  "name": "Phone Remote: Media, Scroll & Typing",
  "version": "0.1.0",
  "minimum_chrome_version": "116",
  "description": "Use your phone as a remote for the current tab: play/pause, seek, volume, scroll and type.",
  "action": { "default_popup": "popup/popup.html", "default_icon": { "16": "icons/16.png", "32": "icons/32.png" } },
  "icons": { "16": "icons/16.png", "48": "icons/48.png", "128": "icons/128.png" },
  "background": { "service_worker": "background/sw.js", "type": "module" },
  "permissions": ["offscreen", "storage", "scripting"],
  "host_permissions": [
    "*://*.youtube.com/*", "*://*.netflix.com/*", "*://*.primevideo.com/*",
    "*://www.amazon.com/*", "*://open.spotify.com/*"
  ],
  "optional_host_permissions": ["https://*/*", "http://*/*"],
  "content_scripts": [
    { "matches": ["*://*.youtube.com/*","*://*.netflix.com/*","*://*.primevideo.com/*","*://www.amazon.com/gp/video/*","*://open.spotify.com/*"],
      "all_frames": true, "run_at": "document_idle",
      "js": ["content/core.js","content/media-generic.js","content/scroll.js","content/keyboard.js"] },
    { "matches": ["*://*.youtube.com/*"], "js": ["content/adapters/youtube.js"] },
    { "matches": ["*://*.netflix.com/*"], "js": ["content/adapters/netflix.js"] },
    { "matches": ["*://*.primevideo.com/*","*://www.amazon.com/gp/video/*"], "js": ["content/adapters/prime.js"] },
    { "matches": ["*://open.spotify.com/*"], "js": ["content/adapters/spotify.js"] },
    { "matches": ["*://*.youtube.com/*"], "world": "MAIN", "run_at": "document_start", "js": ["main-world/bridge-main.js","main-world/youtube-main.js"] },
    { "matches": ["*://*.netflix.com/*"], "world": "MAIN", "run_at": "document_start", "js": ["main-world/bridge-main.js","main-world/netflix-main.js"] },
    { "matches": ["*://open.spotify.com/*"], "world": "MAIN", "run_at": "document_start", "js": ["main-world/bridge-main.js","main-world/media-hook-main.js"] }
  ],
  "content_security_policy": { "extension_pages": "script-src 'self'; object-src 'self'" }
}
```

- **Dynamic content scripts for granted origins:** `chrome.scripting.registerContentScripts([{id:'pr-generic', matches:<granted origins>, js:[core, generic, scroll, keyboard], allFrames:true, runAt:'document_idle', persistAcrossSessions:true}])`. Keep it updated from `chrome.permissions.onAdded/onRemoved`. Also inject into the current tab immediately after a grant.
- **Not requested:** `tabs` (host permissions already expose tab title/url for permitted origins; `tabs.query`/`update`/`setZoom` work without it), `alarms`, `debugger` (Phase 4 optional only, and best left out of the Store build), `nativeMessaging`.

### 8.2 Store compliance checklist

- **Single purpose (listing text):** "Control the media playback, scrolling and text input of your current browser tab from your phone."
- **Remote code:** every JS file is in the package (QR library vendored). No `eval`, `new Function`, `setTimeout(string)` or remote `<script>`. The phone page is a separate website and never loads into the extension. DataChannel messages are data limited to an allowlist and can never cause code to run. Dashboard answer: "No, I am not using remote code".
- **Permission justifications** (`store/permission-justifications.md`):
  - `offscreen`: holds the WebRTC connection to the user's phone (service workers cannot use WebRTC).
  - `scripting`: inject the remote-control script into tabs the user has enabled, and into the page context needed for player APIs.
  - `storage`: session pairing state and settings.
  - Host permissions: execute the user's remote commands on supported media sites.
  - Optional hosts: requested only when the user clicks "Enable on this site / all sites".
- **Privacy policy:** `phone/privacy.html`, hosted at `https://<project>.pages.dev/privacy.html`. It should state:
  - no account and no analytics;
  - commands and media metadata travel directly between the user's own devices over an encrypted WebRTC channel;
  - the signaling server temporarily relays connection descriptions, which contain IP addresses, and stores nothing (Cloudflare may keep standard request logs);
  - STUN servers (Google and Cloudflare) see IP addresses;
  - nothing is sold or shared.
  Data disclosure in the Store: "Website content" (page title and media title are sent to the user's own phone). Certify that data is not sold or used for unrelated purposes.

---

## 9. Repo layout

```
session1/
├── README.md  PLAN.md  TESTING.md  .gitignore (+ dist/, .wrangler/, node_modules/, test/pages/media/)
├── package.json                 # root, "type":"module"; devDeps: wrangler (pinned); scripts below
├── shared/                      # CANONICAL shared ESM (no DOM/Node-only APIs; WebCrypto OK)
│   ├── protocol.js              # DataChannel protocol + actions
│   ├── pairing.js               # ids, base64url, HMAC derivations, SDP MAC, DC proof, URL build/parse
│   └── signal.js                # signaling schema, limits, close codes, regexes
├── extension/                   # "Load unpacked" here; zipped for the Store
│   ├── manifest.json  config.js  icons/
│   ├── shared/                  # synced copy of /shared (check.sh verifies identical)
│   ├── background/  sw.js  session.js  offscreen-host.js  router.js  targets.js  permissions.js
│   ├── offscreen/   offscreen.html  offscreen.js  signaling-client.js  rtc-host.js  dc-auth.js
│   ├── popup/       popup.html  popup.css  popup.js
│   ├── vendor/      qrcode.js  qrcode.LICENSE  README.md
│   ├── content/     core.js  media-generic.js  scroll.js  keyboard.js  adapters/{youtube,netflix,prime,spotify}.js
│   └── main-world/  bridge-main.js  media-hook-main.js  youtube-main.js  netflix-main.js
├── phone/                        # deployed to Cloudflare Pages as-is
│   ├── index.html  styles.css  config.js  app.js  signaling.js  rtc.js  dc-auth.js
│   ├── media.js  scroll.js  keyboard.js  textdiff.js
│   ├── manifest.webmanifest  sw.js  icons/
│   ├── privacy.html  help.html  _headers
│   └── shared/                  # synced copy of /shared
├── signaling/
│   ├── wrangler.toml
│   ├── src/  index.js  room.js  room-logic.js  ratelimit.js
│   └── test/ room-logic.test.js  index.test.js  e2e.test.js
├── test/                        # root node:test suites
│   ├── protocol.test.js  pairing.test.js  signal.test.js  textdiff.test.js
│   ├── content-logic.test.js    # node:vm + DOM stubs (scroll target, media scoring, focus order)
│   └── shared-sync.test.js
├── test/pages/                  # media.html, typing.html, scroll.html (local dev only)
├── store/                       # listing.md, permission-justifications.md, screenshots/
└── scripts/
    ├── check.sh                 # sync check, node --check, manifest JSON, forbidden-API grep, tests, no-.github guard
    ├── sync-shared.sh           # cp shared/*.js → extension/shared, phone/shared
    ├── dev.sh                   # runs wrangler dev (8787) + pages dev (8788) on 0.0.0.0
    ├── deploy-signaling.sh      # check.sh && wrangler deploy [--env dev]
    ├── deploy-web.sh            # check.sh && wrangler pages deploy web --project-name <p> [--branch dev]
    └── package-extension.sh     # check.sh && zip extension/ → dist/phone-remote-<version>.zip
```

The signaling Worker imports `../../shared/*.js` directly; wrangler bundles it. The extension and web cannot reach outside their own roots, so they get synced copies, and the check fails if a copy drifts.

Root `package.json` scripts:
- `test`: `node --test test/ signaling/test/room-logic.test.js signaling/test/index.test.js`
- `test:e2e`: `node --test signaling/test/e2e.test.js` (spawns `wrangler dev --port 8799`, waits for `/health`, tests with Node 22's global `WebSocket`, then kills it)
- `check`: `bash scripts/check.sh`
- `dev`, `deploy:signal`, `deploy:web`, `package`

### 9.1 Local development

- **Desktop loop (fastest):**
  1. `npm run dev` starts `wrangler dev --ip 0.0.0.0 --port 8787` (local workerd with a local SQLite DO) and `wrangler pages dev web --ip 0.0.0.0 --port 8788`.
  2. Load `extension/` unpacked.
  3. In the popup's dev panel (shown only when `update_url` is absent from the manifest), set the phone origin to `http://localhost:8788` and signaling to `ws://localhost:8787`.
  4. Open the QR URL in a second Chrome window with device emulation. `localhost` counts as a secure context, so `crypto.subtle` works.
- **Real phone:** plain `http://<LAN-IP>:8788` is **not** a secure context, so `crypto.subtle` is missing and pairing fails. Use one of:
  - **A (recommended):** deploy dev copies, both free: `wrangler deploy --env dev` and `wrangler pages deploy web --branch dev`, which gives `https://dev.<project>.pages.dev`. Point the extension's dev overrides at them.
  - **B:** `cloudflared tunnel --url http://localhost:8788` plus a second tunnel for 8787 (free quick tunnels, HTTPS/WSS). The tunnel hostnames must be added to the dev `ALLOWED_ORIGINS`.

---

## 10. Testing plan

### 10.1 Automated (local only; `npm run check`)

- `shared` (Node 22 has WebCrypto): HMAC vectors are deterministic; `verifySdp` fails if one byte of the SDP or the room changes; URL parse/build round trip; `validateCmd` ranges; `nextRate` bounds; `validateClientMsg` rejects oversize and unknown types.
- `signaling/room-logic` (pure): host claim, host replace with the same/different token, phone with no host → `host_absent`, bad token, replacing a phone, message cap, alarm expiry.
- `signaling/index` (pure handler with fake env and DO stub): bad origin 403, bad room regex 400, rate-limited 429, valid request forwarded.
- `signaling/e2e` (`wrangler dev`): host connects; phone with a bad token is closed 4001; good phone → `peer-joined`; offer relayed exactly; 41st message gives 4029; phone without host gives 4004.
- `textdiff`, plus content-script pure logic in `node:vm`.
- `check.sh` greps the extension for `eval(`, `new Function`, `http://` / `https://` inside `<script src`, and `importScripts(` with a remote URL. It validates `manifest.json`, checks the shared copies are in sync, and fails if `.github/workflows` exists.
- WebRTC itself is tested manually (below). Automated browser E2E is out of scope.

### 10.2 Manual checklists (record results in `TESTING.md` with date and network)

**A. Pairing and P2P**
- [ ] QR → connected on home Wi-Fi.
- [ ] iPhone Safari and Android Chrome.
- [ ] Campus Wi-Fi (record pass/fail).
- [ ] iPhone hotspot and Android hotspot.
- [ ] Mobile data on the phone with the laptop on Wi-Fi (expect it may fail without TURN; check the failure screen).
- [ ] Phone refresh reconnects without a rescan.
- [ ] Laptop sleep for 2 min, wake: reconnects. After 15 min: "Resume" flow.
- [ ] Popup closed during use: no effect.
- [ ] Extension reload during a session: recovers or ends cleanly.
- [ ] Edited room id in the URL → bad token screen.
- [ ] Altered `k` → rejected at the SDP MAC check.
- [ ] Second phone refused.
- [ ] "New QR" disconnects the old phone.
- [ ] The signaling WS is closed once connected (DevTools Network on both sides).

**B. Permissions**
- [ ] Supported sites work right after install.
- [ ] Wikipedia gives a `needs_permission` toast; "Enable on this site" makes it work and persists after a browser restart.
- [ ] "Enable on all sites" works; revoking it in `chrome://extensions` removes it.

**C–D. Scroll and typing:** same items as before. Window, inner container, chaining, fling. Input, textarea, contenteditable, React input, Enter submit, Backspace, Tab, arrows, undo, Live mode with autocorrect.

**E–H. YouTube, Netflix (20 repeated seeks with no error), Prime Video, Spotify:** every action, state sync, ad/intro skip where it appears.

**I. Store readiness:**
- [ ] The packaged zip loads unpacked cleanly.
- [ ] The privacy page is reachable.
- [ ] No console errors.
- [ ] The install warning lists only the supported sites.

---

## 11. Milestones

| Milestone | Tasks | Exit criteria |
|---|---|---|
| M0: Foundations and P2P spike | T0, T1 | `check` green; the spike shows on which target networks P2P works (this decides how prominent the hotspot guidance must be) |
| **M1: MVP** | T2–T10 | Signaling deployed (dev and prod), QR pairing, authenticated DataChannel, generic media + scroll + typing; checklists A–D pass |
| M2: Site adapters | T11–T15 | Checklists E–H pass or known failures are documented |
| M3: Store-ready | T16–T18, T20 | Permission UX, tabs/zoom, PWA/Wake Lock, packaging, privacy policy, listing; checklist I passes |
| M4: Optional | T17 (remembered devices, if not done in M3), T19 | Opt-in features |

Order: T0 → T1 ∥ T2 → T3 ∥ T4 ∥ T5 → T6 → T7 → (T8 ∥ T9 ∥ T10) → (T11 ∥ T12 ∥ T13 ∥ T14) → T15 → (T16 ∥ T17 ∥ T18) → T20.

---

## 12. Tasks (for Sonnet subagents)

Every task ends with `npm run check` passing. Commit messages look like `T7: …`. Never add GitHub Actions.

**T0. Scaffolding.** Directory tree as in §9; root `package.json` (Node ≥ 22, wrangler pinned); `.gitignore`; `scripts/check.sh` and `scripts/sync-shared.sh`; README with "Setup / Dev / Deploy". *Acceptance:* `npm run check` passes on stub files; `npx wrangler --version` works.

**T1. P2P feasibility spike.** `phone/dev/spike.html`: two-tab manual SDP copy-paste using the STUN config, no signaling and no crypto. It shows the gathered candidate types and the result. Deploy it to the Pages dev branch. *Acceptance:* results table in `TESTING.md` for home Wi-Fi, campus Wi-Fi, iPhone hotspot, Android hotspot and phone-on-mobile-data, between laptop Chrome and the phone.

**T2. Shared modules** (`shared/protocol.js`, `shared/pairing.js`, `shared/signal.js` + tests).

`pairing.js` interface:
```js
b64u.encode(bytes)/decode(str); newSession() → {room, k}
hmac(k, ...parts) → Promise<string>; joinToken(k, room)
signSdp(k, room, role, type, sdp); verifySdp(k, room, role, type, sdp, mac) → Promise<bool>
dcProof(k, room, role, myNonce, peerNonce); verifyDcProof(...)
buildPhoneUrl(origin, room, k); parseFragment(hash) → {room,k}|null; homeRoom(k)
```
Also confirm whether the Workers rate-limit binding is available on the free plan.
*Acceptance:* tests in §10.1 pass in Node 22; the same files work in Chrome (imported by T5/T6).

**T3. Signaling Worker + DO** (`signaling/**`, `scripts/deploy-signaling.sh`). Implements §4. *Acceptance:*
- unit and e2e tests pass;
- `wrangler deploy --env dev` and the prod deploy succeed on the free account;
- `curl https://…/health` works;
- the DO class uses `new_sqlite_classes`;
- no `ws.accept()` anywhere (grep);
- the Cloudflare dashboard shows the expected request counts after one pairing (about 11 DO requests, logged in `TESTING.md`).

**T4. Vendor QR library.** `qrcode-generator` (Kazuhiko Arase, MIT) → `extension/vendor/qrcode.js` + LICENSE + README with version and sha256. Get it with `npm pack qrcode-generator` and extract into the scratch area; do not add it as a runtime dependency. *Acceptance:* the global `qrcode` exists; no network code.

**T5. Extension transport** (`background/sw.js, session.js, offscreen-host.js`, `offscreen/*`, `config.js`, `manifest.json`).

Interfaces:
- `session.start() / end() / resume() / newQr() / status()`
- `offscreen-host.ensure() / close()`
- Port messages as in §2.3.
- Offscreen: `rtc-host.js` exports `createHost({iceServers, onState, onMessage}) → {offer(): Promise<sdp>, acceptAnswer(sdp), send(obj), close()}`, using non-trickle ICE with a 3 s cap.
- `dc-auth.js` implements §3.3.

*Acceptance:*
- With dev signaling and the T6 phone page on desktop localhost, the DataChannel connects and passes auth.
- The signaling WS closes after connect.
- Closing the popup does not affect anything.
- The SW stays alive for 10 min connected (no "Service worker inactive" in `chrome://extensions`).
- Killing the SW via `chrome://serviceworker-internals` recovers the port without dropping the DataChannel.
- A tampered SDP is rejected.

**T6. Phone shell** (`phone/index.html, styles.css, config.js, app.js, signaling.js, rtc.js, dc-auth.js, help.html, _headers`).

Interfaces:
- `app.js` exports `sendCmd(action,args) → Promise<ack>` (3 s timeout), `onState(fn)`, `registerTab({id,label,mount})`, `toast()`, `haptic()`.
- Connection screens and retry policy as in §3.5 and §7.

*Acceptance:*
- Connects and survives a refresh (`sessionStorage`).
- The fragment is removed from the URL.
- Bad token → "Scan a new QR".
- With the host absent, the bounded retries happen and then the "Laptop isn't listening" screen.
- Forced ICE failure (empty `iceServers` across networks) shows "Couldn't connect directly" with tips within 20 s.
- Wake Lock is active while visible.

**T7. Popup** (`popup/*`). Start/End/Resume/New QR; canvas QR; phase display; P2P diagnostics; the "Anyone who sees this QR…" notice; dev overrides panel only for unpacked builds. *Acceptance:* the QR scans to the correct URL; the popup reflects every phase within 300 ms; no inline scripts.

**T8. Generic media** (`content/core.js`, `content/media-generic.js`, `background/router.js`, `background/targets.js`, `phone/media.js`). *Acceptance:* as in the original plan. Every action works on `test/pages/media.html` and an iframe-embedded video; state syncs within 1 s; `restricted_page` and `needs_permission` toasts appear.

**T9. Scroll** (`content/scroll.js`, `phone/scroll.js`). *Acceptance:* window, inner container, chaining, fling and stop work on `test/pages/scroll.html`, Gmail and Reddit; the `findScrollTarget` unit test passes.

**T10. Typing** (`content/keyboard.js`, `phone/keyboard.js`, `phone/textdiff.js`). *Acceptance:* checklist D passes; `textdiff` tests pass (append, mid-replace, delete, emoji, empty).

**T11–T14. Adapters:** YouTube (with `main-world/bridge-main.js` and `youtube-main.js`), Netflix (verify API names first; `grep "currentTime\s*="` on the Netflix adapter must find nothing), Prime Video, Spotify (with `media-hook-main.js`). *Acceptance:* checklists E–H.

**T15. Adapter robustness:** `SELECTORS` constants, the `PR.debug` flag, fallback to generic with `info:'fallback'`. *Acceptance:* a deliberately broken selector produces a graceful `unsupported` or fallback.

**T16. Permission UX** (`background/permissions.js`, popup buttons). Origin grant, all-sites grant, `registerContentScripts` sync, immediate injection after a grant, `needs_permission` flow. *Acceptance:* checklist B.

**T17. Remembered devices (optional M3/M4):** `homeRoom`, device list, "Remember this laptop", PWA start URL. *Acceptance:* after a Chrome restart, popup "Start" plus opening the PWA reconnects without scanning.

**T18. Tabs and zoom tab + PWA** (`phone/manifest.webmanifest`, `phone/sw.js`, the phone "Tabs" tab, router `tab.*`/`zoom.*` via `chrome.tabs.query/update/setZoom`). *Acceptance:* switching and zoom work; the PWA installs on Android and iOS.

**T19. Optional trusted-input mode** (`optional_permissions:["debugger"]`, kept out of the Store build by default). Uses `Input.insertText`, `Input.dispatchKeyEvent` and a true fullscreen key. *Acceptance:* typing works in Google Docs; the infobar is documented.

**T20. (dropped)** Store packaging: there is no Chrome Web Store release; users load the extension unpacked.
- The script: runs `check.sh`; refuses to package if `config.js` has localhost as the default or the manifest version equals the last packaged one (recorded in `dist/.last-version`); strips nothing beyond `extension/`; writes `dist/phone-remote-<version>.zip`; prints the sha256.

*Acceptance:* the zip loads; the privacy policy is live on Pages; the listing text states the single purpose; every permission has a justification.

---

## 13. Risks and limitations

| # | Risk | Mitigation |
|---|---|---|
| R1 | **No TURN: P2P fails** on symmetric NAT, CGNAT (phone on mobile data), or networks that block UDP. Same-Wi-Fi without hairpin NAT can also fail when host (mDNS) candidates are blocked. | The T1 spike measures it early. Clear failure screen and tips. **Phone hotspot as the documented fallback.** Diagnostics in the popup and phone. A future option is a user-supplied TURN server URL (not shipped, to stay free). |
| R2 | **Campus/corporate Wi-Fi client isolation** blocks device-to-device traffic (common on university networks). | Hotspot fallback, shown in the phone's failure screen and README. |
| R3 | Free-tier exhaustion (100k DO requests/day), possibly through abuse. | Budget in §4.4 (about 9k pairings/day); per-IP limits; message caps; only new pairings fail; resets 00:00 UTC; no billing on the free plan. |
| R4 | Malicious signaling or room-id guessing. | `joinToken` admission; HMAC-bound SDP (DTLS fingerprints); DataChannel proof; secret only in the fragment. |
| R5 | QR shoulder-surfing or screen sharing. | Notice in the popup; "New QR"; "End session"; one phone per session. |
| R6 | **Store review:** broad host permissions get extra scrutiny; `debugger` even more. | Specific required hosts plus optional broad hosts requested at runtime; justifications document; no `debugger` in the Store build. |
| R7 | Remote-code policy rejection ("Blue Argon"). | Vendored libraries; `check.sh` forbidden-API grep; command allowlist. |
| R8 | Offscreen or SW lifecycle changes in future Chrome versions. | Heartbeat, port recovery, state in `storage.session`, `minimum_chrome_version` 116. |
| R9 | DRM/player internals (Netflix crash on `currentTime`), sites changing selectors and APIs. | MAIN-world APIs in try/catch; centralised dated selectors; generic fallback. |
| R10 | Ad-skip and Terms of Service. | Only click the site's own visible "Skip" button when the user asks. No blocking, no auto-skip. README note. |
| R11 | User activation: fullscreen and `play()` may be blocked; synthetic keys are untrusted. | Window fullscreen plus pseudo-fullscreen; `autoplay_blocked` toast; manual key implementations; optional debugger mode. |
| R12 | iOS limits: no vibration; Wake Lock requires iOS 16.4+; PWA quirks. | Feature detection. |
| R13 | Local Network Access: **no longer relevant** to the main design, because there are no HTTP or WebSocket requests to LAN addresses. Chrome has stated plans to apply LNA to WebRTC (crbug 421223919), which could later affect LAN host-candidate connections from the `pages.dev` origin. | Re-check the Chrome LNA status before each release; srflx candidates still work. |
| R14 | Cloudflare limits or Pages behaviour change. | Re-verify limits before release (links below); signaling is small enough to port to another free host. |

---

## 14. Conventions

- Vanilla JS. ESM in the SW, offscreen document, popup, web and shared code. Classic scripts in `content/` and `main-world/` with a `globalThis.PR` namespace.
- Edit `shared/` only at the repo root, then run `scripts/sync-shared.sh`.
- No inline scripts, `eval` or remote code. Every handler returns `{ok,error?,info?}` and never throws across message boundaries.
- Files under about 300 lines. No secrets in the repo: the Cloudflare account ID goes into wrangler login state, not committed. Never log `k`, `joinToken` or SDP in production builds.
- Deploy only with `scripts/deploy-*.sh` from the laptop. **No GitHub Actions; no Git-connected Pages builds.**

### Sources
- [Durable Objects pricing (free plan limits, SQLite-only on free, WebSocket billing, hibernation)](https://developers.cloudflare.com/durable-objects/platform/pricing)
- [Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits)
- [Workers platform limits](https://developers.cloudflare.com/workers/platform/limits)
- [Workers Rate Limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) and [GA changelog](https://developers.cloudflare.com/changelog/2025-09-19-ratelimit-workers-ga/)
- [SQLite storage billing changelog](https://developers.cloudflare.com/changelog/post/2025-12-12-durable-objects-sqlite-storage-billing/)
- [chrome.offscreen API reference](https://developer.chrome.com/docs/extensions/reference/api/offscreen)
- [Use WebSockets in extension service workers](https://developer.chrome.com/docs/extensions/how-to/web-platform/websockets)
- [Chrome Web Store MV3 requirements](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements)
- [Remotely hosted code guidance](https://developer.chrome.com/docs/extensions/develop/migrate/remote-hosted-code)
- [Local Network Access (Chrome blog)](https://developer.chrome.com/blog/local-network-access)

---

---

## Decision log

- **2026-12-06: `debugger` ships as an optional, opt-in permission in the Store build.** This replaces R6/T19's "no debugger in the Store build". On a real laptop, YouTube ignored both `click()` and synthetic pointer events on its own Skip button (it accepts only trusted input). The owner chose to ship `debugger` in `optional_permissions` (never in required `permissions`, which packaging enforces) behind the popup's "trusted input" toggle. With it on, Skip ad falls back to a trusted CDP click on YouTube's own Skip button. Still no auto-skip, ad blocking or seeking past ads (R10). Expect a longer Store review; see store/permission-justifications.md.
- **2026-12-06 (superseded the entry above): `debugger` is dev-build only.** Chrome refuses `debugger` in `optional_permissions` ("Permission 'debugger' cannot be listed as optional"), so the toggle never worked. The owner chose: the dev manifest requires `debugger` (trusted input toggle in the popup, off by default); the Store package strips it entirely (packaging fails if it is present) and hides the toggle. In the Store build Skip ad reports `click_ignored` when YouTube ignores the tap. Back to R6's "no debugger in the Store build".
- **2026-12-11: `tabs` permission added.** Without it, the phone's Tabs screen showed "Untitled" for every tab outside the supported sites. The owner accepted the install warning ("Read your browsing history"). Titles only go to the paired phone. Titles are up to 100 characters, shortened to 60 and then 40 before any tab is dropped from the 4 KB ack. The phone shows up to two lines.
- **2026-12-06: Hosting.** The phone page is on Cloudflare Workers static assets (`phone-remote.phone-remote-extension.workers.dev`), not Pages. Signaling is at `phone-remote-signal[-dev].phone-remote-extension.workers.dev`.
- **2026-12-06: Load `dist/unpacked`** (`npm run build:unpacked`, built from git HEAD) in Chrome, never the live `extension/` folder.
