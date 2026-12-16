// Phone Voice tab (docs/VOICE.md): mic (when supported) or text box -> sendVoice -> live reply and what ran.
import { registerTab, sendVoice, haptic, onConnection } from './app.js';
import { speechSupport, createVoiceState, createReply, resultModel, micErrorText, shouldRetryLang,
  createTranscript, createMicGate, createMicLog, MIC_SETTLE_MS, MIC_CLOSE_MS,
} from './voice-logic.js';

const NOTHING = micErrorText('no-speech');
const STOP_WAIT_MS = 2500;
const CLOSING = 'Mic is still closing. Tap again in a moment.';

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
    let recTok = 0;
    let tx = createTranscript();
    let stopWait = null;
    let retryWait = null;
    const gate = createMicGate();
    const log = createMicLog();
    let listens = 0;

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
    const L = (name, detail) => { log.add(name, Date.now(), detail); vlog.textContent = log.text; };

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

    // how: 'abort' (we cancel it), 'ending' (it errored and ends by itself), 'ended' (its end event fired).
    // The gate hears when a cancelled one has really ended, so the next start does not race its shutdown (iOS).
    function stopListening(to, how = 'abort') {
      const r = rec; const tok = recTok; rec = null;
      clearTimeout(stopWait); stopWait = null;
      clearTimeout(retryWait); retryWait = null;
      if (r) {
        r.onresult = r.onerror = null;
        if (how === 'ended') { r.onend = null; gate.ended(tok, Date.now()); }
        else {
          r.onend = () => { L('old-end'); gate.ended(tok, Date.now()); };
          gate.closing(tok, Date.now());
          if (how === 'abort') { try { r.abort(); } catch { /* already stopped */ } }
        }
      }
      if (to) vs.go(to);
    }
    function listen() {
      let standalone = 'no';
      try { if (window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true) standalone = 'yes'; } catch { /* keep no */ }
      log.start(Date.now(), `n=${++listens} lang=${navigator.language} standalone=${standalone}`);
      if (!gate.canStart(Date.now())) {
        L('gate-wait');
        err.textContent = ''; status.textContent = CLOSING;
        setTimeout(() => { if (status.textContent === CLOSING) status.textContent = ''; }, MIC_SETTLE_MS);
        return;
      }
      if (!vs.go('listening')) return;
      err.textContent = ''; status.textContent = 'Listening…';
      L('tap');
      begin(navigator.language || 'en-US');
    }
    function finish(how) {
      const text = tx.text;
      L('heard', text.length);
      stopListening(null, how);
      status.textContent = '';
      if (vs.state !== 'listening') return;
      if (!text) { vs.go('idle'); err.textContent = NOTHING; sync(); return; }
      input.value = text.slice(0, 500);
      submit(input.value); // listening -> sending
    }
    function begin(lang) {
      tx = createTranscript();
      const r = new Rec();
      rec = r; recTok = gate.started();
      L('new', lang);
      for (const n of ['start', 'audiostart', 'soundstart', 'speechstart', 'speechend', 'soundend', 'audioend', 'nomatch']) {
        r.addEventListener(n, () => L(rec === r ? n : `old-${n}`));
      }
      r.lang = lang;
      r.interimResults = true;
      r.continuous = false;
      r.onresult = (ev) => { L('result', ev.results?.length); input.value = tx.add(ev.results, ev.resultIndex).slice(0, 500); };
      r.onerror = (ev) => {
        L('error', ev.error);
        if (shouldRetryLang(ev.error, r.lang)) { L('retry-en'); retryEnglish(r); return; }
        fail(ev.error, 'ending');
      };
      r.onend = () => { L('end'); finish('ended'); };
      try { r.start(); } catch { L('start-throw'); fail('start', 'ended'); return; } // never started: nothing to wait for
      sync();
    }
    function fail(code, how) {
      stopListening('error', how);
      status.textContent = '';
      err.textContent = micErrorText(code);
      sync();
    }
    // The errored recognizer ends by itself: never abort it, and start the en-US one only after its end event
    // (or MIC_CLOSE_MS, when the gate counts it as ended), so the two never overlap. Still 'listening' meanwhile.
    function retryEnglish(old) {
      const tok = recTok;
      stopListening(null, 'ending');
      let done = false;
      const go = () => {
        if (done) return;
        done = true; clearTimeout(retryWait); retryWait = null;
        if (vs.state === 'listening' && !rec) begin('en-US');
      };
      old.onend = () => { L('old-end'); gate.ended(tok, Date.now()); go(); };
      retryWait = setTimeout(go, MIC_CLOSE_MS);
    }
    mic.addEventListener('click', () => {
      haptic();
      if (vs.state !== 'listening') { listen(); return; }
      if (!rec) { cancelListen(); return; } // waiting for the language retry: a tap cancels
      if (stopWait) return; // already finishing
      // stop() should fire onend, which sends. iOS sometimes never fires it: finish with what we heard after STOP_WAIT_MS.
      const r = rec;
      L('stop-tap');
      status.textContent = 'Finishing…';
      try { r.stop(); } catch { /* already stopped */ }
      stopWait = setTimeout(() => { if (rec === r) { L('stop-timeout'); finish('abort'); } }, STOP_WAIT_MS);
    });
    const cancelListen = () => {
      if (vs.state !== 'listening') return;
      L('cancel');
      stopListening('idle'); status.textContent = ''; sync();
    };
    onConnection((on) => { if (!on) cancelListen(); });
    document.addEventListener('visibilitychange', () => { if (document.hidden) cancelListen(); });

    root.append(...(Rec ? [mic] : []), input, send, status, out, ranList, err, vlog);
    sync();
  },
});
