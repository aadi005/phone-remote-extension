// Phone-side signaling WebSocket (PLAN 4). One connection per attempt; the retry policy lives in session.js.
// The token travels in the query string as the server requires; it is never logged.
import { validateServerMsg } from './shared/signal.js';

// opts: {url, room, token, onMessage(msg), onStatus(status, info), WebSocketImpl?}
// onStatus: 'open' | 'closed'({code})
export function createPhoneSignaling(opts) {
  const WS = opts.WebSocketImpl ?? globalThis.WebSocket;
  const endpoint = `${opts.url.replace(/\/+$/, '')}/ws?room=${encodeURIComponent(opts.room)}&role=phone&token=${encodeURIComponent(opts.token)}`;
  let stopped = false;
  const sock = new WS(endpoint);
  sock.onopen = () => { if (!stopped) opts.onStatus('open'); };
  sock.onmessage = (e) => {
    if (stopped || typeof e.data !== 'string') return;
    const v = validateServerMsg(e.data);
    if (v.ok) opts.onMessage(v.msg);
  };
  sock.onclose = (e) => {
    if (stopped) return;
    stopped = true;
    opts.onStatus('closed', { code: e.code });
  };
  sock.onerror = () => { /* onclose follows */ };
  return {
    send(str) {
      if (stopped || sock.readyState !== 1) return false;
      try { sock.send(str); return true; } catch { return false; }
    },
    get isOpen() { return !stopped && sock.readyState === 1; },
    close() {
      stopped = true;
      try { sock.close(1000); } catch { /* already closed */ }
    },
  };
}
