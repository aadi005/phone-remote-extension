// Speech-recognition orchestration shared by the phone tabs (docs/VOICE.md): recognizer lifecycle, the mic gate,
// the retry-in-English path and the diagnostic log. No DOM: the tab owns what is shown and drives it via callbacks.
import { speechSupport, micErrorText, shouldRetryLang,
  createTranscript, createMicGate, createMicLog, MIC_CLOSE_MS,
} from './voice-logic.js';

export const NOTHING = micErrorText('no-speech');
export const CLOSING = 'Mic is still closing. Tap again in a moment.';
const STOP_WAIT_MS = 2500;

// One gate for the whole page: tabs must not start a recognizer while another one is live or closing (iOS).
const gate = createMicGate();

// Callbacks: onLog(text) log line changed; onWait(message) start refused, try later; onListen() -> false refuses the
// start; onStart() a recognizer is running; onText(text) live transcript; onFinishing() stop() accepted;
// onFinal(text) listening over, '' if nothing was heard; onError(message); onCancel() cancelled.
export function createMic({ onLog, onWait, onListen, onStart, onText, onFinishing, onFinal, onError, onCancel }) {
  const Rec = speechSupport(window);
  let listening = false;
  let rec = null;
  let recTok = 0;
  let tx = createTranscript();
  let stopWait = null;
  let retryWait = null;
  const log = createMicLog();
  let listens = 0;
  const L = (name, detail) => { log.add(name, Date.now(), detail); onLog(log.text); };

  // how: 'abort' (we cancel it), 'ending' (it errored and ends by itself), 'ended' (its end event fired).
  // The gate hears when a cancelled one has really ended, so the next start does not race its shutdown (iOS).
  function stopListening(how = 'abort') {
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
  }
  function start() {
    let standalone = 'no';
    try { if (window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true) standalone = 'yes'; } catch { /* keep no */ }
    log.start(Date.now(), `n=${++listens} lang=${navigator.language} standalone=${standalone}`);
    if (!gate.canStart(Date.now())) {
      L('gate-wait');
      onWait(CLOSING);
      return;
    }
    if (!onListen()) return;
    listening = true;
    L('tap');
    begin(navigator.language || 'en-US');
  }
  function finish(how) {
    const text = tx.text;
    L('heard', text.length);
    stopListening(how);
    if (!listening) return;
    listening = false;
    onFinal(text);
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
    r.onresult = (ev) => { L('result', ev.results?.length); onText(tx.add(ev.results, ev.resultIndex)); };
    r.onerror = (ev) => {
      L('error', ev.error);
      if (shouldRetryLang(ev.error, r.lang)) { L('retry-en'); retryEnglish(r); return; }
      fail(ev.error, 'ending');
    };
    r.onend = () => { L('end'); finish('ended'); };
    try { r.start(); } catch { L('start-throw'); fail('start', 'ended'); return; } // never started: nothing to wait for
    onStart();
  }
  function fail(code, how) {
    stopListening(how);
    listening = false;
    onError(micErrorText(code));
  }
  // The errored recognizer ends by itself: never abort it, and start the en-US one only after its end event
  // (or MIC_CLOSE_MS, when the gate counts it as ended), so the two never overlap. Still listening meanwhile.
  function retryEnglish(old) {
    const tok = recTok;
    stopListening('ending');
    let done = false;
    const go = () => {
      if (done) return;
      done = true; clearTimeout(retryWait); retryWait = null;
      if (listening && !rec) begin('en-US');
    };
    old.onend = () => { L('old-end'); gate.ended(tok, Date.now()); go(); };
    retryWait = setTimeout(go, MIC_CLOSE_MS);
  }
  // The user is done talking. While waiting for the language retry this cancels.
  function stop() {
    if (!rec) { cancel(); return; }
    if (stopWait) return; // already finishing
    // stop() should fire onend, which sends. iOS sometimes never fires it: finish with what we heard after STOP_WAIT_MS.
    const r = rec;
    L('stop-tap');
    onFinishing();
    try { r.stop(); } catch { /* already stopped */ }
    stopWait = setTimeout(() => { if (rec === r) { L('stop-timeout'); finish('abort'); } }, STOP_WAIT_MS);
  }
  // Drop what was heard. Does nothing unless listening.
  function cancel() {
    if (!listening) return;
    L('cancel');
    stopListening();
    listening = false;
    onCancel();
  }
  return { supported: Boolean(Rec), start, stop, cancel };
}
