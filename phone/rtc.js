// WebRTC phone (answerer) side. The host creates the DataChannel "remote"; we receive it via ondatachannel.
// Non-trickle ICE: answer() resolves once gathering completes or after gatherCapMs. Never logs SDP.

export function candidateTypes(sdp) {
  const out = { host: 0, srflx: 0, prflx: 0, relay: 0 };
  for (const m of String(sdp).matchAll(/^a=candidate:.*? typ (host|srflx|prflx|relay)\b/gm)) out[m[1]]++;
  return out;
}

// opts: {iceServers, onState(ev), onMessage(raw), gatherCapMs?, RTCPeerConnectionImpl?}
// onState events: {kind:'ice', state} | {kind:'dc-open'} | {kind:'dc-close'}
export function createPhonePeer(opts) {
  const { iceServers, onState, onMessage } = opts;
  const gatherCapMs = opts.gatherCapMs ?? 3000;
  const PC = opts.RTCPeerConnectionImpl ?? globalThis.RTCPeerConnection;
  const pc = new PC({ iceServers });
  let dc = null;
  let closed = false;
  let localSdp = null;
  const emit = (ev) => { if (!closed) onState(ev); };

  pc.oniceconnectionstatechange = () => emit({ kind: 'ice', state: pc.iceConnectionState });
  pc.ondatachannel = (e) => {
    if (dc) return; // one channel only
    dc = e.channel;
    // Chrome hands us a remote channel that is already 'open' AND still fires an 'open' event afterwards.
    // Report dc-open exactly once, or the session starts DataChannel auth twice (auth_bad_proof).
    let opened = false;
    const markOpen = () => { if (opened) return; opened = true; emit({ kind: 'dc-open' }); };
    dc.onopen = markOpen;
    dc.onclose = () => emit({ kind: 'dc-close' });
    dc.onmessage = (m) => { if (!closed && typeof m.data === 'string') onMessage(m.data); };
    if (dc.readyState === 'open') markOpen();
  };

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
    // Apply the (already MAC-verified) offer and produce the answer SDP with all candidates.
    async answer(offerSdp) {
      await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
      await pc.setLocalDescription(await pc.createAnswer());
      await waitForGathering();
      localSdp = pc.localDescription.sdp;
      return localSdp;
    },
    send(str) {
      if (closed || !dc || dc.readyState !== 'open') return false;
      try { dc.send(str); return true; } catch { return false; }
    },
    get isOpen() { return !closed && !!dc && dc.readyState === 'open'; },
    // For the "Details" disclosure: candidate type counts, ICE state, selected pair types (no addresses).
    async diag() {
      const d = { iceState: pc.iceConnectionState, local: localSdp ? candidateTypes(localSdp) : null, selected: null };
      try {
        const stats = await pc.getStats();
        let pairId = null;
        stats.forEach((r) => { if (r.type === 'transport' && r.selectedCandidatePairId) pairId = r.selectedCandidatePairId; });
        const pair = pairId ? stats.get(pairId) : null;
        if (pair) {
          d.selected = {
            local: stats.get(pair.localCandidateId)?.candidateType ?? null,
            remote: stats.get(pair.remoteCandidateId)?.candidateType ?? null,
          };
        }
      } catch { /* best effort */ }
      return d;
    },
    close() {
      if (closed) return;
      closed = true;
      try { dc?.close(); } catch { /* already closed */ }
      try { pc.close(); } catch { /* already closed */ }
    },
  };
}
