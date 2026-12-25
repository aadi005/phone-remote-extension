// Voice tab logic (docs/VOICE.md). Pure: no DOM, no globals. The UI (V4b) drives these.
// Speech recognition constructor or null. Pass `window` (or any object) in; never reads a global.
export function speechSupport(win) {
  return win?.SpeechRecognition || win?.webkitSpeechRecognition || null;
}

// idle -> listening -> sending -> streaming -> done | error. Typed text skips listening; done/error start over.
const NEXT = Object.freeze({
  idle: ['listening', 'sending'],
  listening: ['sending', 'idle', 'error'],
  sending: ['streaming', 'done', 'error'],
  streaming: ['done', 'error'],
  done: ['idle', 'listening', 'sending'],
  error: ['idle', 'listening', 'sending'],
});

// go(to) -> true if moved; an invalid transition is ignored (state unchanged, returns false).
export function createVoiceState() {
  let state = 'idle';
  return {
    get state() { return state; },
    go(to) {
      if (!NEXT[state].includes(to)) return false;
      state = to;
      return true;
    },
  };
}

// Reply text from voice-delta payloads. The laptop retries once (attempt 2) when the first output was invalid,
// so the first attempt-2 delta discards what attempt 1 streamed.
export function createReply() {
  let text = '';
  let attempt = 1;
  return {
    get text() { return text; },
    add(d) {
      if (typeof d?.text !== 'string') return text;
      if (d.attempt === 2 && attempt === 1) { attempt = 2; text = ''; }
      text += d.text;
      return text;
    },
    reset() { text = ''; attempt = 1; },
  };
}

const ERROR_TEXT = Object.freeze({
  bad_text: 'Say or type something between 1 and 500 characters.',
  busy: 'Still working on the last request.',
  rate_limited: 'Too many requests. Wait a minute and try again.',
  no_key: 'No API key set. Add one in the extension options on your laptop.',
  provider_error: 'The AI service failed. Try again.',
  invalid_output: 'Could not turn that into commands. Try rephrasing.',
  timeout: 'Took too long. Try again.',
  disconnected: 'Lost the connection to your laptop.',
});

// Every VOICE_ERRORS code plus the local 'disconnected'; anything else gets a generic line.
export function errorText(code) {
  return Object.hasOwn(ERROR_TEXT, code) ? ERROR_TEXT[code] : 'Something went wrong. Try again.';
}

const LABELS = Object.freeze({
  'media.toggle': 'Play/pause', 'media.play': 'Play', 'media.pause': 'Pause', 'media.seekBy': 'Skip', 'media.seekTo': 'Seek',
  'media.volumeSet': 'Set volume', 'media.volumeBy': 'Change volume', 'media.muteToggle': 'Mute', 'media.rateBy': 'Change speed',
  'media.rateSet': 'Set speed', 'media.skipAd': 'Skip ad', 'media.next': 'Next', 'media.prev': 'Previous',
  'media.fullscreen': 'Fullscreen', 'scroll.stop': 'Stop scroll', 'scroll.page': 'Scroll page', 'key.text': 'Type text',
  'key.special': 'Press key', 'tab.next': 'Next tab', 'tab.prev': 'Previous tab', 'tab.activate': 'Switch tab', 'zoom.in': 'Zoom in', 'zoom.out': 'Zoom out',
  'zoom.reset': 'Reset zoom', 'zoom.set': 'Set zoom', 'nav.back': 'Back', 'nav.forward': 'Forward', 'nav.reload': 'Reload',
});

// Short human label for an action name; unknown names come back unchanged.
export function actionLabel(action) {
  return Object.hasOwn(LABELS, action) ? LABELS[action] : String(action);
}

const CMD_ERROR_TEXT = Object.freeze({
  restricted_page: 'this page does not allow it',
  needs_permission: 'it needs permission on this site',
  no_media: 'no video or audio found',
  no_focused_field: 'no text field is focused',
  autoplay_blocked: 'the browser blocked autoplay',
  unsupported: 'this page does not support it',
  main_unavailable: 'the page is not ready',
  rate_limited: 'too many commands, slow down',
  not_skippable_yet: 'the ad cannot be skipped yet',
  needs_trusted: 'the page needs a real tap on the laptop',
  unknown_action: 'reload the extension on the laptop',
});

// Error line for a voice result, or null when it succeeded. Total: any input gives a line.
export function resultError(res) {
  if (res?.error) return errorText(res.error);
  if (res?.ok === true) return null;
  const ran = Array.isArray(res?.ran) ? res.ran : [];
  const bad = ran.find((r) => r?.ok === false);
  if (bad) {
    if (bad.info === 'no_history') return `Nothing to go ${bad.action === 'nav.forward' ? 'forward' : 'back'} to.`;
    const why = Object.hasOwn(CMD_ERROR_TEXT, bad.error) ? CMD_ERROR_TEXT[bad.error] : 'it failed';
    return `${actionLabel(bad.action)}: ${why}.`;
  }
  return errorText();
}

// What to show after a voice result: {rows: [{label, ok}], error: string|null}.
export function resultModel(res) {
  const ran = Array.isArray(res?.ran) ? res.ran : [];
  return { rows: ran.map((r) => ({ label: actionLabel(r?.action), ok: r?.ok === true })), error: resultError(res) };
}

const BLOCKED = 'Microphone is blocked. Allow it in the browser settings, or type instead.';
const MIC_TEXT = Object.freeze({
  'not-allowed': BLOCKED,
  'service-not-allowed': 'Speech is off. Turn on Dictation (Settings → General → Keyboard) or type instead.',
  'no-speech': 'Heard nothing — try again.',
  'audio-capture': 'No microphone found.',
  network: 'Speech recognition needs a connection.',
  aborted: 'Listening stopped. Tap the mic again or type.',
  'language-not-supported': "Speech recognition isn't available for this language. Type instead.",
  start: 'The browser would not start listening. Type instead.',
});

// SpeechRecognition error code (or our own 'start') -> line to show. Total: unknown codes are shown, sanitized.
export function micErrorText(code) {
  if (typeof code === 'string' && Object.hasOwn(MIC_TEXT, code)) return MIC_TEXT[code];
  const safe = String(code ?? '').toLowerCase().replace(/[^a-z-]/g, '').slice(0, 40);
  return safe ? `Could not hear you (${safe}). Try again or type.` : 'Could not hear you. Try again or type.';
}

// Retry once with English when the phone's language is unsupported (never twice: lang is then en-US).
export function shouldRetryLang(code, lang) {
  return code === 'language-not-supported' && lang !== 'en-US';
}

// Transcript from SpeechRecognition result events. add(results, resultIndex) -> text to show while listening; text is
// the answer at the end. iOS (WebKit) may never mark a result final and may send an empty last interim, so the last
// non-empty interim is kept for when nothing was final. Bad input (no results, bad index, missing transcript) is skipped.
export function createTranscript() {
  let final = '';
  let interim = '';
  return {
    add(results, from) {
      const n = Number(results?.length) || 0;
      let now = '';
      for (let i = Number.isInteger(from) && from > 0 ? from : 0; i < n; i++) {
        const t = results[i]?.[0]?.transcript;
        if (typeof t !== 'string') continue;
        if (results[i].isFinal) final += t; else now += t;
      }
      if (now.trim()) interim = now;
      return final + now;
    },
    get text() { return (final || interim).trim(); },
  };
}

// One recognizer at a time. On iOS a recognizer started while the previous one is still shutting down can stay
// deaf (no result, no end; WebKit bug 317741, web-speech-api#96), so a new start waits until the previous one has
// fired its end event plus settleMs. If that end never comes, closeMs after the close began counts as ended.
// started() -> token; ended(token, now) from an older recognizer is ignored.
export const MIC_SETTLE_MS = 1000;
export const MIC_CLOSE_MS = 3000;
export function createMicGate({ settleMs = MIC_SETTLE_MS, closeMs = MIC_CLOSE_MS } = {}) {
  let phase = 'idle'; // idle | live | closing
  let at = -Infinity; // idle: when the last one ended; closing: when the close began
  let token = 0;
  return {
    get phase() { return phase; },
    canStart(now) {
      if (phase === 'live') return false;
      return now - at >= (phase === 'closing' ? closeMs : settleMs);
    },
    started() { phase = 'live'; return ++token; },
    closing(tok, now) { if (tok === token && phase === 'live') { phase = 'closing'; at = now; } },
    ended(tok, now) { if (tok === token && phase !== 'idle') { phase = 'idle'; at = now; } },
  };
}

// Diagnostic mic log (shown on the Voice tab so a failed tap can be screenshotted). Event names and timings only,
// never what was said. start(now, info) resets; add(name, now, detail) records at now - t0 ms; max entries, then one '…'.
export const MIC_LOG_VERSION = 'v7';
const clean = (v) => String(v).replace(/[^a-zA-Z0-9 _.=:-]/g, '').slice(0, 40);
export function createMicLog({ max = 24 } = {}) {
  let t0 = null;
  let info = '';
  let items = [];
  let cut = false;
  return {
    start(now, i = '') { t0 = now; info = clean(i); items = []; cut = false; },
    add(name, now, detail) {
      if (t0 === null) return;
      if (items.length >= max) { cut = true; return; }
      const ms = Number.isFinite(now) && Number.isFinite(t0) ? Math.round(now - t0) : '?';
      items.push(`${clean(name)}${detail === undefined ? '' : `:${clean(detail)}`} ${ms}`);
    },
    get text() {
      if (t0 === null) return '';
      return ['mic ' + MIC_LOG_VERSION, info, ...items, ...(cut ? ['…'] : [])].filter(Boolean).join(' · ');
    },
  };
}
