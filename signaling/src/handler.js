// Request handler (PLAN.md section 4.1), kept free of 'cloudflare:workers' so node:test can import it. Validates, then forwards /ws upgrades to the Room DO.
import { validateConnectParams } from '../../shared/signal.js';
import { isOriginAllowed } from './room-logic.js';
import { allowRequest } from './ratelimit.js';

const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...extra } });

export async function handleRequest(request, env) {
  const url = new URL(request.url);
  const origin = request.headers.get('Origin');

  if (url.pathname === '/health' && request.method === 'GET') {
    const headers = { Vary: 'Origin' };
    if (isOriginAllowed(origin, env)) headers['Access-Control-Allow-Origin'] = origin;
    return json({ ok: true }, 200, headers);
  }

  if (url.pathname === '/ws' && request.method === 'GET') {
    if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }
    const p = validateConnectParams({
      room: url.searchParams.get('room'),
      role: url.searchParams.get('role'),
      token: url.searchParams.get('token'),
    });
    if (!p.ok) return new Response('Bad request', { status: 400 });
    if (!isOriginAllowed(origin, env)) return new Response('Forbidden', { status: 403 });
    if (!(await allowRequest(env, request))) return new Response('Too many requests', { status: 429, headers: { 'Retry-After': '60' } });
    return env.ROOMS.get(env.ROOMS.idFromName(p.room)).fetch(request);
  }

  return new Response('Not found', { status: 404 });
}
