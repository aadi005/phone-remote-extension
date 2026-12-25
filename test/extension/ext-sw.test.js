// Service-worker side with a fake chrome.*: offscreen lifecycle, session API, port protocol, SW-restart recovery.
import test from 'node:test';
import assert from 'node:assert/strict';

function fakeChrome() {
  const sess = {}; const local = {};
  const c = {
    docs: 0, created: 0, closed: 0,
    storage: {
      session: { get: async (k) => ({ [k]: sess[k] }), set: async (o) => Object.assign(sess, o), remove: async (k) => { delete sess[k]; } },
      local: { get: async (k) => ({ [k]: local[k] }), set: async (o) => Object.assign(local, o) },
    },
    runtime: {
      id: 'abc', getManifest: () => ({ name: 'x' }), getURL: (p) => `chrome-extension://abc/${p}`,
      getContexts: async () => (c.docs ? [{}] : []),
    },
    offscreen: {
      createDocument: async (o) => { await new Promise((r) => setImmediate(r)); if (c.docs) throw new Error('Only a single offscreen document may be created.'); c.docs = 1; c.created++; c.lastCreate = o; },
      closeDocument: async () => { c.docs = 0; c.closed++; },
    },
    tabs: { query: async () => [{ id: 1, url: 'https://example.com/' }], sendMessage: async () => ({ ok: true, info: 'hi' }) },
    _sess: sess,
  };
  return c;
}
const fakePort = (name) => {
  const PAGE = { popup: 'popup/popup.html', offscreen: 'offscreen/offscreen.html' };
  const p = { name, sender: { id: 'abc', url: `chrome-extension://abc/${PAGE[name]}` }, sent: [], msgL: [], discL: [], onMessage: { addListener: (f) => p.msgL.push(f) }, onDisconnect: { addListener: (f) => p.discL.push(f) }, postMessage: (m) => p.sent.push(m) };
  p.emit = async (m) => { p.msgL.forEach((f) => f(m)); for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
  return p;
};
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

globalThis.chrome = fakeChrome();
const session = await import('../../extension/background/session.js');
const host = await import('../../extension/background/offscreen-host.js');

test('concurrent ensure() creates exactly one WEB_RTC document', async () => {
  await Promise.all([host.ensure(), host.ensure(), host.ensure()]);
  assert.equal(chrome.created, 1);
  assert.deepEqual(chrome.lastCreate.reasons, ['WEB_RTC']);
  assert.equal(chrome.lastCreate.url, 'offscreen/offscreen.html');
  await host.ensure();
  assert.equal(chrome.created, 1);
  await host.close();
  assert.equal(chrome.docs, 0);
});

test('start -> hello gets init; phase reports mirror to storage; popup port gets status', async () => {
  const r = await session.start();
  assert.equal(r.ok, true);
  assert.equal(r.status.phase, 'waiting');
  assert.equal(chrome.docs, 1);
  assert.match(r.status.url, /^https:\/\/phone-remote\.phone-remote-extension\.workers\.dev\/#r=[\w-]{22}&k=[\w-]{43}$/);
  const popup = fakePort('popup'); session.onPort(popup); await settle();
  assert.equal(popup.sent[0].status.phase, 'waiting');
  const off = fakePort('offscreen'); session.onPort(off);
  await off.emit({ kind: 'hello' });
  const init = off.sent.find((m) => m.kind === 'init');
  assert.equal(init.room, chrome._sess.session.room);
  assert.equal(init.config.signalUrl, 'wss://phone-remote-signal.phone-remote-extension.workers.dev');
  await off.emit({ kind: 'phase', phase: 'dormant', room: 'someOtherRoom0000000000' }); // another session's report
  assert.equal(chrome._sess.session.phase, 'waiting');
  await off.emit({ kind: 'phase', phase: 'connected' }); // no room at all: ignored too
  assert.equal(chrome._sess.session.phase, 'waiting');
  await off.emit({ kind: 'diag', local: { host: 9 }, selected: null, room: 'someOtherRoom0000000000' });
  assert.equal(chrome._sess.session.diag, null);
  await off.emit({ kind: 'phase', phase: 'connected', room: init.room });
  assert.equal(chrome._sess.session.phase, 'connected');
  assert.equal(popup.sent.at(-1).status.phase, 'connected');
  await off.emit({ kind: 'diag', local: { host: 1 }, selected: { local: 'host', remote: 'host', rttMs: 3 }, room: init.room });
  assert.equal(chrome._sess.session.diag.selected.rttMs, 3);
});

test('SW restart: recover() re-creates a missing offscreen doc; hello re-sends init for the same session', async () => {
  const before = chrome._sess.session.room;
  chrome.docs = 0; // offscreen vanished
  await session.recover();
  assert.equal(chrome.docs, 1);
  const off2 = fakePort('offscreen'); session.onPort(off2);
  await off2.emit({ kind: 'hello' });
  assert.equal(off2.sent.find((m) => m.kind === 'init').room, before);
});

test('cmd from offscreen is routed and acked back on the same port', async () => {
  const off = fakePort('offscreen'); session.onPort(off);
  await off.emit({ kind: 'cmd', id: 'c1', action: 'media.toggle', args: {} });
  assert.deepEqual(off.sent.at(-1), { kind: 'ack', id: 'c1', ok: true, error: undefined, info: 'hi' });
  chrome.tabs.query = async () => [{ id: 1, url: 'chrome://extensions' }];
  await off.emit({ kind: 'cmd', id: 'c2', action: 'media.toggle', args: {} });
  assert.equal(off.sent.at(-1).error, 'restricted_page');
});

test('dormant: offscreen closed, record kept, resume brings it back with the same room', async () => {
  const off = fakePort('offscreen'); session.onPort(off);
  const room = chrome._sess.session.room;
  await off.emit({ kind: 'phase', phase: 'dormant', room });
  assert.equal(chrome.docs, 0);
  assert.equal(chrome._sess.session.phase, 'dormant');
  await off.emit({ kind: 'phase', phase: 'connected', room }); // stale report ignored
  assert.equal(chrome._sess.session.phase, 'dormant');
  const r = await session.resume();
  assert.equal(r.status.phase, 'waiting');
  assert.equal(r.status.room, room);
  assert.equal(chrome.docs, 1);
});

test('newQr rotates room and k and re-inits the offscreen doc; end wipes everything', async () => {
  const off = fakePort('offscreen'); session.onPort(off);
  const old = { ...chrome._sess.session };
  const r = await session.newQr();
  assert.notEqual(r.status.room, old.room);
  assert.notEqual(chrome._sess.session.k, old.k);
  assert.equal(off.sent.at(-1).kind, 'init');
  assert.equal(off.sent.at(-1).room, r.status.room);
  const e = await session.end();
  assert.equal(e.status.phase, 'idle');
  assert.equal(chrome._sess.session, undefined);
  assert.equal(chrome.docs, 0);
  assert.equal(off.sent.at(-1).kind, 'end');
  assert.equal((await session.newQr()).ok, false);
  assert.equal((await session.resume()).ok, false);
});

test('orphaned offscreen doc (no session) is told to end and closed', async () => {
  await host.ensure();
  const off = fakePort('offscreen'); session.onPort(off);
  await off.emit({ kind: 'hello' });
  assert.equal(off.sent.at(-1).kind, 'end');
  assert.equal(chrome.docs, 0);
});

test('dev overrides apply to unpacked builds only', async () => {
  await session.setDevOverrides({ env: 'dev' });
  assert.equal((await session.status()).signalUrl, 'ws://localhost:8787');
  chrome.runtime.getManifest = () => ({ update_url: 'x' });
  assert.equal((await session.setDevOverrides({ env: 'prod' })).ok, false);
  assert.equal((await session.status()).signalUrl, 'wss://phone-remote-signal.phone-remote-extension.workers.dev');
});

test('voice port message reaches handleVoice: no saved key -> no_key result with the same id', async () => {
  const off = fakePort('offscreen'); session.onPort(off);
  await off.emit({ kind: 'voice', id: 'v9', text: 'pause' });
  assert.deepEqual(off.sent.find((m) => m.kind === 'voice-result'), { kind: 'voice-result', ok: false, reply: '', ran: [], error: 'no_key', id: 'v9' });
});

// Real agent.js, tools, router and Gemini client behind session.js: only chrome and fetch are fake.
test('agent port messages: confirm round trip, stop, agentLastError redacted, kept off the port and cleared', async () => {
  const KEY = 'zzplantedvaluezz1';
  await chrome.storage.local.set({ voice: { provider: 'gemini', geminiKey: KEY } });
  const tab = { id: 1, url: 'https://example.com/', title: 'Shop', active: true, status: 'complete' };
  const actions = [];
  chrome.tabs = {
    query: async () => [tab], get: async () => tab,
    sendMessage: async (_id, m) => { actions.push(m.action); return { ok: true, info: { selected: { id: 'c1', role: 'button', label: 'Buy now' }, items: [] } }; },
  };
  chrome.permissions = { contains: async () => true };
  const replies = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    const r = replies.shift();
    if (typeof r === 'string') throw new Error(r);
    return { ok: true, status: 200, text: async () => JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [r] } }] }), json: async () => ({ candidates: [{ finishReason: 'STOP', content: { parts: [r] } }] }) };
  };
  try {
    const off = fakePort('offscreen'); session.onPort(off);
    const click = { functionCall: { name: 'click_selected', args: {} } };
    const results = () => off.sent.filter((m) => m.kind === 'agent-result');
    const confirms = () => off.sent.filter((m) => m.step?.kind === 'confirm');
    const until = async (fn) => { for (let i = 0; i < 300 && !fn(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(fn()); };

    replies.push(`bad ${KEY} https://api.test/x?q=hidden`);
    await off.emit({ kind: 'agent', id: 'a1', text: 'buy it' });
    await until(() => results().length === 1);
    assert.equal(results()[0].error, 'provider_error');
    const { at, error, message } = chrome._sess.agentLastError;
    assert.ok(at > 0);
    assert.equal(error, 'provider_error');
    assert.match(message, /bad \[redacted\] https:\/\/api\.test\/x$/);
    assert.doesNotMatch(JSON.stringify(off.sent), /zzplanted|api\.test/);

    replies.push(click, { text: 'Clicked.' });
    await off.emit({ kind: 'agent', id: 'a2', text: 'click it' });
    await until(() => confirms().length === 1);
    const { n } = confirms()[0].step;
    await off.emit({ kind: 'agent-confirm', id: 'other', n, ok: true });
    assert.ok(!actions.includes('point.click'));
    await off.emit({ kind: 'agent-confirm', id: 'a2', n, ok: true });
    await until(() => results().length === 2);
    assert.ok(actions.includes('point.click'));
    assert.equal(results()[1].ok, true);
    assert.equal(chrome._sess.agentLastError, undefined);

    actions.length = 0;
    replies.push(click, { text: 'Not clicked.' });
    await off.emit({ kind: 'agent', id: 'a3', text: 'click it' });
    await until(() => confirms().length === 2);
    await off.emit({ kind: 'agent-confirm', id: 'a3', n: confirms()[1].step.n, ok: false });
    await until(() => results().length === 3);
    assert.ok(!actions.includes('point.click'));

    for (const [id, stop] of [['a4', () => off.emit({ kind: 'agent-stop', id: 'a4' })],
      ['a5', () => off.emit({ kind: 'phase', phase: 'waiting' })], ['a6', () => session.end()]]) {
      const n = confirms().length, done = results().length;
      replies.push(click);
      await off.emit({ kind: 'agent', id, text: 'click it' });
      await until(() => confirms().length === n + 1);
      await stop();
      await until(() => results().length === done + 1);
      assert.equal(results().at(-1).error, 'stopped');
    }
    assert.ok(!actions.includes('point.click'));

    // A yes counts only for the confirm step it names. Run b1's first confirm times out (shortened), b2's is accepted.
    const clicks = () => actions.filter((a) => a === 'point.click').length;
    const realTimeout = globalThis.setTimeout;
    for (const [id, accepted] of [['b1', 0], ['b2', 1]]) {
      const seen = confirms().length, done = results().length;
      actions.length = 0;
      replies.push(click, click, { text: 'Done.' });
      // only b1's first confirm timer is shortened; the second one keeps the real 30 s
      if (!accepted) globalThis.setTimeout = (fn, ms) => { if (ms !== 30_000) return realTimeout(fn, ms); globalThis.setTimeout = realTimeout; return realTimeout(fn, 20); };
      try {
        await off.emit({ kind: 'agent', id, text: 'click it' });
        await until(() => confirms().length === seen + 1);
        const first = confirms()[seen].step.n;
        if (accepted) await off.emit({ kind: 'agent-confirm', id, n: first, ok: true });
        await until(() => confirms().length === seen + 2);
        const second = confirms()[seen + 1].step.n;
        for (const n of [first, second + 1, undefined]) await off.emit({ kind: 'agent-confirm', id, n, ok: true });
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(clicks(), accepted);
        assert.equal(results().length, done);
        await off.emit({ kind: 'agent-confirm', id, n: second, ok: false });
        await until(() => results().length === done + 1);
        assert.equal(clicks(), accepted);
      } finally { globalThis.setTimeout = realTimeout; }
    }
  } finally { globalThis.fetch = realFetch; }
});
