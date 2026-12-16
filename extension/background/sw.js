// Service worker entry. All listeners are registered synchronously at top level (MV3 requirement) so that a woken SW
// receives the event that woke it. Real work lives in session.js.
import * as session from './session.js';
import { noteState, pullState, forgetTab, injectOpenTabs } from './router.js';
import { afterPermissionChange, syncRegisteredScripts } from './permissions.js';
import { seedLocalKeys } from './local-keys.js';

const HANDLERS = {
  getStatus: () => session.status().then((status) => ({ ok: true, status })),
  startSession: (m) => session.start(m.deviceId),
  forgetDevice: (m) => session.forgetDevice(m.id),
  endSession: () => session.end(),
  resumeSession: () => session.resume(),
  newQr: () => session.newQr(),
  setDevOverrides: (m) => session.setDevOverrides(m.overrides),
  // The popup calls chrome.permissions.request/remove itself (needs a user gesture), then reports here.
  permissionsChanged: (m) => afterPermissionChange(m.tabId, { inject: m.inject !== false }),
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !msg || typeof msg !== 'object') return false;
  if (msg.pr === 'state' && sender.tab) { // content script -> phone
    noteState(sender.tab, sender.frameId ?? 0, msg.state).then((st) => { if (st) session.pushState(st); });
    sendResponse({ ok: true });
    return false;
  }
  const h = typeof msg.type === 'string' && Object.hasOwn(HANDLERS, msg.type) ? HANDLERS[msg.type] : null;
  if (!h) { sendResponse({ ok: false, error: 'unsupported' }); return false; }
  Promise.resolve().then(() => h(msg)).then(sendResponse, (e) => sendResponse({ ok: false, error: String(e?.message ?? e) }));
  return true; // async response
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.sender?.id === chrome.runtime.id) session.onPort(port);
});

// Tab switch: pull fresh state from the newly active tab so the phone does not show the previous tab's media.
chrome.tabs.onActivated.addListener(({ tabId }) => { pullState(tabId).then((st) => session.pushState(st)).catch(() => {}); });
chrome.tabs.onRemoved.addListener((tabId) => { forgetTab(tabId); });

// Keep the dynamically registered content script equal to the granted optional origins (also covers grants and
// removals made from chrome://extensions or by the popup).
const resync = () => { syncRegisteredScripts().catch(() => {}); };
// Local builds only: fill empty voice keys from local-keys.json when scripts/build-unpacked.sh wrote one.
const seedKeys = () => { seedLocalKeys({ fetchFn: fetch, url: chrome.runtime.getURL('local-keys.json'), storage: chrome.storage.local }).catch(() => {}); };
chrome.permissions.onAdded.addListener(resync);
chrome.permissions.onRemoved.addListener(resync);

// Browser restart clears storage.session, so there is nothing to resume; extension updates likewise.
chrome.runtime.onStartup.addListener(() => { session.recover().catch(() => {}); resync(); seedKeys(); });
chrome.runtime.onInstalled.addListener(() => { session.recover().catch(() => {}); resync(); seedKeys(); injectOpenTabs(); });

// Every SW wake: bring the offscreen document back if a session is supposed to be live.
session.recover().catch(() => {});
