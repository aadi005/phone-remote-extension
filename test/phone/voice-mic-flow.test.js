// Phone Voice tab mic orchestration (phone/voice.js + phone/mic.js) over a fake DOM, a fake recognizer and manual timers.
// voice.js imports ./app.js (which boots the page), so that import is swapped for a stub.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { MIC_SETTLE_MS, MIC_CLOSE_MS } from '../../phone/voice-logic.js';

const STUB = `data:text/javascript,${encodeURIComponent(`
export const registerTab = (t) => { globalThis.__voice.tab = t; };
export const sendVoice = async (text) => { globalThis.__voice.sent.push(text); return { ok: true, reply: 'ok', ran: [] }; };
export const haptic = () => {};
export const onConnection = (fn) => { globalThis.__voice.conn = fn; };`)}`;
registerHooks({
  resolve(spec, ctx, next) {
    if (spec === './app.js' && ctx.parentURL?.endsWith('/phone/voice.js')) return { url: STUB, shortCircuit: true };
    return next(spec, ctx);
  },
});

const env = globalThis.__voice = { sent: [], recs: [], now: 0, timers: [], docL: {}, throwStart: false };
class Rec {
  constructor() { this.calls = []; env.recs.push(this); }
  start() { if (env.throwStart) throw new Error('InvalidStateError'); this.calls.push('start'); }
  stop() { this.calls.push('stop'); }
  abort() { this.calls.push('abort'); }
  addEventListener(t, f) { (this.ls ||= {})[t] = f; }
}
const node = () => { const l = {}; return { l, textContent: '', value: '', setAttribute() {}, replaceChildren() {}, addEventListener: (t, f) => { l[t] = f; } }; };
globalThis.document = { hidden: false, createElement: node, addEventListener: (t, f) => { env.docL[t] = f; } };
globalThis.window = { webkitSpeechRecognition: Rec };
Object.defineProperty(globalThis, 'navigator', { value: { language: 'xx-YY' }, configurable: true });
Date.now = () => env.now;
globalThis.setTimeout = (f, ms) => { env.timers.push({ f, at: env.now + ms }); return env.timers.length; };
globalThis.clearTimeout = (id) => { if (id) env.timers[id - 1] = null; };
const advance = (ms) => {
  env.now += ms;
  env.timers.forEach((t, i) => { if (t && t.at <= env.now) { env.timers[i] = null; t.f(); } });
};
const STOP_WAIT_MS = 2500; // phone/mic.js
const flush = () => new Promise((r) => setImmediate(r));

await import('../../phone/voice.js');
const root = { append(...k) { this.kids = k; } };
env.tab.mount(root);
const [mic, input, , status, , , err, vlog] = root.kids;
const tap = () => mic.l.click();
const last = () => env.recs.at(-1);
const said = (r, transcript, isFinal = false) => r.onresult({ resultIndex: 0, results: [Object.assign([{ transcript }], { isFinal })] });
const live = () => env.recs.filter((r) => r.calls.includes('start') && !r.ended && !r.calls.includes('abort'));
const hide = () => { document.hidden = true; env.docL.visibilitychange(); document.hidden = false; };
const end = (r) => { r.ended = true; r.onend?.(); };

test('language retry waits for the old end: no overlap, no abort, then en-US; one send', async () => {
  tap();
  const old = last();
  old.onerror({ error: 'language-not-supported' });
  assert.equal(env.recs.length, 1, 'no new recognizer before the old one ended');
  assert.ok(!old.calls.includes('abort'));
  end(old);
  const en = last();
  assert.equal(en.lang, 'en-US');
  assert.equal(live().length, 1);
  said(en, 'pause'); said(en, ''); end(en); await flush();
  assert.deepEqual(env.sent, ['pause']);
  assert.ok(!en.calls.includes('abort'), 'no abort on an ended recognizer');
});

test('language retry falls back to MIC_CLOSE_MS when the old end never comes', () => {
  env.sent.length = 0; advance(MIC_SETTLE_MS);
  tap();
  const old = last();
  old.onerror({ error: 'language-not-supported' });
  advance(MIC_CLOSE_MS - 1);
  assert.equal(last(), old);
  advance(1);
  assert.equal(last().lang, 'en-US');
  end(old); // late end of the old one changes nothing
  assert.equal(env.recs.filter((r) => r.lang === 'en-US').length, 2);
  hide();
});

test('Stop with no end event finishes once, even with extra taps while finishing', async () => {
  env.sent.length = 0; advance(MIC_CLOSE_MS);
  tap();
  const r = last();
  said(r, 'skip ad');
  tap(); assert.equal(status.textContent, 'Finishing…');
  advance(STOP_WAIT_MS - 100);
  tap(); tap(); // must not restart the timer
  advance(100); await flush();
  assert.deepEqual(env.sent, ['skip ad']);
  assert.ok(r.calls.includes('abort'));
  advance(10_000); end(r); await flush();
  assert.deepEqual(env.sent, ['skip ad'], 'single send');
});

test('cancel, then a tap is refused until the cancelled one ends, then starts', async () => {
  await flush(); advance(MIC_SETTLE_MS);
  tap();
  const r = last();
  hide();
  assert.ok(r.calls.includes('abort'));
  tap();
  assert.equal(last(), r, 'refused while closing');
  assert.match(status.textContent, /still closing/);
  end(r);
  advance(MIC_SETTLE_MS);
  assert.equal(status.textContent, '', 'closing note cleared');
  tap();
  assert.notEqual(last(), r);
  assert.equal(status.textContent, 'Listening…');
  env.conn(false);
  assert.ok(last().calls.includes('abort'));
});

test('start() throwing shows the error and does not block the next tap for MIC_CLOSE_MS', () => {
  const before = env.recs.length;
  end(last()); advance(MIC_SETTLE_MS);
  env.throwStart = true;
  tap();
  env.throwStart = false;
  assert.equal(env.recs.length, before + 1);
  assert.match(err.textContent, /would not start/);
  advance(MIC_SETTLE_MS);
  tap();
  assert.equal(env.recs.length, before + 2);
  assert.ok(last().calls.includes('start'));
});

test('mic log shows start and end, and marks a stale recognizer as old-', () => {
  end(last()); advance(MIC_CLOSE_MS);
  tap();
  const a = last();
  a.ls.start();
  assert.match(vlog.textContent, /^mic v7 · n=\d+ lang=xx-YY standalone=no · tap 0 · new:xx-YY \d+ · start \d+$/);
  hide(); // cancel: a is now stale
  a.ls.audiostart();
  assert.match(vlog.textContent, /cancel \d+ · old-audiostart \d+$/);
  end(a); advance(MIC_SETTLE_MS);
  tap();
  const b = last();
  said(b, 'secret words'); end(b);
  assert.match(vlog.textContent, /result:1 \d+ · end \d+ · heard:12 \d+$/);
  assert.ok(!vlog.textContent.includes('secret'));
  assert.match(vlog.textContent, /n=\d+ lang/);
});

test('mic log tells error:no-speech apart from heard:0, and the listen counter grows', () => {
  advance(MIC_CLOSE_MS);
  tap();
  const n1 = Number(vlog.textContent.match(/n=(\d+)/)[1]);
  last().onerror({ error: 'no-speech' });
  assert.match(vlog.textContent, /error:no-speech \d+$/);
  assert.ok(!/heard/.test(vlog.textContent));
  advance(MIC_CLOSE_MS);
  tap();
  assert.equal(Number(vlog.textContent.match(/n=(\d+)/)[1]), n1 + 1);
  end(last()); // empty end -> "heard nothing" path
  assert.match(vlog.textContent, /end \d+ · heard:0 \d+$/);
});
