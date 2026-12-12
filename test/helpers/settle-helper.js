// Shared by the fake-clock tests. A fixed number of setImmediate ticks flakes under load: WebCrypto (HMAC/SHA-256 for
// the pairing MACs) completes on the thread pool, so a chain of awaited crypto calls can need arbitrarily many ticks.
//  - settle(): waits until no WebCrypto call is in flight and `quiet` consecutive ticks saw no new one (bounded).
//  - waitFor(pred): polls until pred() is truthy (bounded, throws with the label on timeout).
const tick = () => new Promise((r) => setImmediate(r));
let pending = 0;
let started = 0;
const proto = Object.getPrototypeOf(globalThis.crypto.subtle);
if (!proto.__settleWrapped) {
  for (const name of ['sign', 'verify', 'digest', 'importKey', 'deriveBits', 'deriveKey', 'encrypt', 'decrypt']) {
    const orig = proto[name];
    if (typeof orig !== 'function') continue;
    proto[name] = function wrapped(...a) {
      pending++; started++;
      const done = () => { pending--; };
      let r;
      try { r = orig.apply(this, a); } catch (e) { done(); throw e; }
      r.then(done, done);
      return r;
    };
  }
  Object.defineProperty(proto, '__settleWrapped', { value: true });
}

export async function settle({ quiet = 12, maxMs = 5000 } = {}) {
  const end = Date.now() + maxMs;
  let calm = 0;
  let seen = started;
  while (calm < quiet) {
    await tick();
    if (pending > 0 || started !== seen) { calm = 0; seen = started; } else calm++;
    if (Date.now() > end) break;
  }
}

export async function waitFor(pred, label = 'condition', maxMs = 2000) {
  const end = Date.now() + maxMs;
  for (;;) {
    if (pred()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await tick();
    await new Promise((r) => setTimeout(r, 1));
  }
}
