// Phone side of the SDP MAC (PLAN 3.2). Mirrors extension/offscreen/sdp-mac.js with the roles swapped:
// the phone verifies the host's offer and signs its own answer (role 'phone').
import { signSdp, verifySdp } from './shared/pairing.js';
import { clientMsg, MAX_SDP_CHARS } from './shared/signal.js';

// msg: parsed server message {t:'offer', sdp, mac}. -> {ok:true, sdp} | {ok:false, error}
export async function checkOffer(k, room, msg) {
  if (!msg || msg.t !== 'offer' || typeof msg.sdp !== 'string' || typeof msg.mac !== 'string') {
    return { ok: false, error: 'bad_message' };
  }
  const ok = await verifySdp(k, room, 'host', 'offer', msg.sdp, msg.mac);
  return ok ? { ok: true, sdp: msg.sdp } : { ok: false, error: 'bad_mac' };
}

// -> JSON string for the signaling socket: {"t":"answer","sdp":..,"mac":..}
export async function wrapAnswer(k, room, sdp) {
  if (typeof sdp !== 'string' || !sdp || sdp.length > MAX_SDP_CHARS) throw new RangeError('bad answer sdp size');
  return clientMsg.answer(sdp, await signSdp(k, room, 'phone', 'answer', sdp));
}
