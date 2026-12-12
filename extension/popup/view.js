// Pure popup view logic (no DOM, no chrome.*), unit-tested by test/popup-view.test.js.

const TIPS_P2P = [
  'Put the phone and laptop on the same Wi-Fi.',
  'Or turn on a phone hotspot and join it from the laptop.',
  'Turn off any VPN on either device, then tap New QR and scan again.',
];

const DETAILS = {
  timeout: 'The connection timed out.',
  ice_failed: 'The two devices could not find a network path.',
  signaling_down: 'Cannot reach the pairing server. Retrying.',
  phone_bye: 'The phone left. Waiting for it to come back.',
  peer_left: 'The phone left. Waiting for it to come back.',
  dc_closed: 'The connection dropped. Waiting for the phone.',
  auth_bad_proof: 'The phone failed the security check. Tap New QR and scan again.',
};

export function detailText(detail) {
  if (!detail) return '';
  if (DETAILS[detail]) return DETAILS[detail];
  if (detail.startsWith('signaling_fatal_')) return `Pairing server refused the connection (${detail.slice(16)}).`;
  if (detail.startsWith('phone_')) return `The phone reported: ${detail.slice(6)}.`;
  if (detail.startsWith('auth_')) return 'The phone failed the security check. Tap New QR and scan again.';
  return detail;
}

// phase -> {title, text, tone: 'idle'|'busy'|'ok'|'warn'|'error', showQr, buttons:[ids], tips:[]}
export function viewFor(status) {
  const s = status ?? {};
  const note = detailText(s.detail);
  switch (s.phase) {
    case 'waiting':
      if (s.home) return { title: 'Waiting for phone', text: `Open Phone Remote on ${s.deviceLabel ?? 'your phone'} and tap Connect. No QR needed.`, note, tone: 'busy', showQr: false, buttons: ['newQr', 'end'], tips: [] };
      return { title: 'Waiting for phone', text: 'Scan the QR with your phone camera.', note, tone: 'busy', showQr: !!s.url, buttons: ['newQr', 'end'], tips: [] };
    case 'negotiating':
      return { title: 'Phone found', text: 'Setting up the connection...', note, tone: 'busy', showQr: false, buttons: ['end'], tips: [] };
    case 'connecting':
      return { title: 'Connecting', text: 'Opening a direct link to your phone...', note, tone: 'busy', showQr: false, buttons: ['end'], tips: [] };
    case 'authenticating':
      return { title: 'Connecting', text: 'Verifying the phone...', note, tone: 'busy', showQr: false, buttons: ['end'], tips: [] };
    case 'connected':
      return { title: 'Connected', text: 'Your phone is controlling this browser.', note, tone: 'ok', showQr: false, buttons: ['newQr', 'end'], tips: [] };
    case 'p2p_failed':
      return { title: 'Could not connect directly', text: 'The phone and laptop could not reach each other.', note, tone: 'warn', showQr: !!s.url, buttons: ['newQr', 'end'], tips: TIPS_P2P };
    case 'dormant':
      return { title: 'Paused', text: 'No phone connected for a while, so the session went to sleep.', note, tone: 'idle', showQr: false, buttons: ['resume', 'end'], tips: [] };
    case 'idle':
    case undefined:
      return { title: 'Not started', text: (s.devices?.length ? 'Start with a remembered phone, or use a new QR.' : 'Control this browser from your phone.'), note: '', tone: 'idle', showQr: false, buttons: ['start'], startLabel: s.devices?.length ? 'Start with a new QR' : 'Start', tips: [] };
    default:
      return { title: 'Unknown state', text: String(s.phase), note, tone: 'error', showQr: false, buttons: ['end'], tips: [] };
  }
}

// Remembered phones (T17). -> [{id, name, detail, canStart}] most recently used first; canStart only while idle.
export function devicesView(status, now = Date.now()) {
  const list = [...(status?.devices ?? [])].sort((a, b) => b.lastUsed - a.lastUsed);
  const idle = !status?.phase || status.phase === 'idle';
  return list.map((d, i) => ({ id: d.id, name: d.label, detail: lastUsedText(d.lastUsed, now), canStart: idle, primary: idle && i === 0 }));
}

export function lastUsedText(t, now = Date.now()) {
  if (!Number.isFinite(t)) return '';
  const m = Math.floor((now - t) / 60000);
  if (m < 1) return 'used just now';
  if (m < 60) return `used ${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `used ${h} h ago`;
  return `used ${Math.floor(h / 24)} days ago`;
}

export function errorView(error) {
  const text = error === 'no_session' ? 'There is no active session.' : error === 'unknown_device' ? 'That remembered phone is gone. Start with a new QR.' : `Something went wrong (${error}).`;
  return { title: 'Error', text, note: '', tone: 'error', showQr: false, buttons: ['start'], tips: [] };
}

const n = (v) => (typeof v === 'number' ? v : 0);

// diag = {local: {host,srflx,prflx,relay}|null, selected: {local, remote, rttMs}|null} -> [[label, value]]
export function diagRows(diag) {
  if (!diag) return [];
  const rows = [];
  if (diag.local) {
    const l = diag.local;
    rows.push(['Local candidates', `host ${n(l.host)}, srflx ${n(l.srflx)}, relay ${n(l.relay)}`]);
    if (n(l.srflx) === 0) rows.push(['Hint', 'No public (srflx) candidate: STUN may be blocked.']);
  }
  if (diag.selected) {
    const s = diag.selected;
    rows.push(['Selected path', `${s.local ?? '?'} to ${s.remote ?? '?'}`]);
    if (s.rttMs != null) rows.push(['Round trip', `${s.rttMs} ms`]);
  }
  return rows;
}

export const isUnpackedManifest = (manifest) => !!manifest && !('update_url' in manifest);

// Access section of the popup. access = accessState(...) from background/permissions.js.
// -> {state, text, host, buttons:[ids among 'enableSite','enableAll','remove'], labels:{id:text}, hint}
export function accessView(access) {
  const a = access ?? { state: 'unknown', host: '' };
  const host = a.host || 'this site';
  switch (a.state) {
    case 'restricted':
      return { state: a.state, text: "This page can't be controlled (browser pages and the Chrome Web Store are off limits).", host: '', buttons: [], labels: {}, hint: '' };
    case 'builtin':
      return { state: a.state, text: `Works on ${host} out of the box.`, host, buttons: [], labels: {}, hint: '' };
    case 'granted':
      return { state: a.state, text: `Enabled on ${host}`, host, buttons: ['remove'], labels: { remove: 'Remove' }, hint: '' };
    case 'all':
      return { state: a.state, text: 'Enabled on all sites', host, buttons: ['remove'], labels: { remove: 'Remove' }, hint: '' };
    case 'needed':
      return {
        state: a.state, text: `Not enabled on ${host} yet.`, host, buttons: ['enableSite', 'enableAll'],
        labels: { enableSite: `Enable on this site (${host})`, enableAll: 'Enable on all sites' },
        hint: 'All sites shows Chrome\'s broader "read and change your data on all websites" prompt.',
      };
    default:
      return { state: 'unknown', text: 'Open the popup on a web page to enable it for that site.', host: '', buttons: [], labels: {}, hint: '' };
  }
}
