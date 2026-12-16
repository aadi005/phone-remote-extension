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
  'key.special': 'Press key', 'tab.next': 'Next tab', 'tab.prev': 'Previous tab', 'zoom.in': 'Zoom in', 'zoom.out': 'Zoom out',
  'zoom.reset': 'Reset zoom', 'zoom.set': 'Set zoom',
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
});

// Error line for a voice result, or null when it succeeded. Total: any input gives a line.
export function resultError(res) {
  if (res?.error) return errorText(res.error);
  if (res?.ok === true) return null;
  const ran = Array.isArray(res?.ran) ? res.ran : [];
  const bad = ran.find((r) => r?.ok === false);
  if (bad) {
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
