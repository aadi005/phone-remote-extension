// Host-side signaling WebSocket client (PLAN section 4). Reconnects with backoff until close() is called.
// The token travels in the query string as the server requires; it is never logged.
import { signalingBackoff, signalingCloseAction } from './backoff.js';
import { HOST_PING_INTERVAL_MS } from '../shared/signal.js';
import { parseServerFrame } from './sdp-mac.js';

// opts: {url, room, token, onMessage(msg), onStatus(status, info), WebSocketImpl?, setTimer?, clearTimer?}
// onStatus: 'open' | 'closed'({code, willRetry}) | 'fatal'({code})
export function createSignaling(opts) {
  const WS = opts.WebSocketImpl ?? globalThis.WebSocket;
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((id) => clearTimeout(id));
  const endpoint = `${opts.url.replace(/\/+$/, '')}/ws?room=${encodeURIComponent(opts.room)}&role=host&token=${encodeURIComponent(opts.token)}`;
  let ws = null;
  let stopped = false;
  let attempt = 0;
  let retryTimer = null;
  let pingTimer = null;

  function stopPing() { if (pingTimer !== null) { clearTimer(pingTimer); pingTimer = null; } }

  function connect() {
    retryTimer = null;
    if (stopped) return;
    const sock = new WS(endpoint);
    ws = sock;
    sock.onopen = () => {
      if (ws !== sock) return;
      attempt = 0;
      stopPing();
      const tick = () => {
        if (ws !== sock || sock.readyState !== 1) return;
        try { sock.send('ping'); } catch { /* closing */ }
        pingTimer = setTimer(tick, HOST_PING_INTERVAL_MS);
      };
      pingTimer = setTimer(tick, HOST_PING_INTERVAL_MS);
      opts.onStatus('open');
    };
    sock.onmessage = (e) => {
      if (ws !== sock || typeof e.data !== 'string' || e.data === 'pong') return;
      const v = parseServerFrame(e.data);
      if (v.ok) opts.onMessage(v.msg);
    };
    sock.onclose = (e) => {
      if (ws !== sock) return;
      ws = null;
      stopPing();
      if (stopped) return;
      const action = signalingCloseAction(e.code);
      if (action === 'fatal') {
        stopped = true;
        opts.onStatus('fatal', { code: e.code });
        return;
      }
      if (action === 'slow') attempt = Math.max(attempt, 5);
      const delay = signalingBackoff(attempt++);
      opts.onStatus('closed', { code: e.code, willRetry: true, delay });
      retryTimer = setTimer(connect, delay);
    };
    sock.onerror = () => { /* onclose follows */ };
  }

  connect();
  return {
    send(str) {
      if (!ws || ws.readyState !== 1) return false;
      try { ws.send(str); return true; } catch { return false; }
    },
    get isOpen() { return !!ws && ws.readyState === 1; },
    close() {
      stopped = true;
      stopPing();
      if (retryTimer !== null) clearTimer(retryTimer);
      const s = ws;
      ws = null;
      if (s) { try { s.close(1000); } catch { /* already closed */ } }
    },
  };
}
