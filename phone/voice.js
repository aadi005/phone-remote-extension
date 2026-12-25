// Phone Voice tab (docs/VOICE.md): mic (when supported) or text box -> sendVoice -> live reply and what ran.
import { registerTab, sendVoice, haptic, onConnection } from './app.js';
import { createVoiceState, createReply, resultModel, MIC_SETTLE_MS } from './voice-logic.js';
import { createMic, NOTHING } from './mic.js';

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

let cancelMic = () => {};

registerTab({
  id: 'voice', label: 'Voice', icon: '🎤',
  leave: () => cancelMic(), // a live recognizer here would block the Point tab's mic
  mount(root) {
    const vs = createVoiceState();
    const reply = createReply();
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
    const vlog = el('p', 'msub vlog');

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

    const speech = createMic({
      onLog: (text) => { vlog.textContent = text; },
      onWait: (message) => {
        err.textContent = ''; status.textContent = message;
        setTimeout(() => { if (status.textContent === message) status.textContent = ''; }, MIC_SETTLE_MS);
      },
      onListen: () => {
        if (!vs.go('listening')) return false;
        err.textContent = ''; status.textContent = 'Listening…';
        return true;
      },
      onStart: sync,
      onText: (text) => { input.value = text.slice(0, 500); },
      onFinishing: () => { status.textContent = 'Finishing…'; },
      onFinal: (text) => {
        status.textContent = '';
        if (vs.state !== 'listening') return;
        if (!text) { vs.go('idle'); err.textContent = NOTHING; sync(); return; }
        input.value = text.slice(0, 500);
        submit(input.value); // listening -> sending
      },
      onError: (message) => {
        vs.go('error');
        status.textContent = '';
        err.textContent = message;
        sync();
      },
      onCancel: () => { vs.go('idle'); status.textContent = ''; sync(); },
    });
    cancelMic = () => speech.cancel();
    mic.addEventListener('click', () => {
      haptic();
      if (vs.state !== 'listening') speech.start();
      else speech.stop();
    });
    onConnection((on) => { if (!on) speech.cancel(); });
    document.addEventListener('visibilitychange', () => { if (document.hidden) speech.cancel(); });

    root.append(...(speech.supported ? [mic] : []), input, send, status, out, ranList, err, vlog);
    sync();
  },
});
