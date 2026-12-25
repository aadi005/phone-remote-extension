// Side panel: port sender checks, confirm from the panel through the real SW wiring, Markdown log, manifest.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { onPort } from '../../extension/background/session.js';
import { toMarkdown, pendingConfirm, confirmMessage } from '../../extension/sidepanel/format.js';

const KEY = 'zzplantedvaluezz1';
const URL_OK = 'chrome-extension://me/sidepanel/sidepanel.html';
const mkPort = (name, sender) => {
  const msgs = [], on = [], off = [];
  return { name, sender, msgs, postMessage: (m) => msgs.push(structuredClone(m)),
    onMessage: { addListener: (f) => on.push(f) }, onDisconnect: { addListener: (f) => off.push(f) },
    say: (m) => on.forEach((f) => f(m)), drop: () => off.forEach((f) => f()), listeners: () => on.length };
};
const until = async (cond) => { for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(cond()); };

const clicks = [];
globalThis.chrome = {
  runtime: { id: 'me', getURL: (p) => `chrome-extension://me/${p}` },
  storage: { local: { get: async () => ({ voice: { provider: 'gemini', geminiKey: KEY } }) }, session: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
  tabs: {
    query: async () => [{ id: 1, title: 'Shop', url: 'https://shop.test/p', active: true, status: 'complete' }],
    get: async () => ({ id: 1, title: 'Shop', url: 'https://shop.test/p', active: true, status: 'complete' }),
    sendMessage: async (id, m) => {
      clicks.push(JSON.stringify(m));
      return { ok: true, info: { selected: { id: 'c1', role: 'button', label: 'Buy now', href: '' }, id: 'c1', role: 'button', label: 'Buy now', href: '' } };
    },
  },
  permissions: { contains: async () => true },
};

test('the panel port is accepted only from our own side panel page', () => {
  for (const sender of [{ id: 'other', url: URL_OK }, { id: 'me', url: 'https://evil.test/sidepanel/sidepanel.html' },
    { id: 'me', url: 'chrome-extension://me/popup/popup.html' }, { id: 'me' }, undefined]) {
    const port = mkPort('agent-panel', sender);
    onPort(port);
    assert.deepEqual([port.msgs.length, port.listeners()], [0, 0], JSON.stringify(sender));
  }
  const ok = mkPort('agent-panel', { id: 'me', url: URL_OK });
  onPort(ok);
  assert.deepEqual(ok.msgs, [{ kind: 'runs', runs: [] }]);
});

test('a run reaches the panel with full JSON, and the panel answers the confirm with its n', async () => {
  let turn = 0;
  const reply = (part) => new Response(JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [part] } }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2 } }));
  globalThis.fetch = async () => reply(turn++ ? { text: `done ${KEY}` } : { functionCall: { name: 'click_selected', args: {} } });
  const panel = mkPort('agent-panel', { id: 'me', url: URL_OK });
  const gone = mkPort('agent-panel', { id: 'me', url: URL_OK });
  const offscreen = mkPort('offscreen', { id: 'me' });
  onPort(panel); onPort(gone); onPort(offscreen);
  gone.drop();
  offscreen.say({ kind: 'agent', id: 'a1', text: 'buy it' });

  const steps = () => panel.msgs.filter((m) => m.kind === 'step').map((m) => m.step);
  await until(() => steps().some((s) => s.kind === 'confirm'));
  const run = { ...panel.msgs.find((m) => m.kind === 'run').run, steps: steps() };
  const step = pendingConfirm(run);
  const answer = confirmMessage(run, step, true);
  assert.deepEqual(answer, { kind: 'agent-confirm', id: 'a1', n: step.n, ok: true });
  panel.say({ ...answer, n: step.n + 1 });
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(!steps().some((s) => s.kind === 'result'), 'an answer for another step is ignored');
  panel.say(answer);
  panel.say({ ...answer, ok: false }); // the first answer wins

  await until(() => panel.msgs.some((m) => m.kind === 'run' && m.run.done));
  const end = panel.msgs.findLast((m) => m.kind === 'run').run;
  assert.deepEqual([end.ok, end.reply, end.provider, end.tokens], [true, 'done [redacted]', 'Gemini', { input: 14, output: 4 }]);
  assert.deepEqual(end.steps.map((s) => s.kind), ['model', 'call', 'confirm', 'result', 'final']);
  assert.equal(end.steps[3].result.clicked.label, 'Buy now');
  assert.ok(clicks.some((m) => m.includes('point.click')));
  assert.equal(gone.msgs.length, 1);
  assert.ok(!JSON.stringify(panel.msgs).includes(KEY));
  assert.equal(pendingConfirm(end), null);
});

test('Markdown: every step in order, keys removed, URL queries and hashes dropped, fences hold', () => {
  const run = {
    goal: `open https://x.test/a?q=secretq ${KEY}`, provider: 'Gemini', model: 'm1', startedAt: 0, ms: 1500, done: true, ok: true, tokens: { input: 3, output: 4 },
    steps: [
      { n: 1, kind: 'model', text: 'see ```\n# not a heading' },
      { n: 2, kind: 'call', tool: 'type_text', args: { text: `${KEY}`, url: 'https://x.test/b#frag9' } },
      { n: 3, kind: 'result', tool: 'type_text', result: { ok: true, page: { path: '/c?sid=abc9' } } },
      { n: 4, kind: 'final', text: 'all done' },
    ],
  };
  const md = toMarkdown(run, [KEY, undefined]);
  for (const bad of [KEY, 'secretq', 'frag9', 'abc9']) assert.ok(!md.includes(bad), bad);
  const order = ['open https://x.test/a', '- Provider: Gemini', '- Model: m1', 'Total time: 1.5 s', '3 in, 4 out',
    '## 1. Model', '````text', '## 2. Tool call: type_text', 'https://x.test/b', '## 3. Result: type_text', '"/c"', '## 4. Final reply', 'all done'];
  const at = order.map((s) => md.indexOf(s));
  assert.ok(at.every((i, k) => i > (at[k - 1] ?? -1)), JSON.stringify(at));
});

test('manifest declares the side panel', () => {
  const m = JSON.parse(readFileSync(new URL('../../extension/manifest.json', import.meta.url), 'utf8'));
  assert.ok(m.permissions.includes('sidePanel'));
  assert.equal(m.side_panel.default_path, 'sidepanel/sidepanel.html');
});
