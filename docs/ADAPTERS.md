# Site adapters: verifying and updating selectors

Sites change their markup without notice. Every adapter keeps all of its DOM selectors in one dated `SELECTORS`
constant near the top of its file, so a breakage is a one-place fix.

| Site | File | Selectors / method names |
|---|---|---|
| YouTube | `extension/content/adapters/youtube.js` | `SELECTORS` (player, ad classes, skip, countdown, next/prev). MAIN-world player API calls in `extension/main-world/youtube-main.js` (the `movie_player` element id and the player method names are used there directly, since MAIN scripts cannot import the constant). |
| Netflix | `extension/content/adapters/netflix.js` | `SELECTORS` (skip intro/recap, next episode, title). Player API method names: `METHOD_NAMES` in `extension/main-world/netflix-main.js`. |
| Prime Video | `extension/content/adapters/prime.js` | `SELECTORS` (player container, video, ad indicator/skip/countdown, skip intro, next, title). DOM only, no MAIN script. |
| Spotify | `extension/content/adapters/spotify.js` | `SELECTORS` (controls, progress/volume ranges, title/artist, ad). Hooked media element: `extension/main-world/media-hook-main.js`. |

The generic fallback lives in `extension/content/media-generic.js` (`PR.media.GENERIC`).

## Debug flag

Off by default; when off nothing is logged. Turn it on and reload the tab:

- On the site, page console: `localStorage.setItem('pr.debug','1')` (turn off: `localStorage.removeItem('pr.debug')`).
- Or from the extension's service worker console: `chrome.storage.local.set({'pr.debug': true})`.
- Or in the content-script console context (DevTools context dropdown, pick "Phone Remote"): `PR.debug = true`.

Then open DevTools > Console, filter for `[PR:`. Lines look like:

- `[PR:cmd] media.seekTo ['seconds']` : action name and argument names only, never values (so typed text is never logged).
- `[PR:yt] select player #movie_player hit` or `... MISS` : which selector matched for a lookup. A `MISS` on the first
  selector with a later `hit` means an older variant is still working.
- `[PR:spotify] play path=ui`, `... ui failed; path=bridge`, `... path=generic fallback`, `... path=none` : which path
  an action took.

## Verifying and updating a selector

1. Open the site, start playback (for ads or skip buttons, wait for one), enable the debug flag, reload.
2. Press the control on the phone. Find the `MISS` line (or `path=generic fallback` where you expected the adapter).
3. In DevTools > Elements, find the element, pick a stable attribute (`data-testid`, `data-uia`, `aria-label` before
   generated class names) and test it with `document.querySelectorAll('<sel>')`.
4. Put it first in the matching `SELECTORS` list, keep older variants after it, and update the date in the comment.
5. Add or adjust the fake-DOM test in `test/<site>-adapter.test.js`, then run `npm run check`.

## Failure behaviour (uniform)

- Preferred path fails (selector missing, bridge timeout, adapter throws): the generic `<video>` action runs and the
  reply is `ok` with `info:'fallback'`.
- No generic action is safe or possible: reply `unsupported` with an info naming the cause (`no_target`, `no_skip`,
  `adapter_error:...`). Netflix seeking never falls back (writing `currentTime` crashes Netflix, M7375); the adapter
  declares `noGeneric: ['seekBy','seekTo']` and `media-generic.js` honours it even when the adapter throws.
- No exception escapes an action. `test/adapter-robustness.test.js` breaks one selector per adapter and checks this.
