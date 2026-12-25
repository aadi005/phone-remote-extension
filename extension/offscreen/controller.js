// Offscreen session controller: the state machine of PLAN 2.5 wired to signaling, WebRTC and DC auth.
// All side effects come in through `deps` so node:test can drive it with fakes.
//   deps: {send(portMsg), createSignaling, createHost, createDcAuth, setTimer, clearTimer}
// Port messages follow PLAN 2.3. Never logs k, tokens or SDP.
import { joinToken } from '../shared/pairing.js';
import { clientMsg } from '../shared/signal.js';
import { encode, decode, createRateLimiter, PING_INTERVAL_MS, AGENT_TOOLS, MAX_AGENT_STEPS, MAX_AGENT_TEXT } from '../shared/protocol.js';
import { wrapOffer, checkAnswer } from './sdp-mac.js';

const MAX_MISSED_PINGS = 3;

export function createController(deps) {
  const { send } = deps;
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((id) => clearTimeout(id));

  let phase = 'idle';
  let cfg = null; // {room, k, config}
  let sigGen = 0; // identifies the current signaling client
  let negGen = 0; // identifies the current peer-connection attempt
  let signaling = null;
  let host = null;
  let auth = null;
  let authed = false;
  let lastState = null;
  let limiter = null;
  let voiceLimiter = createRateLimiter(10, 60000); // 10 voice requests per minute, per session (survives reconnects: it caps provider cost)
  let missed = 0;
  const timers = { wait: null, connect: null, ice: null, ping: null, hb: null };

  const T = () => cfg.config.timings;
  function stop(name) { if (timers[name] !== null) { clearTimer(timers[name]); timers[name] = null; } }
  function setPhase(p, detail = null, room = cfg?.room) {
    phase = p;
    send({ kind: 'phase', phase: p, detail, room });
  }

  function teardownPeer() {
    negGen++;
    stop('connect'); stop('ice'); stop('ping');
    auth?.cancel();
    const h = host;
    host = null; auth = null; authed = false;
    h?.close();
  }
  function closeSignaling() {
    sigGen++;
    const s = signaling;
    signaling = null;
    s?.close();
  }
  function startWaitWindow() {
    stop('wait');
    timers.wait = setTimer(goDormant, T().waitWindowMs);
  }
  function goDormant() {
    teardownPeer(); closeSignaling(); stop('wait'); stop('hb');
    const room = cfg?.room; // capture before clearing: the SW rejects a report without the room
    cfg = null; lastState = null;
    setPhase('dormant', null, room);
  }

  async function openSignaling() {
    const g = ++sigGen;
    const token = await joinToken(cfg.k, cfg.room);
    if (g !== sigGen) return;
    signaling = deps.createSignaling({
      url: cfg.config.signalUrl, room: cfg.room, token,
      onMessage: (m) => { if (g === sigGen) onSignal(m); },
      onStatus: (s, info) => {
        if (g !== sigGen) return;
        if (s === 'fatal') { teardownPeer(); setPhase('waiting', `signaling_fatal_${info.code}`); }
        else if (s === 'closed' && (phase === 'waiting' || phase === 'p2p_failed')) setPhase(phase, 'signaling_down');
        else if (s === 'open' && (phase === 'waiting' || phase === 'p2p_failed')) setPhase(phase, null);
      },
    });
  }

  // Back to "waiting for a phone". keepSignaling: the signaling socket is still good (pre-connect failures).
  function startWaiting(detail = null, keepSignaling = false) {
    teardownPeer();
    setPhase('waiting', detail);
    startWaitWindow();
    if (!keepSignaling || !signaling) { closeSignaling(); openSignaling(); }
  }

  function failP2p(reason) {
    const h = host;
    const room = cfg?.room;
    h?.diag().then((d) => send({ kind: 'diag', ...d, room }), () => {});
    signaling?.send(clientMsg.p2pFailed(reason));
    teardownPeer();
    setPhase('p2p_failed', reason);
    startWaitWindow();
  }
  function connectionLost(detail) {
    if (phase === 'connected') startWaiting(detail);
    else failP2p(detail === 'ice_failed' ? 'ice_failed' : 'timeout');
  }

  function onSignal(m) {
    switch (m.t) {
      case 'peer-joined': return void startNegotiation();
      case 'answer': return void onAnswer(m);
      case 'peer-left':
      case 'bye':
        if (phase === 'negotiating' || phase === 'connecting' || phase === 'authenticating') startWaiting(m.t === 'bye' ? 'phone_bye' : 'peer_left', true);
        return;
      case 'p2p-failed':
        if (phase !== 'connected') { teardownPeer(); setPhase('p2p_failed', `phone_${m.reason}`); startWaitWindow(); }
        return;
      default: // 'joined' / 'error': nothing to do
    }
  }

  async function startNegotiation() {
    if (!cfg || phase === 'connected') return;
    teardownPeer();
    stop('wait');
    const n = negGen;
    setPhase('negotiating');
    timers.connect = setTimer(() => { if (n === negGen) failP2p('timeout'); }, T().connectTimeoutMs);
    try {
      host = deps.createHost({
        iceServers: cfg.config.iceServers,
        gatherCapMs: T().gatherCapMs,
        onState: (ev) => { if (n === negGen) onHostState(ev); },
        onMessage: (raw) => { if (n === negGen) onDcMessage(raw); },
      });
      const sdp = await host.offer();
      if (n !== negGen) return;
      const msg = await wrapOffer(cfg.k, cfg.room, sdp);
      if (n !== negGen) return;
      if (!signaling?.send(msg)) failP2p('timeout');
    } catch {
      if (n === negGen) failP2p('ice_failed');
    }
  }

  async function onAnswer(m) {
    if (phase !== 'negotiating' || !host) return;
    const n = negGen;
    const r = await checkAnswer(cfg.k, cfg.room, m);
    if (n !== negGen) return;
    if (!r.ok) { // tampered / wrong key: refuse, keep waiting for a legitimate phone
      startWaiting(r.error, true);
      return;
    }
    setPhase('connecting');
    try {
      await host.acceptAnswer(r.sdp);
    } catch {
      if (n === negGen) failP2p('ice_failed');
    }
  }

  function onHostState(ev) {
    if (ev.kind === 'dc-open') {
      if (phase === 'connecting') startAuth();
    } else if (ev.kind === 'dc-close') {
      if (phase === 'connected') connectionLost('dc_closed');
      else if (phase === 'connecting' || phase === 'authenticating') startWaiting('dc_closed', true);
    } else if (ev.kind === 'ice') {
      const n = negGen;
      if (ev.state === 'connected' || ev.state === 'completed') stop('ice');
      else if (ev.state === 'disconnected') {
        stop('ice');
        timers.ice = setTimer(() => { if (n === negGen) connectionLost('ice_failed'); }, T().iceDisconnectGraceMs);
      } else if (ev.state === 'failed') connectionLost('ice_failed');
    }
  }

  function startAuth() {
    const n = negGen;
    setPhase('authenticating');
    auth = deps.createDcAuth({
      k: cfg.k, room: cfg.room, role: 'host',
      send: (s) => host?.send(s),
      setTimer, clearTimer,
      onOk: () => { if (n === negGen) onAuthOk(); },
      onFail: (r) => { if (n === negGen) { host?.send(encode('bye', { reason: 'auth' })); startWaiting(`auth_${r}`, true); } },
    });
    auth.start();
  }

  function onAuthOk() {
    authed = true;
    stop('connect');
    closeSignaling(); // PLAN 1.2 step 10: signaling is no longer needed
    limiter = createRateLimiter();
    missed = 0;
    setPhase('connected');
    if (lastState) pushState();
    const room = cfg.room;
    host.diag().then((d) => send({ kind: 'diag', ...d, room }), () => {});
    const n = negGen;
    const tick = () => {
      if (n !== negGen) return;
      if (++missed > MAX_MISSED_PINGS) return connectionLost('ping_timeout');
      host?.send(encode('ping', {}));
      timers.ping = setTimer(tick, PING_INTERVAL_MS);
    };
    timers.ping = setTimer(tick, PING_INTERVAL_MS);
  }

  function onDcMessage(raw) {
    if (!authed) { auth?.handle(raw); return; } // anything but auth messages is ignored until auth-ok
    missed = 0;
    const allowed = limiter.allow();
    const d = decode(raw);
    if (!d.ok) {
      // unknown_action only comes from a 'cmd' whose envelope and id already passed: a phone newer than this extension.
      if (d.error === 'unknown_action' && allowed) host.send(encode('ack', { ok: false, error: 'unknown_action' }, JSON.parse(raw).id));
      return;
    }
    const { type, id, payload } = d.msg;
    if (type === 'cmd') {
      if (!allowed) host.send(encode('ack', { ok: false, error: 'rate_limited' }, id));
      else send({ kind: 'cmd', id, action: payload.action, args: payload.args });
    } else if (type === 'voice') {
      if (!allowed || !voiceLimiter.allow()) host.send(encode('voice-result', { ok: false, error: 'rate_limited' }, id));
      else send({ kind: 'voice', id, text: payload.text });
    } else if (type === 'agent') { // shares the voice quota: both cost provider calls
      if (!allowed || !voiceLimiter.allow()) host.send(encode('agent-result', { ok: false, steps: 0, error: 'rate_limited' }, id));
      else send({ kind: 'agent', id, text: payload.text });
    } else if (!allowed) {
      // drop
    } else if (type === 'ping') host.send(encode('pong', {}));
    else if (type === 'agent-stop') send({ kind: 'agent-stop', id });
    else if (type === 'agent-confirm') send({ kind: 'agent-confirm', id, n: payload.n, ok: payload.ok });
    else if (type === 'bye') connectionLost('phone_bye');
    else if (type === 'remember') send({ kind: 'remember', label: payload.label ?? '' }); // T17: SW stores k, then confirms
  }

  // Encodes and re-decodes: the phone is never sent what its decoder would reject. Throws when oversize.
  function checked(kind, p, id) {
    const s = encode(kind, p, id);
    return decode(s).ok ? s : null;
  }
  // Picks fields (like ack).
  function relayVoice(m) {
    const ok = (p) => checked(m.kind, p, m.id);
    const p = m.kind === 'voice-delta' ? { text: m.text, attempt: m.attempt } : { ok: !!m.ok };
    if (m.kind === 'voice-result') {
      if (m.reply != null) p.reply = m.reply;
      if (m.error != null) p.error = m.error;
      if (m.ran != null) p.ran = m.ran;
    }
    let s = null;
    try { s = ok(p); } catch { /* oversize */ }
    if (s === null && m.kind === 'voice-result') {
      try { s = ok({ ok: false, error: 'provider_error' }); } catch { /* ignore */ }
    }
    if (s !== null) host.send(s);
  }

  // The SW's step is the loop's full one: only the DataChannel fields go on. Steps are capped here; slot 160 is kept for
  // the final/error step. A tool name the model invented is left out.
  function relayAgent(m) {
    let p;
    if (m.kind === 'agent-step') {
      const step = m.step ?? {};
      if (step.kind !== 'final' && step.kind !== 'error' && step.n >= MAX_AGENT_STEPS) return;
      p = { n: Math.min(step.n, MAX_AGENT_STEPS), kind: step.kind, text: String(step.text ?? '').slice(0, MAX_AGENT_TEXT) };
      if (AGENT_TOOLS.includes(step.tool)) p.tool = step.tool;
      if (typeof step.result?.ok === 'boolean') p.ok = step.result.ok;
    } else {
      p = { ok: !!m.ok, steps: Math.min(m.steps, MAX_AGENT_STEPS) };
      if (m.reply != null) p.reply = m.reply;
      if (m.error != null) p.error = m.error;
    }
    let s = null;
    try { s = checked(m.kind, p, m.id); } catch { /* oversize */ }
    if (s === null && m.kind === 'agent-result') {
      try { s = checked(m.kind, { ok: false, steps: 0, error: 'provider_error' }, m.id); } catch { /* ignore */ }
    }
    if (s !== null) host.send(s);
  }

  function pushState() {
    try { host?.send(encode('state', lastState)); } catch { /* oversize: drop */ }
  }

  function heartbeat() {
    timers.hb = setTimer(() => {
      if (phase === 'idle' || phase === 'dormant') return;
      send({ kind: 'heartbeat' });
      heartbeat();
    }, cfg ? T().heartbeatMs : 20000);
  }

  function reset() {
    teardownPeer(); closeSignaling(); stop('wait'); stop('hb');
    cfg = null; lastState = null;
  }

  return {
    get phase() { return phase; },
    // Handles one SW -> offscreen port message (PLAN 2.3).
    onSwMessage(m) {
      if (!m || typeof m !== 'object') return;
      switch (m.kind) {
        case 'init':
          if (cfg && cfg.room === m.room && cfg.k === m.k && phase !== 'idle') { // SW restarted: same session
            cfg.config = m.config;
            send({ kind: 'phase', phase, detail: null, room: cfg.room });
            return;
          }
          if (host?.isOpen) host.send(encode('bye', { reason: 'new_session' }));
          reset();
          voiceLimiter = createRateLimiter(10, 60000);
          cfg = { room: m.room, k: m.k, config: m.config };
          stop('hb'); heartbeat();
          startWaiting();
          return;
        case 'ack':
          if (authed && host?.isOpen) {
            const p = { ok: !!m.ok };
            if (m.error) p.error = m.error;
            if (m.info !== undefined) p.info = m.info;
            try { host.send(encode('ack', p, m.id)); } catch { host.send(encode('ack', { ok: !!m.ok }, m.id)); }
          }
          return;
        case 'voice-delta':
        case 'voice-result':
          if (authed && host?.isOpen) relayVoice(m);
          return;
        case 'agent-step':
        case 'agent-result':
          if (authed && host?.isOpen) relayAgent(m);
          return;
        case 'remembered': // SW stored the pairing: tell the phone it may keep its copy too
          if (authed && host?.isOpen) {
            const p = typeof m.label === 'string' && m.label ? { label: m.label.slice(0, 100) } : {};
            try { host.send(encode('remembered', p)); } catch { /* ignore */ }
          }
          return;
        case 'state':
          lastState = m.state;
          if (authed) pushState();
          return;
        case 'end':
          if (host?.isOpen) host.send(encode('bye', { reason: 'ended' }));
          reset();
          phase = 'idle';
          return;
        case 'resume':
          if (cfg && (phase === 'p2p_failed' || phase === 'waiting')) startWaiting();
          return;
        default:
      }
    },
  };
}
