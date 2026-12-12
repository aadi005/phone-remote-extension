// MIRROR of extension/offscreen/dc-auth.js (only the import paths differ; test/web-interop.test.js enforces this).
// DataChannel mutual authentication (PLAN 3.3). Pure state machine: no DOM, no timers of its own.
//
// Wire sequence (identical on both sides; the phone side in phone/ must implement the same):
//   1. On channel open both sides send  {type:'auth', payload:{nonce}}        (16 random bytes, b64url)
//   2. On receiving the peer's auth, each side replies {type:'proof', payload:{mac}} with
//        mac = dcProof(k, room, myRole, myNonce, peerNonce)
//   3. On receiving the peer's proof, each side verifies it with
//        verifyDcProof(k, room, peerRole, peerNonce, myNonce, mac)
//      and, if valid, sends {type:'auth-ok', payload:{}}.
//   4. A side is authenticated once it has verified the peer's proof AND received the peer's auth-ok
//      (so it knows the peer accepted its own proof too).
// Anything else before that (including commands) is ignored; failure or a 5 s timeout calls onFail.
import { dcProof, verifyDcProof, newNonce } from './shared/pairing.js';
import { encode, decode, AUTH_TIMEOUT_MS } from './shared/protocol.js';

const AUTH_TYPES = ['auth', 'proof', 'auth-ok'];

// opts: {k, room, role:'host'|'phone', send(string), onOk(), onFail(reason),
//        setTimer?(fn,ms)->id, clearTimer?(id), timeoutMs?}
export function createDcAuth(opts) {
  const { k, room, role, send, onOk, onFail } = opts;
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((id) => clearTimeout(id));
  const peerRole = role === 'host' ? 'phone' : 'host';
  const myNonce = opts.nonce ?? newNonce();
  let peerNonce = null;
  let verified = false;
  let gotOk = false;
  let chain = Promise.resolve();
  let done = false;
  let timer = null;

  function finish(ok, reason) {
    if (done) return;
    done = true;
    if (timer !== null) clearTimer(timer);
    if (ok) onOk();
    else onFail(reason);
  }
  const check = () => { if (verified && gotOk) finish(true); };

  async function onAuth(p) {
    if (peerNonce !== null) return finish(false, 'duplicate_auth');
    peerNonce = p.nonce;
    const mac = await dcProof(k, room, role, myNonce, peerNonce);
    if (!done) send(encode('proof', { mac }));
  }
  async function onProof(p) {
    if (peerNonce === null || verified) return finish(false, 'unexpected_proof');
    const ok = await verifyDcProof(k, room, peerRole, peerNonce, myNonce, p.mac);
    if (done) return;
    if (!ok) return finish(false, 'bad_proof');
    verified = true;
    send(encode('auth-ok', {}));
    check();
  }

  return {
    nonce: myNonce,
    start() {
      timer = setTimer(() => finish(false, 'timeout'), opts.timeoutMs ?? AUTH_TIMEOUT_MS);
      send(encode('auth', { nonce: myNonce }));
    },
    // Feed every raw DataChannel message here until onOk. Returns true if the message was an auth message
    // (consumed), false if it was something else (the caller drops it: not authenticated yet).
    // Auth messages are processed strictly in order (HMAC work is async).
    handle(raw) {
      if (done) return false;
      const d = decode(raw);
      if (!d.ok || !AUTH_TYPES.includes(d.msg.type)) return false;
      chain = chain.then(async () => {
        if (done) return;
        try {
          if (d.msg.type === 'auth') await onAuth(d.msg.payload);
          else if (d.msg.type === 'proof') await onProof(d.msg.payload);
          else if (verified && !gotOk) { gotOk = true; check(); }
          else if (!verified) finish(false, 'early_auth_ok');
        } catch {
          finish(false, 'error');
        }
      });
      return true;
    },
    idle: () => chain, // resolves when queued auth messages are processed (tests)
    cancel() {
      done = true;
      if (timer !== null) clearTimer(timer);
    },
    get done() { return done; },
  };
}
