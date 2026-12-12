// SDP MAC wrapping for signaling (PLAN 3.2). The MAC covers the exact SDP string and binds DTLS fingerprints to k.
import { signSdp, verifySdp } from '../shared/pairing.js';
import { clientMsg, MAX_SDP_CHARS, validateServerMsg } from '../shared/signal.js';

// -> JSON string ready for the signaling socket: {"t":"offer","sdp":..,"mac":..}
export async function wrapOffer(k, room, sdp) {
  if (typeof sdp !== 'string' || !sdp || sdp.length > MAX_SDP_CHARS) throw new RangeError('bad offer sdp size');
  return clientMsg.offer(sdp, await signSdp(k, room, 'host', 'offer', sdp));
}

// msg: a parsed server message {t:'answer', sdp, mac}. -> {ok:true, sdp} | {ok:false, error}
export async function checkAnswer(k, room, msg) {
  if (!msg || msg.t !== 'answer' || typeof msg.sdp !== 'string' || typeof msg.mac !== 'string') {
    return { ok: false, error: 'bad_message' };
  }
  const ok = await verifySdp(k, room, 'phone', 'answer', msg.sdp, msg.mac);
  return ok ? { ok: true, sdp: msg.sdp } : { ok: false, error: 'bad_mac' };
}

// Parse + validate a raw signaling frame from the server. Non-JSON keepalive replies ("pong") yield {ok:false}.
export function parseServerFrame(raw) {
  return validateServerMsg(raw);
}
