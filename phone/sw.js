// Phone Remote service worker (T18). Caches only the static app shell so the page opens offline (it still needs the
// network to reach the laptop). Bump VERSION on any change to the shell list or strategy.
//  - Same-origin GET only. Signaling (WebSocket, other origin) and WebRTC never go through here.
//  - Network-first for everything (so a deploy is picked up on the next load); the cache is the offline fallback.
//  - /index.html is not cached: Cloudflare redirects it to '/', and a redirected response cannot answer a navigation.
//    Navigations to /index.html are served the cached '/' offline. Redirected responses are never stored.
//  - URL fragments never reach a service worker, and responses are keyed by pathname only: requests that carry a
//    query string are not cached at all, so nothing pairing-related can end up in the cache.
const VERSION = 'v11';
const CACHE = `pr-shell-${VERSION}`;
const SHELL = [
  '/', '/styles.css', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png',
  '/app.js', '/config.js', '/dc-auth.js', '/media-view.js', '/media.js', '/keyboard.js', '/scroll.js', '/tabs.js', '/tabs-view.js',
  '/point.js', '/point-logic.js', '/agent-view.js',
  '/placeholders.js', '/pairing-store.js', '/retry.js', '/rtc.js', '/screens.js', '/sdp-mac.js', '/session.js', '/signaling.js',
  '/textdiff.js', '/mic.js', '/voice.js', '/voice-logic.js', '/remember.js', '/wakelock.js', '/shared/devices.js', '/shared/pairing.js', '/shared/protocol.js', '/shared/signal.js',
];

// Returns the cache key (a path) for a request we may cache, or null for everything else.
function cacheKeyFor(request, scope = self.location.origin) {
  if (request.method !== 'GET') return null;
  let u;
  try { u = new URL(request.url); } catch { return null; }
  if (u.origin !== scope || u.search) return null;
  if (u.pathname.startsWith('/dev/')) return null;
  return u.pathname;
}

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // One missing file must not abort the install.
    await Promise.all(SHELL.map((p) => cache.add(new Request(p, { cache: 'reload' })).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('pr-shell-') && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const key = cacheKeyFor(req);
  const isNav = req.mode === 'navigate';
  if (key === null && !(isNav && new URL(req.url).origin === self.location.origin)) return; // let the browser handle it
  e.respondWith((async () => {
    try {
      const res = await fetch(req);
      if (key !== null && key !== '/index.html' && res.ok && res.type === 'basic' && !res.redirected) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(key, copy)).catch(() => {});
      }
      return res;
    } catch (err) {
      const cache = await caches.open(CACHE);
      const hit = (key !== null && key !== '/index.html' && await cache.match(key)) || (isNav && await cache.match('/'));
      if (hit) return hit;
      throw err;
    }
  })());
});
