// End-to-end against a local `wrangler dev` (no Cloudflare account needed). Skips if it cannot start.
import test, { before, after } from 'node:test';
import http from 'node:http';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clientMsg, MAX_MSGS_PER_SOCKET } from '../../shared/signal.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PHONE_ORIGIN = 'http://localhost:8787';
const EXT_ORIGIN = 'chrome-extension://' + 'a'.repeat(32);
const MAC = 'm'.repeat(43);
const tok = (c) => c.repeat(43);
let n = 0;
const newRoom = () => (`room${Date.now()}${n++}`.replace(/[^A-Za-z0-9]/g, '') + 'x'.repeat(22)).slice(0, 22);

let proc; let base; let tmp; let skipReason = '';
const logs = [];

const freePort = () => new Promise((res, rej) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); });
  s.on('error', rej);
});

before(async () => {
  try {
    const port = await freePort();
    tmp = mkdtempSync(join(tmpdir(), 'pr-sig-'));
    proc = spawn('npx', ['wrangler', 'dev', '--config', 'signaling/wrangler.toml', '--env', 'dev',
      '--port', String(port), '--ip', '127.0.0.1', '--persist-to', tmp, '--show-interactive-dev-session=false'], {
      cwd: ROOT, env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1', NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout.on('data', (d) => logs.push(String(d)));
    proc.stderr.on('data', (d) => logs.push(String(d)));
    let exited = false;
    proc.on('exit', () => { exited = true; });
    base = `127.0.0.1:${port}`;
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline && !exited) {
      try {
        const r = await fetch(`http://${base}/health`);
        if (r.ok) return;
      } catch { /* not up yet */ }
      await new Promise((r) => setTimeout(r, 500));
    }
    skipReason = 'wrangler dev did not start: ' + logs.join('').slice(-400);
  } catch (e) {
    skipReason = 'wrangler dev could not be spawned: ' + e.message;
  }
});

after(() => {
  if (proc && !proc.killed) proc.kill('SIGTERM');
  setTimeout(() => proc && proc.kill('SIGKILL'), 3000).unref();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

// Minimal client: collects messages and the close event.
function connect(room, role, token, origin = role === 'host' ? EXT_ORIGIN : PHONE_ORIGIN) {
  const ws = new WebSocket(`ws://${base}/ws?room=${room}&role=${role}&token=${token}`, { headers: { Origin: origin } });
  const msgs = []; const waiters = [];
  let closed = null; let closeWaiter;
  // Local workerd only flushes a server-initiated close once the client has sent something; a keepalive ping
  // (answered by the DO's auto-response, never reaching the handler) is exactly what the real host sends.
  ws.addEventListener('open', () => ws.send('ping'));
  ws.addEventListener('message', (e) => {
    if (e.data === 'pong') return;
    const m = JSON.parse(e.data);
    const w = waiters.shift();
    if (w) w(m); else msgs.push(m);
  });
  ws.addEventListener('close', (e) => { closed = { code: e.code }; closeWaiter?.(closed); });
  const timeout = (ms, what) => new Promise((_, rej) => setTimeout(() => rej(new Error('timeout: ' + what)), ms));
  return {
    ws,
    open: () => new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', () => rej(new Error('ws error'))); }),
    next: () => (msgs.length ? Promise.resolve(msgs.shift()) : Promise.race([new Promise((r) => waiters.push(r)), timeout(5000, 'message')])),
    closed: () => (closed ? Promise.resolve(closed) : Promise.race([new Promise((r) => { closeWaiter = r; }), timeout(5000, 'close')])),
    send: (s) => ws.send(s),
  };
}

const e2e = (name, fn) => test(name, async (t) => {
  if (skipReason) return t.skip(skipReason);
  await fn();
});

e2e('health endpoint', async () => {
  const r = await fetch(`http://${base}/health`, { headers: { Origin: PHONE_ORIGIN } });
  assert.deepEqual(await r.json(), { ok: true });
  assert.equal(r.headers.get('access-control-allow-origin'), PHONE_ORIGIN);
});

const upgradeStatus = (qs, origin) => new Promise((resolve, reject) => {
  const [host, port] = base.split(':');
  const req = http.request({
    host, port, path: `/ws?${qs}`,
    headers: { Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', Origin: origin },
  }, (res) => { res.resume(); resolve(res.statusCode); });
  req.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
  req.on('error', reject);
  req.end();
});

e2e('http-level rejections: bad origin 403, bad room 400', async () => {
  assert.equal(await upgradeStatus(`room=${newRoom()}&role=host&token=${tok('a')}`, 'https://evil.example'), 403);
  assert.equal(await upgradeStatus(`room=x&role=host&token=${tok('a')}`, PHONE_ORIGIN), 400);
});

e2e('join -> offer -> answer -> close', async () => {
  const room = newRoom();
  const host = connect(room, 'host', tok('a')); await host.open();
  const phone = connect(room, 'phone', tok('a')); await phone.open();
  assert.deepEqual(await phone.next(), { t: 'joined' });
  assert.deepEqual(await host.next(), { t: 'peer-joined' });

  const offer = clientMsg.offer('v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\n', MAC);
  host.send(offer);
  const got = await phone.next();
  assert.equal(JSON.stringify(got), offer, 'offer relayed unchanged');
  const answer = clientMsg.answer('v=0\r\nanswer\r\n', MAC);
  phone.send(answer);
  assert.equal(JSON.stringify(await host.next()), answer);

  phone.send(clientMsg.bye());
  assert.deepEqual(await host.next(), { t: 'bye' });
  phone.ws.close(1000);
  assert.deepEqual(await host.next(), { t: 'peer-left' });
  host.ws.close(1000);
});

e2e('bad token: phone closed 4001; second host with other token closed 4001', async () => {
  const room = newRoom();
  const host = connect(room, 'host', tok('a')); await host.open();
  const phone = connect(room, 'phone', tok('b')); await phone.open();
  assert.deepEqual(await phone.next(), { t: 'error', code: 'bad_token' });
  assert.equal((await phone.closed()).code, 4001);
  const host2 = connect(room, 'host', tok('c')); await host2.open();
  assert.equal((await host2.closed()).code, 4001);
  host.ws.close(1000);
});

e2e('host absent: phone closed 4004', async () => {
  const phone = connect(newRoom(), 'phone', tok('a')); await phone.open();
  assert.deepEqual(await phone.next(), { t: 'error', code: 'host_absent' });
  assert.equal((await phone.closed()).code, 4004);
});

e2e('replaced: new host closes old (4009); new phone closes old phone (4009)', async () => {
  const room = newRoom();
  const host1 = connect(room, 'host', tok('a')); await host1.open();
  const host2 = connect(room, 'host', tok('a')); await host2.open();
  assert.equal((await host1.closed()).code, 4009);

  const p1 = connect(room, 'phone', tok('a')); await p1.open();
  assert.deepEqual(await p1.next(), { t: 'joined' });
  assert.deepEqual(await host2.next(), { t: 'peer-joined' });
  const p2 = connect(room, 'phone', tok('a')); await p2.open();
  assert.equal((await p1.closed()).code, 4009);
  assert.deepEqual(await p2.next(), { t: 'joined' });
  assert.deepEqual(await host2.next(), { t: 'peer-joined' });
  // replacing the old phone must not tell the host the peer left
  host2.send(clientMsg.bye());
  assert.deepEqual(await p2.next(), { t: 'bye' });
  host2.ws.close(1000); p2.ws.close(1000);
});

e2e('invalid and oversized frames get errors, 41st message closes 4029', async () => {
  const room = newRoom();
  const host = connect(room, 'host', tok('a')); await host.open();
  const phone = connect(room, 'phone', tok('a')); await phone.open();
  await phone.next(); await host.next();
  host.send('not json');
  assert.deepEqual(await host.next(), { t: 'error', code: 'bad_message' });
  host.send(clientMsg.offer('x'.repeat(13000), MAC));
  assert.deepEqual(await host.next(), { t: 'error', code: 'too_large' });
  // 2 used; send 38 more valid ones (40 total), then the 41st
  for (let i = 0; i < MAX_MSGS_PER_SOCKET - 2; i++) host.send(clientMsg.bye());
  for (let i = 0; i < MAX_MSGS_PER_SOCKET - 2; i++) assert.deepEqual(await phone.next(), { t: 'bye' });
  host.send(clientMsg.bye());
  assert.deepEqual(await host.next(), { t: 'error', code: 'rate_limited' });
  assert.equal((await host.closed()).code, 4029);
  assert.deepEqual(await phone.next(), { t: 'peer-left' });
  phone.ws.close(1000);
});
