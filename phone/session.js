// Phone connection orchestrator (PLAN 3.5, 7): signaling -> verify offer -> answer -> DataChannel -> mutual auth.
// All side effects come in through `deps` so node:test can drive it with fakes. Never logs k, tokens or SDP.
//   deps: {room, k, config, createSignaling, createPeer, createDcAuth, onScreen(screen), onState(state),
//          setTimer?, clearTimer?, now?}
// Screens: {name:'connecting', step:'contacting'|'direct'|'authenticating', waiting?, retryInMs?, attempt?}
//   | {name:'connected'} | {name:'p2p_failed', reason, diag} | {name:'host_absent'} | {name:'signal_down'}
//   | {name:'bad_pairing', reason} | {name:'replaced'} | {name:'ended', reason}
import { joinToken } from './shared/pairing.js';
import { clientMsg } from './shared/signal.js';
import { encode, decode, PING_INTERVAL_MS, MAX_VOICE_CHARS } from './shared/protocol.js';
import { checkOffer, wrapAnswer } from './sdp-mac.js';
import { retryDelayMs, closeAction, budgetExhausted } from './retry.js';

export function createSession(deps) {
  const { room, k } = deps;
  const T = deps.config.timings;
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((id) => clearTimeout(id));
  const now = deps.now ?? (() => Date.now());

  let gen = 0; // identifies the current attempt; stale callbacks compare against it
  let phase = 'idle'; // idle | connecting | connected | stopped
  let signaling = null;
  let peer = null;
  let auth = null;
  let authed = false;
  let dcOpen = false;
  let episodeStart = null; // start of the current retry episode (budget is measured from here)
  let retryCount = 0;
  let missed = 0;
  let nextId = 0;
  let offerSeq = 0; // a newer offer invalidates the in-flight answer of an older one
  let rememberWait = null;
  let voiceId = null; // id of the one voice request in flight (its entry lives in `pending`)
  let agentId = null; // same for the one agent run
  const pending = new Map();
  const timers = { attempt: null, sig: null, retry: null, ice: null, ping: null, close: null };

  const screen = (name, info = {}) => deps.onScreen({ name, ...info });
  function stop(name) { if (timers[name] !== null) { clearTimer(timers[name]); timers[name] = null; } }
  function stopAll() { Object.keys(timers).forEach(stop); }

  function flushPending(error) {
    if (rememberWait) { clearTimer(rememberWait.timer); rememberWait.resolve({ ok: false, error }); rememberWait = null; }
    for (const [, p] of pending) { clearTimer(p.timer); p.resolve({ ok: false, error }); }
    pending.clear();
    voiceId = null;
    agentId = null;
  }
  function teardownPeer() {
    stop('attempt'); stop('ice'); stop('ping');
    auth?.cancel();
    const p = peer;
    peer = null; auth = null; authed = false; dcOpen = false; missed = 0;
    p?.close();
  }
  function closeSignaling() {
    stop('sig'); stop('close');
    const s = signaling;
    signaling = null;
    s?.close();
  }
  function halt(name, info) { // terminal screen; no automatic retries
    gen++;
    phase = 'stopped';
    stopAll(); teardownPeer(); closeSignaling(); flushPending('disconnected');
    screen(name, info);
  }

  async function attempt() {
    stop('retry');
    const g = ++gen;
    teardownPeer(); closeSignaling();
    phase = 'connecting';
    screen('connecting', { step: 'contacting', attempt: retryCount });
    let token;
    try { token = await joinToken(k, room); } catch { return halt('bad_pairing', { reason: 'bad_key' }); }
    if (g !== gen) return;
    timers.sig = setTimer(() => { if (g === gen) { closeSignaling(); scheduleRetry('network'); } }, T.signalOpenTimeoutMs);
    signaling = deps.createSignaling({
      url: deps.config.signalUrl, room, token,
      onMessage: (m) => { if (g === gen) onSignal(m, g); },
      onStatus: (s, info) => { if (g === gen) onSigStatus(s, info, g); },
    });
  }

  // kind: 'host_absent' | 'network'. Bounded retries (PLAN 3.5): 3,6,12,24,30,30,... s for up to 10 min.
  function scheduleRetry(kind, minAttempt = 0) {
    teardownPeer(); closeSignaling(); // the next attempt opens a fresh socket; do not leave the old one connected
    if (episodeStart === null) episodeStart = now();
    if (budgetExhausted(episodeStart, now(), deps.retryBudgetMs)) return halt(kind === 'host_absent' ? 'host_absent' : 'signal_down');
    retryCount = Math.max(retryCount, minAttempt);
    const delay = retryDelayMs(retryCount++);
    const g = ++gen;
    phase = 'connecting';
    screen('connecting', { step: 'contacting', waiting: kind, retryInMs: delay, attempt: retryCount });
    timers.retry = setTimer(() => { if (g === gen) attempt(); }, delay);
  }

  function onSigStatus(s, info) {
    if (s === 'open') {
      stop('sig');
      timers.attempt = setTimer(() => failP2p('timeout'), T.connectTimeoutMs);
      return;
    }
    // closed
    stop('sig');
    signaling = null;
    if (authed) return;
    const action = closeAction(info.code);
    if (action === 'bad_pairing') return halt('bad_pairing', { reason: `close_${info.code}` });
    if (action === 'replaced') return halt('replaced');
    if (action === 'host_absent') return scheduleRetry('host_absent');
    if (peer) return; // negotiation already runs peer to peer; signaling is only needed to report failure
    scheduleRetry('network', action === 'slow' ? 4 : 0);
  }

  function onSignal(m) {
    switch (m.t) {
      case 'offer': return void onOffer(m);
      case 'p2p-failed': return void failP2p(m.reason, true);
      case 'peer-left':
      case 'bye':
        if (phase === 'connecting' && !dcOpen && !authed) scheduleRetry('host_absent');
        return;
      default: // joined / error: the close code carries the decision
    }
  }

  async function onOffer(m) {
    if (phase !== 'connecting' || authed) return;
    const g = gen;
    const o = ++offerSeq;
    const r = await checkOffer(k, room, m);
    if (g !== gen || o !== offerSeq) return;
    if (!r.ok) return halt('bad_pairing', { reason: r.error });
    teardownPeer();
    timers.attempt = setTimer(() => failP2p('timeout'), T.connectTimeoutMs);
    screen('connecting', { step: 'direct' });
    try {
      peer = deps.createPeer({
        iceServers: deps.config.iceServers,
        gatherCapMs: T.gatherCapMs,
        onState: (ev) => { if (g === gen && o === offerSeq) onPeerState(ev); },
        onMessage: (raw) => { if (g === gen && o === offerSeq) onDcMessage(raw); },
      });
      const sdp = await peer.answer(r.sdp);
      if (g !== gen || o !== offerSeq) return;
      const msg = await wrapAnswer(k, room, sdp);
      if (g !== gen || o !== offerSeq) return;
      if (!signaling?.send(msg)) failP2p('timeout');
    } catch {
      if (g === gen && o === offerSeq) failP2p('ice_failed');
    }
  }

  function onPeerState(ev) {
    if (ev.kind === 'dc-open') {
      if (dcOpen || auth) return; // one auth handshake per peer connection
      dcOpen = true;
      startAuth();
    } else if (ev.kind === 'dc-close') {
      onLost('dc_closed');
    } else if (ev.kind === 'ice') {
      const g = gen;
      if (ev.state === 'connected' || ev.state === 'completed') stop('ice');
      else if (ev.state === 'disconnected') {
        stop('ice');
        timers.ice = setTimer(() => { if (g === gen) onLost('ice_failed'); }, T.iceDisconnectGraceMs);
      } else if (ev.state === 'failed') onLost('ice_failed');
    }
  }

  function startAuth() {
    const g = gen;
    screen('connecting', { step: 'authenticating' });
    auth = deps.createDcAuth({
      k, room, role: 'phone',
      send: (s) => peer?.send(s),
      setTimer, clearTimer,
      onOk: () => { if (g === gen) onAuthOk(); },
      onFail: (r) => {
        if (g !== gen) return;
        if (r === 'timeout') return failP2p('timeout');
        peer?.send(encode('bye', { reason: 'auth' }));
        halt('bad_pairing', { reason: `auth_${r}` });
      },
    });
    auth.start();
  }

  function onAuthOk() {
    const g = gen;
    authed = true;
    phase = 'connected';
    stop('attempt'); stop('ice');
    retryCount = 0; episodeStart = null; missed = 0;
    screen('connected');
    // The host closes its signaling socket once authenticated; we leave shortly after so it never sees
    // peer-left while it is still finishing auth.
    timers.close = setTimer(() => { if (g === gen) closeSignaling(); }, T.signalCloseDelayMs);
    const tick = () => {
      if (g !== gen) return;
      if (++missed > T.maxMissedPings) return onLost('ping_timeout');
      peer?.send(encode('ping', {}));
      timers.ping = setTimer(tick, PING_INTERVAL_MS);
    };
    timers.ping = setTimer(tick, PING_INTERVAL_MS);
  }

  function onDcMessage(raw) {
    if (!authed) { auth?.handle(raw); return; } // only auth messages count until authenticated
    missed = 0;
    const d = decode(raw);
    if (!d.ok) return;
    const { type, id, payload } = d.msg;
    if (type === 'state') deps.onState(payload);
    else if (type === 'ack') {
      const p = pending.get(id);
      if (p && !p.voice && !p.agent) { clearTimer(p.timer); pending.delete(id); p.resolve(payload); }
    } else if (type === 'voice-delta') { // only the in-flight voice request; unknown ids and late deltas are dropped
      const p = pending.get(id);
      if (p?.voice) { try { p.onDelta?.(payload); } catch { /* a faulty UI callback must not break the link */ } }
    } else if (type === 'voice-result') {
      const p = pending.get(id);
      if (p?.voice) { clearTimer(p.timer); pending.delete(id); voiceId = null; p.resolve(payload); }
    } else if (type === 'agent-step') {
      const p = pending.get(id);
      if (p?.agent) { try { p.onStep?.(payload); } catch { /* a faulty UI callback must not break the link */ } }
    } else if (type === 'agent-result') {
      const p = pending.get(id);
      if (p?.agent) { clearTimer(p.timer); pending.delete(id); agentId = null; p.resolve(payload); }
    } else if (type === 'remembered') { // T17: the laptop stored the pairing
      if (rememberWait) { clearTimer(rememberWait.timer); rememberWait.resolve({ ok: true, label: payload.label }); rememberWait = null; }
    } else if (type === 'ping') peer?.send(encode('pong', {}));
    else if (type === 'bye') onBye(payload?.reason);
  }

  function onBye(reason) {
    if (reason === 'ended' || reason === 'new_session') halt('ended', { reason });
    else onLost('host_bye');
  }

  // DataChannel or ICE died. Before auth: fail this attempt (Retry button; no unbounded reconnect loop). After: reconnect loop (host goes back to waiting).
  function onLost(reason) {
    if (phase === 'stopped') return;
    flushPending('disconnected');
    if (!authed) return failP2p(reason === 'ice_failed' ? 'ice_failed' : 'timeout');
    teardownPeer();
    closeSignaling();
    retryCount = 0; episodeStart = null;
    phase = 'connecting';
    const g = ++gen;
    screen('connecting', { step: 'contacting', reconnecting: true });
    timers.retry = setTimer(() => { if (g === gen) attempt(); }, 1000);
  }

  async function failP2p(reason, remote = false) {
    if (phase === 'stopped' || phase === 'connected') return;
    const g = ++gen;
    const p = peer;
    if (!remote && (reason === 'timeout' || reason === 'ice_failed')) signaling?.send(clientMsg.p2pFailed(reason));
    let diag = null;
    try { diag = p ? await p.diag() : null; } catch { /* best effort */ }
    if (g !== gen) return;
    phase = 'stopped';
    stopAll(); teardownPeer(); closeSignaling(); flushPending('disconnected');
    screen('p2p_failed', { reason, remote, diag });
  }

  function sendRun(type, payload, id) {
    if (phase !== 'connected' || !peer) return false;
    try { return !!peer.send(encode(type, payload, id)); } catch { return false; }
  }

  return {
    get phase() { return phase; },
    start() { retryCount = 0; episodeStart = null; return attempt(); },
    // Manual "Retry" / "Try again" button.
    retry() { retryCount = 0; episodeStart = null; return attempt(); },
    end() { halt('ended', { reason: 'local' }); },
    // -> Promise<{ok, error?, info?}>; never rejects. Errors: not_connected, timeout, disconnected, too_large.
    sendCmd(action, args = {}) {
      if (phase !== 'connected' || !peer) return Promise.resolve({ ok: false, error: 'not_connected' });
      const id = String(++nextId);
      let msg;
      try { msg = encode('cmd', { action, args }, id); } catch { return Promise.resolve({ ok: false, error: 'too_large' }); }
      return new Promise((resolve) => {
        const timer = setTimer(() => { pending.delete(id); resolve({ ok: false, error: 'timeout' }); }, T.cmdTimeoutMs);
        pending.set(id, { resolve, timer });
        if (!peer.send(msg)) { clearTimer(timer); pending.delete(id); resolve({ ok: false, error: 'not_connected' }); }
      });
    },
    // Voice command (docs/VOICE.md). onDelta({text, attempt}) per streamed chunk. -> the voice-result payload {ok, reply?, ran?, error?},
    // or a local {ok:false, error: 'bad_text'|'disconnected'|'busy'|'timeout'}. One at a time; never rejects.
    sendVoice(text, onDelta) {
      const t = typeof text === 'string' ? text.trim() : '';
      if (t.length < 1 || t.length > MAX_VOICE_CHARS) return Promise.resolve({ ok: false, error: 'bad_text' });
      if (phase !== 'connected' || !peer) return Promise.resolve({ ok: false, error: 'disconnected' });
      if (voiceId !== null) return Promise.resolve({ ok: false, error: 'busy' });
      const id = String(++nextId);
      let msg;
      try { msg = encode('voice', { text: t }, id); } catch { return Promise.resolve({ ok: false, error: 'bad_text' }); }
      return new Promise((resolve) => {
        const end = (r) => { clearTimer(timer); pending.delete(id); if (voiceId === id) voiceId = null; resolve(r); };
        const timer = setTimer(() => end({ ok: false, error: 'timeout' }), T.voiceTimeoutMs);
        pending.set(id, { resolve, timer, voice: true, onDelta });
        voiceId = id;
        let sent = false;
        try { sent = peer.send(msg); } catch { /* a throwing transport counts as a failed send */ }
        if (!sent) end({ ok: false, error: 'disconnected' });
      });
    },
    // Point agent (docs/AGENT.md). onStep({n, kind, text, tool?, ok?}) per step. -> the agent-result payload {ok, reply?, steps,
    // error?}, or a local {ok:false, error} like sendVoice. A sent request's promise has .id, for agentStop/agentConfirm.
    sendAgent(text, { onStep } = {}) {
      const t = typeof text === 'string' ? text.trim() : '';
      if (t.length < 1 || t.length > MAX_VOICE_CHARS) return Promise.resolve({ ok: false, error: 'bad_text' });
      if (phase !== 'connected' || !peer) return Promise.resolve({ ok: false, error: 'disconnected' });
      if (agentId !== null) return Promise.resolve({ ok: false, error: 'busy' });
      const id = String(++nextId);
      let msg;
      try { msg = encode('agent', { text: t }, id); } catch { return Promise.resolve({ ok: false, error: 'bad_text' }); }
      const run = new Promise((resolve) => {
        const end = (r) => { clearTimer(timer); pending.delete(id); if (agentId === id) agentId = null; resolve(r); };
        const timer = setTimer(() => end({ ok: false, error: 'timeout' }), T.agentTimeoutMs);
        pending.set(id, { resolve, timer, agent: true, onStep });
        agentId = id;
        let sent = false;
        try { sent = peer.send(msg); } catch { /* a throwing transport counts as a failed send */ }
        if (!sent) end({ ok: false, error: 'disconnected' });
      });
      return Object.assign(run, { id });
    },
    agentStop(id) { return sendRun('agent-stop', {}, id); }, // -> whether it was sent
    agentConfirm(id, n, ok) { return sendRun('agent-confirm', { n, ok: ok === true }, id); }, // n: the confirm step's number
    // T17: ask the laptop to remember this pairing. -> {ok:true,label?} once it confirmed, else {ok:false,error}. Never rejects.
    remember(label) {
      if (phase !== 'connected' || !peer) return Promise.resolve({ ok: false, error: 'not_connected' });
      if (rememberWait) return Promise.resolve({ ok: false, error: 'busy' });
      let msg;
      try { msg = encode('remember', label ? { label } : {}); } catch { return Promise.resolve({ ok: false, error: 'too_large' }); }
      return new Promise((resolve) => {
        const timer = setTimer(() => { rememberWait = null; resolve({ ok: false, error: 'timeout' }); }, T.cmdTimeoutMs * 2);
        rememberWait = { resolve, timer };
        if (!peer.send(msg)) { clearTimer(timer); rememberWait = null; resolve({ ok: false, error: 'not_connected' }); }
      });
    },
    // The page became visible again after being backgrounded: probe the link right away.
    nudge() {
      if (phase === 'connected') { missed = Math.max(missed, T.maxMissedPings - 1); peer?.send(encode('ping', {})); }
    },
  };
}
