// Room Durable Object (SQLite-backed, Hibernation API). One room per pairing; relays offer/answer only.
// No storage reads/writes except the TTL alarm. Always ctx.acceptWebSocket (Hibernation API).
import { DurableObject } from 'cloudflare:workers';
import { CLOSE, serverMsg, validateConnectParams } from '../../shared/signal.js';
import { alarmTime, decideJoin, nextMsgCount, otherRole, planMessage } from './room-logic.js';

const safeSend = (ws, data) => {
  try { ws.send(data); } catch { /* socket already closing */ }
};
const safeClose = (ws, code, reason) => {
  try { ws.close(code, reason); } catch (e) { console.log('close err', String(e)); }
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Answered by the runtime without waking the object: host keepalive costs no duration.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  live(role) {
    return this.ctx.getWebSockets(role).filter((w) => !w.deserializeAttachment()?.closing);
  }

  async fetch(request) {
    if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }
    const url = new URL(request.url);
    const p = validateConnectParams({
      room: url.searchParams.get('room'),
      role: url.searchParams.get('role'),
      token: url.searchParams.get('token'),
    });
    if (!p.ok) return new Response('Bad request', { status: 400 });

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const { role, token } = p;

    const first = (r) => this.live(r)[0];
    const hostAtt = first('host')?.deserializeAttachment();
    const phoneAtt = first('phone')?.deserializeAttachment();
    const d = decideJoin(role, token, { host: hostAtt ?? null, phone: phoneAtt ?? null });

    this.ctx.acceptWebSocket(server, [role]);
    if (d.kind === 'reject') {
      server.serializeAttachment({ role, token, closing: true, silent: true });
      safeSend(server, serverMsg.error(d.error));
      safeClose(server, d.code, d.error);
      return new Response(null, { status: 101, webSocket: client });
    }

    if (d.replace) {
      for (const old of this.live(role).filter((w) => w !== server)) {
        old.serializeAttachment({ ...old.deserializeAttachment(), closing: true, silent: true });
        safeClose(old, CLOSE.REPLACED, 'replaced');
      }
    }
    const now = Date.now();
    server.serializeAttachment({ role, token, joinedAt: now, msgCount: 0, winStart: now });
    if (d.joinedToSelf) safeSend(server, serverMsg.joined());
    if (d.peerJoinedToSelf) safeSend(server, serverMsg.peerJoined());
    if (d.peerJoinedToHost) for (const h of this.live('host')) safeSend(h, serverMsg.peerJoined());
    await this.ctx.storage.setAlarm(alarmTime(Date.now()));
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, data) {
    const att = ws.deserializeAttachment();
    if (!att || att.closing) return;
    const c = nextMsgCount(att.msgCount, Date.now(), att.winStart ?? att.joinedAt);
    if (!c.ok) {
      safeSend(ws, serverMsg.error('rate_limited'));
      ws.serializeAttachment({ ...att, closing: true });
      safeClose(ws, CLOSE.RATE_LIMITED, 'too many messages');
      return;
    }
    ws.serializeAttachment({ ...att, msgCount: c.count, winStart: c.winStart });
    const peers = this.live(otherRole(att.role));
    const plan = planMessage(data, att.role, peers.length > 0);
    if (plan.action === 'error') safeSend(ws, serverMsg.error(plan.code));
    else if (plan.action === 'relay') for (const p of peers) safeSend(p, plan.raw);
  }

  gone(ws, code) {
    const att = ws.deserializeAttachment();
    if (!att) return;
    // Replaced / rejected / expired sockets (silent) are not "the peer leaving".
    if (!att.silent) for (const p of this.live(otherRole(att.role))) safeSend(p, serverMsg.peerLeft());
    ws.serializeAttachment({ ...att, closing: true, silent: true }); // close + error both land here: notify only once
    safeClose(ws, code && code !== 1005 && code !== 1006 ? code : 1000);
  }

  webSocketClose(ws, code) {
    this.gone(ws, code);
  }

  webSocketError(ws) {
    this.gone(ws, 1011);
  }

  async alarm() {
    for (const ws of this.ctx.getWebSockets()) {
      ws.serializeAttachment({ ...ws.deserializeAttachment(), closing: true, silent: true });
      safeClose(ws, CLOSE.EXPIRED, 'expired');
    }
  }
}
