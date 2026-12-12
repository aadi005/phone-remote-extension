// P2P feasibility spike (T1). Manual SDP copy/paste, non-trickle ICE, public STUN, no TURN.
'use strict';
const ICE = { iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }] };
const TIMEOUT_MS = 20000;
const PINGS = 5;
const $ = (id) => document.getElementById(id);
const t0 = () => new Date().toISOString().slice(11, 23);

let pc = null, dc = null, role = null, timer = null, finished = false, startedAt = 0;
const cands = { host: 0, srflx: 0, prflx: 0, relay: 0, mdns: 0 };
const candLines = [];

function log(msg) { const l = $('log'); l.textContent += t0() + '  ' + msg + '\n'; l.scrollTop = l.scrollHeight; }
$('secure').textContent = String(window.isSecureContext) + (window.isSecureContext ? '' : ' (clipboard API may be unavailable; use manual select/copy)');

// ---- SDP packaging: JSON {type,sdp}; compressed = deflate-raw + base64url, prefixed "z1."
const b64u = {
  enc(bytes) { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); },
  dec(str) { const s = atob(str.replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(s, (c) => c.charCodeAt(0)); },
};
async function pipe(bytes, stream) {
  const out = new Blob([bytes]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}
async function compress(text) {
  if (typeof CompressionStream === 'undefined') return null;
  return 'z1.' + b64u.enc(await pipe(new TextEncoder().encode(text), new CompressionStream('deflate-raw')));
}
async function decode(input) {
  const s = input.trim();
  if (s.startsWith('z1.')) {
    if (typeof DecompressionStream === 'undefined') throw new Error('DecompressionStream unsupported; paste the plain form');
    return JSON.parse(new TextDecoder().decode(await pipe(b64u.dec(s.slice(3)), new DecompressionStream('deflate-raw'))));
  }
  return JSON.parse(s);
}
async function copy(text, btn) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta);
    ta.select(); document.execCommand('copy'); ta.remove();
  }
  const old = btn.textContent; btn.textContent = 'Copied'; setTimeout(() => (btn.textContent = old), 1200);
}

// ---- peer connection
function setup() {
  finished = false; startedAt = performance.now();
  pc = new RTCPeerConnection(ICE);
  pc.addEventListener('iceconnectionstatechange', () => { log('iceConnectionState: ' + pc.iceConnectionState); evalState(); });
  pc.addEventListener('connectionstatechange', () => { log('connectionState: ' + pc.connectionState); evalState(); });
  pc.addEventListener('icegatheringstatechange', () => log('iceGatheringState: ' + pc.iceGatheringState));
  pc.addEventListener('signalingstatechange', () => log('signalingState: ' + pc.signalingState));
  pc.addEventListener('icecandidate', (e) => {
    if (!e.candidate) return;
    const c = e.candidate; let type = c.type;
    const isMdns = type === 'host' && /\.local\b/.test(c.address || c.candidate);
    if (type in cands) cands[type]++;
    if (isMdns) cands.mdns++;
    candLines.push(`${type}${isMdns ? ' (mDNS)' : ''} ${c.protocol} ${c.address || ''}:${c.port || ''}`);
    $('cands').textContent = `host=${cands.host} (mDNS ${cands.mdns})  srflx=${cands.srflx}  relay=${cands.relay}\n` + candLines.join('\n');
  });
  pc.addEventListener('icecandidateerror', (e) => log(`icecandidateerror ${e.url || ''} ${e.errorCode} ${e.errorText || ''}`));
}
function startTimer() {
  clearTimeout(timer);
  timer = setTimeout(() => { if (!finished) fail('timeout after 20 s'); }, TIMEOUT_MS);
}
function fail(why) {
  if (finished) return; finished = true; clearTimeout(timer);
  const r = $('result'); r.className = 'bad'; r.textContent = 'FAILED (' + why + ')';
  log('FAILED: ' + why);
}
function evalState() {
  if (finished) return;
  if (pc.iceConnectionState === 'failed' || pc.connectionState === 'failed') fail('ICE ' + pc.iceConnectionState);
}
async function waitGathering() {
  if (pc.iceGatheringState === 'complete') return;
  await new Promise((res) => {
    const h = () => { if (pc.iceGatheringState === 'complete') { pc.removeEventListener('icegatheringstatechange', h); res(); } };
    pc.addEventListener('icegatheringstatechange', h);
    setTimeout(res, 8000); // do not hang forever if gathering stalls
  });
}
async function publish(kind) { // kind: 'offer' | 'answer'
  const desc = { type: pc.localDescription.type, sdp: pc.localDescription.sdp };
  const plain = JSON.stringify(desc);
  const z = await compress(plain);
  $(kind + '-out').value = plain;
  $(kind + '-size').textContent = `plain ${plain.length} chars` + (z ? `, compressed ${z.length} chars` : ', compression unsupported');
  const cb = $('copy-' + kind), zb = $('copy-' + kind + '-c');
  cb.disabled = false; cb.onclick = () => copy(plain, cb);
  zb.disabled = !z; if (z) zb.onclick = () => copy(z, zb);
  log(kind + ' ready (' + plain.length + ' chars)');
}

function wireChannel(ch) {
  dc = ch;
  dc.addEventListener('open', onOpen);
  dc.addEventListener('close', () => log('datachannel closed'));
  dc.addEventListener('message', onMsg);
}
const rtts = []; let pingSent = 0, pingN = 0;
function onOpen() {
  log('datachannel open');
  if (role === 'offerer') sendPing();
}
function sendPing() { pingSent = performance.now(); dc.send(JSON.stringify({ t: 'ping', n: ++pingN })); }
function onMsg(e) {
  let m; try { m = JSON.parse(e.data); } catch { return; }
  if (m.t === 'ping') { dc.send(JSON.stringify({ t: 'pong', n: m.n })); return; }
  if (m.t === 'done' && role === 'answerer') { // offerer finished its pings
    rtts.push(...m.rtts);
    $('rtt').textContent = 'measured by laptop:\n' + m.rtts.map((r, i) => `#${i + 1}: ${r.toFixed(1)} ms`).join('\n');
    succeed(); return;
  }
  if (m.t !== 'pong' || role !== 'offerer') return;
  rtts.push(performance.now() - pingSent);
  $('rtt').textContent = rtts.map((r, i) => `#${i + 1}: ${r.toFixed(1)} ms`).join('\n');
  if (rtts.length < PINGS) { setTimeout(sendPing, 100); return; }
  dc.send(JSON.stringify({ t: 'done', rtts }));
  succeed();
}
async function succeed() {
  if (finished) return; finished = true; clearTimeout(timer);
  if (!rtts.length) { $('result').className = 'ok'; $('result').textContent = 'CONNECTED'; showPair(); return; }
  const avg = rtts.reduce((a, b) => a + b, 0) / rtts.length;
  const r = $('result'); r.className = 'ok';
  r.textContent = `CONNECTED  avg RTT ${avg.toFixed(1)} ms (min ${Math.min(...rtts).toFixed(1)}, max ${Math.max(...rtts).toFixed(1)}), ${((performance.now() - startedAt) / 1000).toFixed(1)} s since start`;
  log('CONNECTED');
  showPair();
}
async function showPair() {
  try {
    const stats = await pc.getStats(); const by = {}; let sel = null;
    stats.forEach((s) => { by[s.id] = s; });
    stats.forEach((s) => { if (s.type === 'transport' && s.selectedCandidatePairId) sel = by[s.selectedCandidatePairId]; });
    if (!sel) stats.forEach((s) => { if (s.type === 'candidate-pair' && (s.selected || (s.nominated && s.state === 'succeeded'))) sel = s; });
    if (!sel) { $('pair').textContent = 'no selected pair found'; return; }
    const d = (c) => c ? `${c.candidateType} ${c.protocol} ${c.address || c.ip || ''}:${c.port}` : '?';
    $('pair').textContent = `local : ${d(by[sel.localCandidateId])}\nremote: ${d(by[sel.remoteCandidateId])}\nstate: ${sel.state}  currentRTT: ${sel.currentRoundTripTime != null ? (sel.currentRoundTripTime * 1000).toFixed(1) + ' ms' : 'n/a'}`;
  } catch (err) { $('pair').textContent = 'getStats error: ' + err.message; }
}

// ---- roles
function showRole(r) {
  role = r; $('roles').hidden = true; $(r).hidden = false;
}
$('btn-offerer').onclick = async () => {
  showRole('offerer'); setup();
  wireChannel(pc.createDataChannel('spike'));
  await pc.setLocalDescription(await pc.createOffer());
  await waitGathering();
  await publish('offer');
  $('offerer').querySelector('h2').textContent = '1. Offer (copy to the phone)';
};
$('apply-answer').onclick = async () => {
  try {
    const ans = await decode($('answer-in').value);
    await pc.setRemoteDescription(ans);
    startTimer(); log('answer applied, waiting up to 20 s');
    $('result').className = ''; $('result').textContent = 'Connecting...';
  } catch (e) { log('bad answer: ' + e.message); $('result').className = 'bad'; $('result').textContent = 'Bad answer: ' + e.message; }
};
$('btn-answerer').onclick = () => showRole('answerer');
$('make-answer').onclick = async () => {
  try {
    const offer = await decode($('offer-in').value);
    setup();
    pc.addEventListener('datachannel', (e) => wireChannel(e.channel));
    startTimer(); // answerer clock starts at paste
    await pc.setRemoteDescription(offer);
    await pc.setLocalDescription(await pc.createAnswer());
    await waitGathering();
    await publish('answer');
    $('result').className = ''; $('result').textContent = 'Paste the answer into the laptop now...';
  } catch (e) { log('bad offer: ' + e.message); $('result').className = 'bad'; $('result').textContent = 'Bad offer: ' + e.message; }
};
$('reset').onclick = () => location.reload();
