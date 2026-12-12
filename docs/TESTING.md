# Testing

Manual checklist results (date, network) are recorded here. Filled in by T1 and later tasks.

## T1: P2P feasibility spike

### How to run the spike

Page: `phone/dev/spike.html` (+ `spike.js`). Manual SDP copy/paste, non-trickle ICE, public STUN only
(`stun:stun.l.google.com:19302`, `stun:stun.cloudflare.com:3478`), no TURN, no signaling.

1. Serve it over HTTPS so the phone can load it (clipboard API and a secure context need it). This will come from the
   Cloudflare Pages deploy (`/dev/spike.html`). Do not deploy until told to.
   For local testing on the laptop only: `npx wrangler pages dev web` (then open `http://localhost:8788/dev/spike.html`)
   or any static server on `localhost`, which counts as a secure context. Two tabs on the laptop is a fine smoke test,
   but it only exercises host candidates, so the real results need a phone.
2. Laptop: open the page, tap "Laptop (offerer)". Wait for the offer (ICE gathering completes, up to ~8 s).
3. Copy the offer ("Copy compressed" is much shorter; plain JSON also works) and get it to the phone (AirDrop, Notes,
   a chat to yourself, etc.). Phone: open the page, tap "Phone (answerer)", paste, tap "Create answer".
4. Copy the answer back to the laptop, paste it, tap "Connect". Both sides show CONNECTED with RTT, or FAILED after 20 s.
5. Record the laptop and phone candidate lines (host/mDNS, srflx, relay) and the selected pair in the table.
   No srflx on a side means STUN is blocked on that network. No QR code: it would need an external library.

### Results

| Network | Laptop candidates | Phone candidates | Result | RTT | Notes |
|---|---|---|---|---|---|
| Home WiFi (same network) | not recorded | not recorded | CONNECTED (2026-12-06) | avg 10.9 ms (min 7.6, max 15.5) | Both devices on the same WiFi. 64.7 s total, mostly manual SDP copy/paste. Deployed page `/dev/spike`. |
| Campus WiFi | — | — | SKIPPED | — | Skipped by owner decision (2026-12-06). |
| iPhone hotspot (laptop joined) | — | — | SKIPPED | — | Skipped by owner decision (2026-12-06). |
| Android hotspot (laptop joined) | — | — | SKIPPED | — | Skipped by owner decision (2026-12-06). |
| Phone on mobile data, laptop on WiFi | | | | | |

## T5: Extension transport (manual checklist)

Automated coverage (`npm test`): controller state machine with fakes, DC auth, SDP MAC, backoff, session record, SW
session API with a fake `chrome`, offscreen create race, signaling client, rtc-host with a fake RTCPeerConnection, manifest
file references. Real WebRTC, `chrome.offscreen` and SW eviction can only be checked in Chrome (116+), as below.

### Setup

1. `npm run dev` (signaling on `ws://localhost:8787`; phone page at `http://localhost:8788`, see T6) or point at dev deploys.
2. `chrome://extensions` -> Developer mode -> Load unpacked -> `extension/`. Open the service worker's DevTools
   ("service worker" link) for a console.
3. The default config is prod. Switch an unpacked build to local services from the SW console, then start a session:
   ```js
   chrome.storage.local.set({devOverrides: {env: 'dev'}})            // or {signalUrl, phoneOrigin} for a tunnel / LAN dev deploy
   chrome.runtime.sendMessage({type: 'startSession'}, (r) => console.log(r.status.url))   // popup arrives in T7
   ```
   Open `status.url` in a second Chrome window (phone emulation). Other messages: `getStatus`, `endSession`,
   `resumeSession`, `newQr`. Local signaling must allow the `chrome-extension://<id>` origin.
4. Offscreen document console: `chrome://extensions` -> extension -> "Inspect views" -> `offscreen/offscreen.html`.

### Acceptance (record date, Chrome version, network)

- [ ] `startSession` creates one offscreen document (reason WEB_RTC) and `phase` becomes `waiting`; calling it twice creates no second one.
- [ ] Phone page opens the URL: phases go `negotiating` -> `connecting` -> `authenticating` -> `connected`; the DataChannel `remote` opens and passes auth.
- [ ] Offscreen DevTools Network (WS filter): the signaling socket is closed once `connected`.
- [ ] A command from the phone (for example `media.toggle`) reaches the SW router and the phone gets an `ack` (error `needs_permission`/`unsupported` is fine until T8 lands).
- [ ] Closing the popup (or never opening it) changes nothing.
- [ ] Idle 10 minutes while connected: the SW is still listed as active, no "Service worker (inactive)" in `chrome://extensions`; heartbeat arrives every 20 s.
- [ ] Kill the SW (`chrome://serviceworker-internals` -> Stop): the SW comes back within about 1 s (offscreen reconnects its port, SW logs nothing new), `getStatus` still says `connected`, the phone keeps working and the DataChannel did not drop.
- [ ] Tampered SDP: in the offscreen console set a breakpoint or patch so the answer SDP is altered (or open the URL with an altered `k` in the fragment): phase returns to `waiting` with `detail: "bad_mac"`, the DataChannel never opens.
- [ ] Altered `k` where the SDP MAC passes is impossible; verify the phone with a wrong `k` is stopped at the MAC check, not at DC auth.
- [ ] Phone refresh: reconnects without a rescan (`waiting` -> `negotiating` -> `connected`).
- [ ] Second phone while connected is refused (signaling closed after connect, so the second phone gets `host_absent`: expected, see open question in the T5 report).
- [ ] `newQr`: the old phone is dropped; the new URL works; the old URL does not.
- [ ] `endSession`: offscreen document gone, `getStatus` is `idle`, the phone sees the channel close.
- [ ] Wait 10 minutes with no phone: phase `dormant`, offscreen closed; `resumeSession` returns to `waiting` with the same room and the old QR works again.
- [ ] Laptop sleep 2 minutes then wake: back to `waiting`, phone reconnects by itself. After more than 10 minutes: `dormant`, then Resume.
- [ ] Reload the extension during a session: `getStatus` is `idle` (storage.session is cleared on reload) and no offscreen document remains.
- [ ] Empty `iceServers` across two networks: `p2p_failed` with detail `timeout` within about 20 s, phone shows its failure screen.
- [ ] No `k`, token or SDP is printed in any console.

## T8: generic media + content-script core

### Run

1. Load `extension/` unpacked. Serve the pages: `python3 -m http.server -d test-pages 8000` and open
   `http://localhost:8000/media.html` (http://localhost needs the extension's optional host permission: until T16 lands,
   grant it from the SW console: `chrome.permissions.request({origins:['http://localhost/*']})` needs a user gesture,
   so instead use the YouTube-style manifest sites or temporarily add `http://localhost/*` to `host_permissions`).
2. Pair a phone (or a second Chrome window in phone emulation) and open the Media tab.

### Automated (`npm run check`)

`test/content-logic.test.js` (core registry/dispatch, load guard, state diff + throttle, scoring, every media action on fake
elements, adapters, protocol parity), `test/ext-router.test.js` (restricted URLs, tab/frame choice, injection, probe,
state tracking, fullscreen), `test/media-view.test.js` (phone formatting and control enablement).

### Manual checklist (record date, Chrome version, network)

- [ ] `media.html`: play/pause/toggle, seek -10/+10 (clamps at 0 and the end), volume -/+ (0 and 100% limits), mute, speed
  -/+ (steps 0.25..3, the centre button resets to 1x and shows the current rate), Fullscreen (browser window goes
  fullscreen and the video fills the viewport; again to leave). Prev / Next / Skip ad are greyed out.
- [ ] Phone shows title, a progress bar moving once per second, time, volume %, rate; a change made on the laptop (clicking
  the page's own controls) appears on the phone within 1 s.
- [ ] Two elements: the playing one is controlled even when the other is larger; when both are paused the larger video wins.
- [ ] `media-iframe.html`: with the video in the iframe playing, all actions reach it; with it paused (never played) the
  commands still find it (probe) and the next state push comes from the iframe.
- [ ] Autoplay block: reload `media.html`, do NOT click the page, press Play on the phone: toast "browser blocked playback"
  (or it plays if Chrome allows it for the site; record which).
- [ ] `chrome://extensions` tab in front: phone toast says the page can't be controlled (`restricted_page`).
- [ ] A page the extension has no access to (for example wikipedia.org before T16): toast `needs_permission`.
- [ ] A tab that was open before the extension was loaded/reloaded (on a permitted site such as youtube.com) works on the
  first command (injection via `chrome.scripting`).
- [ ] Switching to another tab: the phone state follows the active tab (no media -> "Nothing playing"). An audible
  background tab is still the media target while it plays.
- [ ] Reload the extension while the page is open: no errors flood the page console; after reinjection (first command) it works.

## T9: scroll pad and in-page scrolling

### Run
Serve `test-pages/` (e.g. `python3 -m http.server 8000 -d test-pages`), open `http://localhost:8000/scroll.html`, enable the extension on that origin, pair the phone, open the Scroll tab.

### Automated (`npm run check`)
`test/scroll-logic.test.js`: findScrollTarget (overflow, 1px slack, shadow hosts), chaining at boundaries, fling decay math, handler and fling stop.

### Manual checklist (record date, Chrome version, phone)
- [ ] Drag on the pad scrolls the window smoothly; direction follows "Natural scrolling" (toggle flips it).
- [ ] With the pointer-free viewport centre over panel 1, drag scrolls that panel; at its end the window takes over (chaining).
- [ ] Nested scrollers: inner -> outer -> window chain at each end.
- [ ] Focus the button in section 4: scroll goes to that panel even if the centre is elsewhere.
- [ ] Horizontal toggle on: horizontal drag scrolls the horizontal scroller; off: only vertical.
- [ ] Flick keeps scrolling with deceleration; a tap on the pad stops it; any new drag stops it.
- [ ] Wheel strip scrolls faster; haptic ticks on Android while dragging.
- [ ] Top / Bottom / Page up / Page down buttons work (also on the page's inner panel when it is under the centre).
- [ ] The phone page itself does not bounce or pull-to-refresh while dragging the pad.
- [ ] Same-origin iframe under the viewport centre scrolls. (Cross-origin iframes scroll only via the window; known limit.)
- [ ] Real sites: Gmail list, Reddit feed.

## T10: Typing

Setup: serve the repo root (`npx http-server`/`python3 -m http.server`) and open `test-pages/typing.html` (needs the
extension's host permission for localhost, as for the media page). Pair the phone, open the Keyboard tab.

### Automated (`npm run check`)

`test/textdiff.test.js` (append, delete, autocorrect, mid-text replace, emoji/surrogate pairs, empty, protocol limits),
`test/keyboard-logic.test.js` (strategy choice, insertion and special-key effects on fake fields, form submit, PR.SKIP in
frames without the focused editable, state provider).

### Manual checklist D (record date, Chrome version, phone)

- [ ] Status line on the phone: "No text field focused" before clicking anything; after clicking each field it names the
  field (text, textarea, contenteditable, password); clicking the page background goes back to "No text field focused".
  Pressing Send with nothing focused: a toast saying there is no focused field.
- [ ] Plain input, textarea, contenteditable: Send mode text appears at the caret (mid-text insert works), with the laptop
  window focused. Ctrl+Z on the laptop undoes the inserted text in one step (native insertText path).
- [ ] React-style input: Send text; the "State" and "Display" lines both show it (the value-setter + input event fallback).
- [ ] Form input: type text, Send + Enter: the log shows `submitted: "..."` (once). Enter on a textarea inserts a newline,
  on the contenteditable a new line.
- [ ] Backspace button deletes one character (a whole emoji counts as one); Del, Tab / Shift+Tab move the focus to the
  next / previous field, Esc dispatches a synthetic Escape keydown/keyup (it does not blur the field), arrows move the caret (Up/Down by line in the textarea).
- [ ] Emoji and non-Latin text (for example an emoji and "namaste in Devanagari") are typed intact in every field.
- [ ] Iframe: click the input in the iframe; the phone shows a typing target; Send text and Backspace work there.
- [ ] Live mode: typing on the phone appears on the laptop as you type; backspace on the phone deletes there;
  autocorrect / predictive replacement of the last word is mirrored correctly; Enter sends Enter and clears the mirror;
  switching to Send mode and back resets the mirror.
- [ ] Password field: typing works; the phone shows "password field" and nothing is logged.
- [ ] Laptop window not focused (another app in front): the command reports no focused field rather than typing elsewhere.
- [ ] Sites with their own editors (Google Docs, Notion): record whether typing works (known limitation: canvas editors
  ignore untrusted input; the optional trusted-input mode T19 covers them).

## T16: Permission UX (per-site and all-sites)

### Automated (`npm run check`)
`test/permissions.test.js`: origin pattern from URL, restricted detection, registered-script match list, popup access view per
state, register/update/unregister of `pr-granted`, post-grant injection. Decision: `activeTab` was added (see
`store/permission-justifications.md`) so the popup can read the active tab URL without `tabs`.

### Manual checklist B (record date, Chrome version, phone)
Reload the extension at chrome://extensions first (the manifest gained `activeTab`). Start a session and connect the phone.
- [ ] Open https://example.com/ in a tab, click the toolbar icon. The popup shows "Not enabled on example.com yet.", a primary
  "Enable on this site (example.com)" and a link "Enable on all sites" with the one-line broader-warning hint. The phone shows
  "On the laptop, open the extension popup and click Enable on this site".
- [ ] Click "Enable on this site". Chrome asks for access to example.com only. Allow. The popup now says "Enabled on example.com"
  with "Remove", with no reload of the tab. The phone's media/scroll/type commands now work on that tab (try scroll).
- [ ] Reload example.com: the scripts are still active (registered script). `chrome://extensions` > service worker console:
  `await chrome.scripting.getRegisteredContentScripts()` shows `pr-granted` with `https://example.com/*` only.
- [ ] Click "Remove": the popup goes back to "Not enabled", the registered script list becomes empty (or loses the entry), and
  after reloading example.com the phone says it needs permission again.
- [ ] Deny the Chrome prompt: the popup shows "Access was not granted." and stays in the needed state.
- [ ] "Enable on all sites": the Chrome prompt mentions all websites. Allow. Popup shows "Enabled on all sites". Open another
  site (for example https://www.wikipedia.org/), phone scroll works. Registered matches are `http://*/*` and `https://*/*`.
  "Remove" revokes both.
- [ ] On https://www.youtube.com/: popup says it works out of the box and shows no buttons; no duplicate injection or double
  handling (play/pause toggles once).
- [ ] On chrome://extensions, a new-tab page and the Chrome Web Store: popup says the page can't be controlled; no buttons; phone
  says the page can't be controlled.
- [ ] A file:// page and about:blank: popup says it can't be controlled.
- [ ] Revoke from chrome://extensions > Details > Site access: the popup and registered script list update (onRemoved).
- [ ] Restart Chrome: `pr-granted` still registered (persistAcrossSessions) and matches the granted origins.

## T11: YouTube adapter (manual checklist)

Setup: Chrome with the extension loaded and reloaded after this change (YouTube MAIN-world scripts are static content
scripts, so reload the YouTube tab too), phone paired. Record date, Chrome version and whether the ad was skippable.

- [ ] Open any video. The phone shows the title and channel (not the tab title), site "youtube". Play/Pause, seek +-10 s,
  volume +/- and Mute work, and the YouTube volume slider and mute icon on the laptop move with them.
- [ ] Speed +/- on the phone: the speed in YouTube's settings menu changes (steps follow YouTube's list, 0.25..2).
- [ ] Open a playlist (`/watch?v=...&list=...`): Next and Prev are enabled on the phone and move through the playlist. On
  the last item Next is disabled (unless autoplay offers a next video). On a single video with an up-next suggestion Next is
  enabled and jumps to it; Prev is disabled at the start.
- [ ] SPA navigation: click a related video; the phone title updates within about 3 s and controls keep working.
- [ ] Ad appears: the phone button shows "Ad · skippable in Ns" (disabled) while the countdown runs, then flips to an enabled
  highlighted "Skip ad" when YouTube's Skip button shows. Press it: the ad ends and the video resumes. Record whether the
  plain click worked or the pointer-sequence fallback was needed (ack info `sequence`).
- [ ] Skip ad does nothing (YouTube ignores synthetic clicks; the adapter replies `click_ignored` + button centre):
  with trusted input OFF the phone toasts "YouTube ignored the tap. On the laptop: extension popup -> Advanced -> turn on
  trusted input, then try again." (`needs_trusted`). Store build (no debugger): "The site ignored the tap. Use the laptop
  to click it." (`click_ignored`). Dev build: tick the popup toggle (no prompt; debugger is required there), press Skip ad on the
  next skippable ad: the ad ends, the phone gives a short double buzz (ack info `trusted_click`) and Chrome shows the
  "started debugging this browser" bar. Never auto-skips: nothing happens until the phone button is pressed.
- [ ] Press Skip ad while the countdown is still running (use a stale tab or tap just before the state updates): a toast
  "Ad can be skipped in Ns" appears, nothing is clicked and the ad keeps playing.
- [ ] Press Skip ad with no ad playing: toast "No ad is playing." Seek during an ad: toast "Can't seek during an ad."
  (R10: the remote never seeks past ads, never auto-skips, never blocks.)
- [ ] Unskippable ad: the phone shows "Ad playing", Skip ad stays disabled.
- [ ] Break the bridge on purpose (DevTools console on the tab: `document.getElementById('movie_player').remove()` is too
  destructive; instead edit the `yt` namespace in `main-world/youtube-main.js`, reload): play/pause and volume still work
  through the generic `<video>` path and acks carry info `fallback`.
- [ ] Skip selector drift: if the Skip button class changes, update `SELECTORS` in `content/adapters/youtube.js` and note
  the date there.

## T13: Prime Video adapter (manual checklist)

Setup: Chrome with the extension loaded and reloaded, a Prime Video account, phone paired. All Prime selectors in
`content/adapters/prime.js` (`SELECTORS`, dated 2026-12-06) were written without access to the live site: verify them first
(console on the player tab: `PR.prime.mainVideo()`, `PR.prime.adState()`, `PR.prime.introButton()`). Record date and Chrome version.

- [ ] Browse page with autoplaying hero/preview tiles: the phone does not report them as the player title and
  Play/Pause does not start a preview (generic fallback is only used when no player exists).
- [ ] Open a title: phone shows title/episode (not the tab title), site "prime". Play/Pause, seek +-10 s, volume, Mute,
  Speed and Fullscreen work on the main video; time and duration on the phone follow the player.
- [ ] Skip intro/recap: when Prime's "Skip Intro" button appears the phone "Skip ad" button enables; pressing it clicks
  Prime's button (ack info `skip_intro`). With no button and no ad: toast "No ad is playing."
- [ ] Next episode: when the Next up card shows, phone Next is enabled and moves to the next episode; disabled otherwise.
- [ ] Ad break: phone shows "Ad playing"; Skip ad stays disabled while Prime shows no Skip button (toast "can be skipped
  in Ns" if a countdown is readable). If Prime offers a Skip button, Skip ad enables and clicks it. Note whether a plain
  click worked or ack info was `sequence`.
- [ ] Seek during an ad: toast "Can't seek during an ad." (R10: never auto-skips, never blocks, never seeks past ads.)
- [ ] Selector drift: if a control stops working, correct `SELECTORS` in `prime.js` and update the date; actions should
  fail gracefully (`unsupported`) or run on the generic `<video>` with info `fallback`.

## T14: Spotify Web Player adapter (manual checklist)

Setup: reload the extension and the open.spotify.com tab (the MAIN-world hook must load at document_start), phone paired,
logged-in Spotify (free tier to see ads). Selectors are dated 2026-12-06 and unverified on the live site: record which fail.

- [ ] Play a track. The phone shows the song title and artist, site "spotify". Play/Pause toggles and the Spotify play button
  icon flips with it. Next/Prev click Spotify's own buttons; Prev/Next are disabled on the phone when Spotify's are.
- [ ] Seek +10 s / -10 s: the Spotify progress bar and time label jump accordingly; phone time/duration track playback.
- [ ] Volume +/-: the Spotify volume slider moves. Mute toggles Spotify's mute icon and the phone shows muted.
- [ ] Speed +/-: toast "unsupported" (no speed control for music).
- [ ] Free-tier ad: the phone shows ad playing, Skip ad stays disabled / reports unsupported (ads are not skippable).
- [ ] DevTools (page console): `document.querySelector('[data-testid="control-button-playpause"]')` etc. each return a node;
  if one is null, update `SELECTORS` in `content/adapters/spotify.js` and the date there.
- [ ] Hook check (page console): `__prBridge.namespaces()` includes `media`; after playing, a seek via the phone works even
  when you rename the progress selector (acks carry info `fallback`).
- [ ] Spotify keeps working normally with the extension on (no console errors from media-hook-main.js, audio unaffected).

## T12: Netflix adapter (manual checklist)

Setup: reload the extension and the Netflix tab (MAIN-world scripts are static content scripts). Phone paired. The player API
names in `main-world/netflix-main.js` were written without access to the live site (2026-12-06): do the DevTools check first.

- [ ] DevTools console on a `/watch/...` page: `const vp = netflix.appContext.state.playerApp.getAPI().videoPlayer;
  const p = vp.getVideoPlayerBySessionId(vp.getAllPlayerSessionIds().at(-1)); [p.getCurrentTime(), p.getDuration(), p.isPaused(),
  p.getVolume(), p.isMuted()]` returns sane values (milliseconds for the first two). Then `p.seek(p.getCurrentTime()+10000)`
  jumps 10 s. If any name differs, fix `METHOD_NAMES` in `netflix-main.js` and record the date.
- [ ] Phone shows the title (not the tab title) and site "netflix". Play/Pause, volume +/- and Mute work and Netflix's own
  volume slider follows.
- [ ] Seek +-10 s from the phone 20 times in a row, mixed with seek-to from the slider: no M7375 error, playback continues.
  Seeking near the start/end clamps without error.
- [ ] If the MAIN bridge is broken on purpose (rename the `nf` namespace and reload): play/pause/volume still work (ack info
  `fallback`) and seek reports "unsupported"/"main_unavailable" instead of crashing the player.
- [ ] Speed +/-: the rate changes on the video. If Netflix resets it, the phone shows an unsupported toast (rate_reset); note which.
- [ ] Intro: when "Skip Intro" shows, the phone's skip button enables; pressing it clicks Netflix's button (ack info `intro`).
  Same for "Skip Recap" (`recap`). With no button, skip is disabled / "unsupported".
- [ ] End of an episode: when the "Next Episode" button shows, Next is enabled and moves on; it is disabled otherwise.
  Prev is always disabled.
- [ ] Fullscreen from the phone uses the generic top-layer behaviour and exits cleanly.
- [ ] Selector drift: if a `data-uia` hook changes, update `SELECTORS` in `content/adapters/netflix.js` and re-date it.
- [ ] `grep -nE "currentTime\s*=" extension/content/adapters/netflix.js extension/main-world/netflix-main.js` finds nothing.

## T18: Tabs, zoom and PWA (manual checklist)

Setup: reload the extension, open 3+ tabs in one laptop window (one audible), pair the phone.

- [ ] Tabs tab (after Keyboard) lists the window's tabs in order, active one highlighted; the audible tab shows a speaker mark.
- [ ] Tab titles: the active tab and sites with granted access show titles; other tabs show "Untitled" (no `tabs` permission by design).
- [ ] Tap a tab: the laptop switches to it, the list refreshes, and the Media tab then shows that tab's media (state follows).
- [ ] Prev/Next tab move one tab and wrap at the ends. With a single tab nothing happens and no error appears.
- [ ] Zoom +/- step through Chrome's presets (…, 100, 110, 125 …); Reset returns to 100%; the % label matches the laptop page.
- [ ] Zoom on chrome://extensions or the Web Store shows "The laptop's current page can't be controlled." No crash.
- [ ] With 50+ tabs the list still loads (it is truncated to fit the 4 KB message cap; the active tab is kept).
- [ ] Android Chrome: menu > Install app / Add to Home screen; opens standalone with the dark theme and the play icon.
- [ ] iOS Safari: Share > Add to Home Screen; launches full screen. (Pairing still needs the QR link: the home-screen app has its own storage.)
- [ ] Offline: with the phone in airplane mode, reload the page: the shell loads and shows "no pairing / connecting" instead of a browser error.
- [ ] After a web deploy, one reload picks up new files (network-first); DevTools > Application shows only `pr-shell-v1`.
- [ ] DevTools > Application > Cache Storage contains no entry with `#` or `?` in its URL.
- [ ] No CSP violations in the phone console; pairing, reconnect and Wake Lock behave exactly as before.

## T19: Optional trusted-input mode (manual checklist; dev/unpacked build only, opt-in)

Setup: load `dist/unpacked`, pair the phone, open a Google Doc (click into the page body).

- [ ] The Store zip (`npm run package`) has no "debugger" anywhere (Chrome rejects it as optional); the packaging step fails otherwise. The popup's trusted-input section is hidden in the Store build.
- [ ] Dev build: `chrome://extensions` shows no "cannot be listed as optional" warning. Popup > "Advanced: trusted input (Google Docs typing and YouTube Skip ad)" is visible, off by default; ticking it needs no prompt.
- [ ] With it on: phone Keyboard tab > type text, including emoji and accents: it appears in the Doc. Chrome shows the "started debugging this browser" bar on that tab (expected; this is why the mode is opt-in).
- [ ] Enter, Backspace, Delete, arrows, Tab, Shift+Tab (the phone's special keys) act in the Doc; Backspace x N repeats.
- [ ] With it off (untick, or never enabled), typing in a Doc does nothing (synthetic keys are ignored) while normal inputs (a search box) still work through the content-script path.
- [ ] Idle 30 s: the debugging bar disappears. Typing again re-attaches.
- [ ] Switch tabs / close the tab / End the session: the bar disappears.
- [ ] Click "Cancel" on the debugging bar: the mode turns off (popup checkbox clears) and the next phone key reports `trusted_off`, then typing uses the normal path.
- [ ] Open DevTools on the tab first (Chrome allows one debugger): typing still works via fallback (ack info `fallback`).
- [ ] On chrome://extensions or the Web Store, typing says the page can't be controlled; no debugger bar.
- [ ] YouTube ad with a visible Skip button, trusted mode on: Skip ad sends a real left click (mouseMoved, mousePressed, mouseReleased) at the button centre and the ad ends (ack `trusted_click`); ad still there afterwards -> toast "The ad did not skip. Try again." Mode off -> `needs_trusted` toast. On chrome:// or Web Store pages nothing attaches.
- [ ] YouTube watch page, trusted mode on: the phone's fullscreen button sends a real `f` key and the player goes true fullscreen (no user-activation block). Caveat: `f` types an "f" if a text field has focus.

## T17: Remembered devices (manual checklist)

Design notes. A remembered pairing is `{id, label, k, createdAt, lastUsed}` with `id = homeRoom(k)` (the stable rendezvous room;
signaling needs no change, room ids are opaque). `k` lives only in the phone's `localStorage` (opt-in) and the extension's
`chrome.storage.local` (stored only after the phone's `remember` message arrived over the authenticated DataChannel).
Auth (joinToken, sdpMac, dcProof) is unchanged, so a stolen room id alone gets nothing. Someone holding the unlocked phone, or
the unlocked laptop's Chrome profile, can reconnect: use "Forget" on either side to revoke. Forgetting on one side does not
tell the other; the other side just keeps waiting or retrying until it is forgotten too. A home-room session never shows a QR
(it would leak the long-lived k); "New QR" switches to a fresh random pairing and leaves remembered devices alone.
Phone retries for a remembered laptop stop after 3 minutes (QR sessions: 10) and offer a manual Retry.

Setup: reload the extension; open the phone page by scanning a fresh QR.

- [ ] Connected phone shows the bar "Remember this laptop (reconnect without scanning)", unticked by default. Nothing is in
  `localStorage` yet (phone DevTools or Safari Web Inspector: no `pr.devices`).
- [ ] Tick it: "Saving..." then "Remembered: <Mac laptop>". Popup now lists "Remembered phones" with the phone name, "used just now", Start and Forget.
- [ ] End the session in the popup, quit Chrome completely, reopen it. Popup shows "Not started", the remembered phone, and
  "Start with a new QR". Click the phone's Start: status "Waiting for phone ... No QR needed", no QR is drawn.
- [ ] Open the phone page (plain URL, no `#`) or the installed PWA: it connects by itself (Contacting, Connecting, Securing, remote).
  The tab, scroll, keyboard and media controls work. `lastUsed` in the popup updates.
- [ ] Phone opened while the laptop is NOT listening: "Laptop isn't listening" after about 3 minutes of retries (no endless
  traffic); Retry works once the popup Start is clicked. The same screen has "Forget this laptop".
- [ ] Two remembered phones (pair a second phone and tick): the popup lists both, most recent first. Starting one and opening the
  other phone shows it waiting (only one listener). A phone with two remembered laptops shows a "Connect to ..." chooser.
- [ ] Popup "Forget" while idle removes the row. Popup "Forget" on the active home session ends it and the phone shows "Session ended".
- [ ] Phone "Forget this laptop" (host-absent screen) or untick the bar: `pr.devices` is gone from localStorage, page shows the QR hint.
- [ ] "New QR" while a home session is waiting: a QR appears (fresh random room), the remembered list is unchanged, and the phone's remembered laptop still reconnects after End then Start.
- [ ] Scanning a fresh QR on a phone that has a remembered laptop uses the QR (not the remembered one) and does not alter the stored list.
- [ ] chrome://extensions "storage" inspection of the service worker: `chrome.storage.local.get('devices')` holds `k`; the popup status
  message (`chrome.runtime.sendMessage({type:'getStatus'})`) shows `devices` without any `k`.
- [ ] Private browsing on the phone (localStorage blocked): ticking shows "This browser cannot save it", the session keeps working.
