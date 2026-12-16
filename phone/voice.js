// Phone Voice tab (docs/VOICE.md): mic (when supported) or text box -> sendVoice -> live reply and what ran.
import { registerTab, sendVoice, haptic, onConnection } from './app.js';
import { speechSupport, createVoiceState, createReply, resultModel } from './voice-logic.js';

const BLOCKED = 'Microphone is blocked. Allow it in the browser settings, or type instead.';
const NOTHING = 'Heard nothing — try again.';
const MIC_ERRORS = {
  'not-allowed': BLOCKED,
  'service-not-allowed': BLOCKED,
  'no-speech': NOTHING,
  'audio-capture': 'No microphone found.',
  network: 'Speech recognition needs a connection.',
};

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

registerTab({
  id: 'voice', label: 'Voice', icon: '🎤',
  mount(root) {
    const vs = createVoiceState();
    const reply = createReply();
    const Rec = speechSupport(window);
    let rec = null;

    const input = el('textarea', 'ktext vtext');
    input.maxLength = 500;
    input.rows = 3;
    input.placeholder = 'Say or type a command';
    input.setAttribute('aria-label', 'Voice command');
    const mic = el('button', 'btn vmic', '🎤 Tap to speak');
    mic.type = 'button';
    const send = el('button', 'btn primary', 'Send');
    send.type = 'button';
    const status = el('p', 'msub', '');
    const out = el('p', 'vreply');
    out.setAttribute('aria-live', 'polite');
    const ranList = el('ul', 'vran');
    const err = el('p', 'verr');

    const busy = () => vs.state === 'sending' || vs.state === 'streaming';
    const sync = () => {
      const listening = vs.state === 'listening';
      input.disabled = busy() || listening;
      send.disabled = busy() || listening;
      mic.disabled = busy();
      mic.textContent = listening ? '■ Stop' : '🎤 Tap to speak';
    };

    async function submit(raw) {
      raw = String(raw).trim();
      if (!raw || !vs.go('sending')) return;
      reply.reset();
      out.textContent = ''; err.textContent = ''; status.textContent = 'Sending…';
      ranList.replaceChildren();
      sync();
      const res = await sendVoice(raw, (d) => {
        if (vs.state === 'sending') { vs.go('streaming'); status.textContent = ''; }
        out.textContent = reply.add(d);
      });
      const m = resultModel(res);
      vs.go(m.error ? 'error' : 'done'); // 'sending'/'streaming' may go to either
      status.textContent = '';
      if (typeof res?.reply === 'string') out.textContent = res.reply;
      ranList.replaceChildren(...m.rows.map((r) => el('li', r.ok ? 'vok' : 'vbad', `${r.ok ? '✓' : '✗'} ${r.label}`)));
      err.textContent = m.error || '';
      if (!m.error) input.value = '';
      sync();
    }

    send.addEventListener('click', () => { haptic(); submit(input.value); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!send.disabled) submit(input.value); }
    });

    function stopListening(to) {
      const r = rec; rec = null;
      if (r) { r.onresult = r.onerror = r.onend = null; try { r.abort(); } catch { /* already stopped */ } }
      if (to) vs.go(to);
    }
    function listen() {
      if (!vs.go('listening')) return;
      err.textContent = ''; status.textContent = 'Listening…';
      let finalText = '';
      let lastInterim = '';
      rec = new Rec();
      rec.lang = navigator.language || 'en-US';
      rec.interimResults = true;
      rec.continuous = false;
      rec.onresult = (ev) => {
        let interim = '';
        for (let i = ev.resultIndex; i < ev.results.length; i++) {
          const t = ev.results[i][0]?.transcript || '';
          if (ev.results[i].isFinal) finalText += t; else interim += t;
        }
        lastInterim = interim;
        input.value = (finalText + interim).slice(0, 500);
      };
      rec.onerror = (ev) => {
        stopListening('error');
        status.textContent = '';
        err.textContent = MIC_ERRORS[ev.error] || 'Could not hear you. Try again or type.';
        sync();
      };
      rec.onend = () => {
        const text = (finalText || lastInterim).trim();
        stopListening();
        status.textContent = '';
        if (vs.state !== 'listening') return;
        if (!text) { vs.go('idle'); err.textContent = NOTHING; sync(); return; }
        input.value = text.slice(0, 500);
        submit(input.value); // listening -> sending
      };
      try { rec.start(); } catch { rec.onerror({ error: 'start' }); return; }
      sync();
    }
    mic.addEventListener('click', () => {
      haptic();
      if (vs.state === 'listening') { status.textContent = 'Finishing…'; rec.stop(); } else listen(); // stop() fires onend, which sends
    });
    const cancelListen = () => {
      if (vs.state !== 'listening') return;
      stopListening('idle'); status.textContent = ''; sync();
    };
    onConnection((on) => { if (!on) cancelListen(); });
    document.addEventListener('visibilitychange', () => { if (document.hidden) cancelListen(); });

    root.append(...(Rec ? [mic] : []), input, send, status, out, ranList, err);
    sync();
  },
});
