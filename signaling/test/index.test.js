import test from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest } from '../src/handler.js';
import { _resetMemoryLimiter } from '../src/ratelimit.js';

const ROOM = 'r'.repeat(22);
const TOKEN = 't'.repeat(43);
const PHONE = 'https://phone-remote.phone-remote-extension.workers.dev';
const EXT = 'chrome-extension://' + 'a'.repeat(32);

function makeEnv(over = {}) {
  const calls = [];
  return {
    calls,
    ALLOWED_ORIGINS: PHONE,
    ALLOWED_EXTENSION_IDS: 'a'.repeat(32),
    ROOMS: {
      idFromName: (n) => ({ name: n }),
      get: (id) => ({ fetch: async (req) => { calls.push({ id, url: req.url }); return new Response('do', { status: 200 }); } }),
    },
    ...over,
  };
}
const ws = (qs, headers = {}) =>
  new Request(`https://sig.test/ws?${qs}`, { headers: { Upgrade: 'websocket', Origin: PHONE, 'CF-Connecting-IP': '1.1.1.1', ...headers } });
const good = `room=${ROOM}&role=phone&token=${TOKEN}`;

test.beforeEach(() => _resetMemoryLimiter());

test('/health returns ok and echoes allowed origin only', async () => {
  const env = makeEnv();
  let r = await handleRequest(new Request('https://sig.test/health', { headers: { Origin: PHONE } }), env);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), PHONE);
  r = await handleRequest(new Request('https://sig.test/health', { headers: { Origin: 'https://evil.example' } }), env);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), null);
  r = await handleRequest(new Request('https://sig.test/health', { headers: { Origin: EXT } }), env);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), EXT);
});

test('unknown path and non-GET are 404', async () => {
  const env = makeEnv();
  assert.equal((await handleRequest(new Request('https://sig.test/nope'), env)).status, 404);
  assert.equal((await handleRequest(new Request(`https://sig.test/ws?${good}`, { method: 'POST' }), env)).status, 404);
});

test('/ws without Upgrade is 426', async () => {
  const r = await handleRequest(new Request(`https://sig.test/ws?${good}`, { headers: { Origin: PHONE } }), makeEnv());
  assert.equal(r.status, 426);
});

test('bad room / token / role are 400 and never reach the DO', async () => {
  const env = makeEnv();
  for (const qs of [
    `room=short&role=phone&token=${TOKEN}`,
    `room=${ROOM}&role=phone&token=short`,
    `room=${ROOM}&role=admin&token=${TOKEN}`,
    `role=phone&token=${TOKEN}`,
  ]) assert.equal((await handleRequest(ws(qs), env)).status, 400, qs);
  assert.equal(env.calls.length, 0);
});

test('bad or missing Origin is 403', async () => {
  const env = makeEnv();
  assert.equal((await handleRequest(ws(good, { Origin: 'https://evil.example' }), env)).status, 403);
  assert.equal((await handleRequest(ws(good, { Origin: 'chrome-extension://' + 'b'.repeat(32) }), env)).status, 403);
  const noOrigin = new Request(`https://sig.test/ws?${good}`, { headers: { Upgrade: 'websocket' } });
  assert.equal((await handleRequest(noOrigin, env)).status, 403);
  assert.equal(env.calls.length, 0);
});

test('valid phone and extension requests are forwarded to the DO named by room', async () => {
  const env = makeEnv();
  assert.equal((await handleRequest(ws(good), env)).status, 200);
  assert.equal((await handleRequest(ws(`room=${ROOM}&role=host&token=${TOKEN}`, { Origin: EXT }), env)).status, 200);
  assert.equal(env.calls.length, 2);
  assert.equal(env.calls[0].id.name, ROOM);
});

test('rate limit binding denial gives 429 before the DO', async () => {
  const env = makeEnv({ IP_LIMITER: { limit: async ({ key }) => ({ success: key !== '9.9.9.9' }) } });
  assert.equal((await handleRequest(ws(good, { 'CF-Connecting-IP': '9.9.9.9' }), env)).status, 429);
  assert.equal(env.calls.length, 0);
  assert.equal((await handleRequest(ws(good), env)).status, 200);
});

test('in-memory fallback limits to 20 per minute per IP', async () => {
  const env = makeEnv();
  const codes = [];
  for (let i = 0; i < 22; i++) codes.push((await handleRequest(ws(good), env)).status);
  assert.equal(codes.filter((c) => c === 200).length, 20);
  assert.deepEqual(codes.slice(20), [429, 429]);
  assert.equal((await handleRequest(ws(good, { 'CF-Connecting-IP': '2.2.2.2' }), env)).status, 200);
});
