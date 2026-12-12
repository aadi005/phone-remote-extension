// Screen Wake Lock holder (PLAN 7, R12). request() resolves to a lock ({release(), addEventListener}) or null; wanted() says
// whether the page still needs one (connected and visible). Never overlaps requests, and releases a lock that resolved
// after it stopped being wanted.
export function createWakeLock({ request, wanted }) {
  let lock = null;
  let pending = false;
  const drop = (l) => { try { Promise.resolve(l.release()).catch(() => {}); } catch { /* already released */ } };
  return {
    get held() { return lock !== null; },
    async acquire() {
      if (pending || lock || !wanted()) return;
      pending = true;
      try {
        const l = await request();
        if (!l) return;
        if (!wanted()) { drop(l); return; }
        lock = l;
        l.addEventListener?.('release', () => { if (lock === l) lock = null; });
      } catch { lock = null; /* denied or unsupported */ } finally { pending = false; }
    },
    release() {
      const l = lock;
      lock = null;
      if (l) drop(l);
    },
  };
}
