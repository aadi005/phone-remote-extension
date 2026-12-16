// Voice tab logic (docs/VOICE.md). Pure: no DOM, no globals. The UI (V4b) drives these.
import { VOICE_ERRORS } from './shared/protocol.js';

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
export const ERROR_CODES = Object.freeze([...VOICE_ERRORS, 'disconnected']);
