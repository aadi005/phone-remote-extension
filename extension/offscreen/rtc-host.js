// WebRTC host (offerer) side. Lives in the offscreen document (service workers have no RTCPeerConnection).
// Non-trickle ICE: offer() resolves once gathering completes or after gatherCapMs, with all candidates in the SDP.
// Never logs SDP.

// Candidate types ("host" | "srflx" | "prflx" | "relay") counted from an SDP or a candidate line list.
export function candidateTypes(sdp) {
  const out = { host: 0, srflx: 0, prflx: 0, relay: 0 };
  for (const m of String(sdp).matchAll(/^a=candidate:.*? typ (host|srflx|prflx|relay)\b/gm)) out[m[1]]++;
  return out;
}

// opts: {iceServers, onState(ev), onMessage(raw), gatherCapMs?, RTCPeerConnectionImpl?}
// onState events: {kind:'ice', state} | {kind:'dc-open'} | {kind:'dc-close'}
export function createHost(opts) {
  const { iceServers, onState, onMessage } = opts;
  const gatherCapMs = opts.gatherCapMs ?? 3000;
  const PC = opts.RTCPeerConnectionImpl ?? globalThis.RTCPeerConnection;
  const pc = new PC({ iceServers });
  const dc = pc.createDataChannel('remote', { ordered: true });
  let closed = false;
  let localSdp = null;
  const emit = (ev) => { if (!closed) onState(ev); };

  dc.onopen = () => emit({ kind: 'dc-open' });
  dc.onclose = () => emit({ kind: 'dc-close' });
  dc.onmessage = (e) => { if (!closed && typeof e.data === 'string') onMessage(e.data); };
  pc.oniceconnectionstatechange = () => emit({ kind: 'ice', state: pc.iceConnectionState });

  function waitForGathering() {
    return new Promise((resolve) => {
      if (pc.iceGatheringState === 'complete') return resolve();
      const done = () => { clearTimeout(t); pc.removeEventListener('icegatheringstatechange', onChange); resolve(); };
      const onChange = () => { if (pc.iceGatheringState === 'complete') done(); };
      const t = setTimeout(done, gatherCapMs);
      pc.addEventListener('icegatheringstatechange', onChange);
    });
  }

  return {
    async offer() {
      await pc.setLocalDescription(await pc.createOffer());
      await waitForGathering();
      localSdp = pc.localDescription.sdp;
      return localSdp;
    },
    async acceptAnswer(sdp) {
      await pc.setRemoteDescription({ type: 'answer', sdp });
    },
    // obj: a ready JSON string (protocol.encode output) or an object. Returns false if the channel is not open.
    send(obj) {
      if (closed || dc.readyState !== 'open') return false;
      try {
        dc.send(typeof obj === 'string' ? obj : JSON.stringify(obj));
        return true;
      } catch {
        return false;
      }
    },
    get isOpen() { return !closed && dc.readyState === 'open'; },
    // Diagnostics for the popup: local candidate type counts and the selected pair's types (no addresses).
    async diag() {
      const d = { local: localSdp ? candidateTypes(localSdp) : null, selected: null };
      try {
        const stats = await pc.getStats();
        let pairId = null;
        stats.forEach((r) => { if (r.type === 'transport' && r.selectedCandidatePairId) pairId = r.selectedCandidatePairId; });
        const pair = pairId ? stats.get(pairId) : null;
        if (pair) {
          const l = stats.get(pair.localCandidateId);
          const r = stats.get(pair.remoteCandidateId);
          d.selected = { local: l?.candidateType ?? null, remote: r?.candidateType ?? null, rttMs: pair.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null };
        }
      } catch { /* diagnostics are best effort */ }
      return d;
    },
    close() {
      if (closed) return;
      closed = true;
      try { dc.close(); } catch { /* already closed */ }
      try { pc.close(); } catch { /* already closed */ }
    },
  };
}
