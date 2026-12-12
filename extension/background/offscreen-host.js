// Offscreen document lifecycle (PLAN 2.1). Only one offscreen document may exist per extension.
// `chromeApi` is injectable for tests.
export const OFFSCREEN_URL = 'offscreen/offscreen.html';
const JUSTIFICATION = "Holds the WebRTC peer connection to the user's paired phone remote.";

let creating = null; // module-level guard so concurrent ensure() calls cannot race

export async function exists(chromeApi = globalThis.chrome) {
  const ctx = await chromeApi.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chromeApi.runtime.getURL(OFFSCREEN_URL)],
  });
  return ctx.length > 0;
}

// Resolves once the document exists. Idempotent.
export async function ensure(chromeApi = globalThis.chrome) {
  if (creating) return creating;
  if (await exists(chromeApi)) return;
  if (creating) return creating; // another caller won the race while we awaited exists()
  creating = chromeApi.offscreen
    .createDocument({ url: OFFSCREEN_URL, reasons: ['WEB_RTC'], justification: JUSTIFICATION })
    .catch((e) => {
      // Lost a race against another context that created it: fine.
      if (!/single offscreen|already exists|Only a single/i.test(String(e?.message))) throw e;
    })
    .finally(() => { creating = null; });
  return creating;
}

export async function close(chromeApi = globalThis.chrome) {
  if (creating) await creating.catch(() => {});
  if (await exists(chromeApi)) {
    try { await chromeApi.offscreen.closeDocument(); } catch { /* already gone */ }
  }
}

export const _resetForTests = () => { creating = null; };
