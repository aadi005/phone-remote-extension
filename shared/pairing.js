// Pairing and crypto helpers (PLAN.md section 3). WebCrypto only: runs in Node 22+, the
// extension (offscreen doc) and browsers. No imports.

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();

export const ROOM_RE = /^[A-Za-z0-9_-]{22}$/;
export const K_RE = /^[A-Za-z0-9_-]{43}$/;
export const MAC_RE = /^[A-Za-z0-9_-]{43}$/;
export const NONCE_RE = /^[A-Za-z0-9_-]{22}$/;
const B64U_RE = /^[A-Za-z0-9_-]*$/;

export const b64u = {
  encode(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let s = '';
    for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },
  // Strict: throws TypeError on non-string or invalid base64url input.
  decode(str) {
    if (typeof str !== 'string' || !B64U_RE.test(str) || str.length % 4 === 1) {
      throw new TypeError('invalid base64url');
    }
    const b = str.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b + '='.repeat((4 - (b.length % 4)) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  },
};

export function randomB64u(nBytes) {
  return b64u.encode(globalThis.crypto.getRandomValues(new Uint8Array(nBytes)));
}

// room: 16 random bytes (22 chars). k: 32 random bytes (43 chars).
export function newSession() {
  return { room: randomB64u(16), k: randomB64u(32) };
}

// 16 random bytes, for DataChannel auth nonces (22 chars).
export function newNonce() {
  return randomB64u(16);
}

async function importKey(k) {
  if (typeof k !== 'string' || !K_RE.test(k)) throw new TypeError('invalid k');
  return subtle.importKey('raw', b64u.decode(k), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

// Parts are joined with "\n". Only the last part may contain "\n" (the SDP), otherwise
// two different part lists could produce the same message.
function joinParts(parts) {
  if (!parts.length) throw new TypeError('no parts');
  parts.forEach((p, i) => {
    if (typeof p !== 'string') throw new TypeError('parts must be strings');
    if (i < parts.length - 1 && p.includes('\n')) throw new TypeError('newline in non-final part');
  });
  return enc.encode(parts.join('\n'));
}

// HMAC-SHA256(k, parts...) -> base64url (43 chars). k is the b64u secret; its decoded bytes are the key.
export async function hmac(k, ...parts) {
  const key = await importKey(k);
  const data = joinParts(parts);
  return b64u.encode(new Uint8Array(await subtle.sign('HMAC', key, data)));
}

// Constant-time check via subtle.verify. Returns false on any malformed input; never throws.
async function verifyMac(k, parts, mac) {
  try {
    if (typeof mac !== 'string' || !MAC_RE.test(mac)) return false;
    const key = await importKey(k);
    return await subtle.verify('HMAC', key, b64u.decode(mac), joinParts(parts));
  } catch {
    return false;
  }
}

export const joinToken = (k, room) => hmac(k, 'join', room);

// role = role of the SIGNER ('host'|'phone'); type = 'offer'|'answer'; sdp = exact string sent.
export const signSdp = (k, room, role, type, sdp) => hmac(k, 'sdp', room, role, type, sdp);
export const verifySdp = (k, room, role, type, sdp, mac) =>
  verifyMac(k, ['sdp', room, role, type, sdp], mac);

// role = role of the PROVER; myNonce = prover's own nonce; peerNonce = the other side's nonce.
// To verify the peer's proof call verifyDcProof(k, room, peerRole, peerNonce, myNonce, mac).
export const dcProof = (k, room, role, myNonce, peerNonce) => hmac(k, 'dc', room, role, myNonce, peerNonce);
export const verifyDcProof = (k, room, role, myNonce, peerNonce, mac) =>
  verifyMac(k, ['dc', room, role, myNonce, peerNonce], mac);

// origin e.g. "https://x.pages.dev" (optional trailing slash tolerated) -> "<origin>/#r=<room>&k=<k>"
export function buildPhoneUrl(origin, room, k) {
  if (typeof origin !== 'string' || !/^https?:\/\/[^\s/?#]+$/i.test(origin.replace(/\/+$/, ''))) {
    throw new TypeError('invalid origin');
  }
  if (!ROOM_RE.test(room ?? '')) throw new TypeError('invalid room');
  if (!K_RE.test(k ?? '')) throw new TypeError('invalid k');
  return `${origin.replace(/\/+$/, '')}/#r=${room}&k=${k}`;
}

// Accepts "#r=..&k=.." (leading "#" optional). Returns {room,k} or null on anything invalid.
export function parseFragment(hash) {
  if (typeof hash !== 'string' || hash.length > 200) return null;
  const s = hash.startsWith('#') ? hash.slice(1) : hash;
  const seen = {};
  for (const pair of s.split('&')) {
    const i = pair.indexOf('=');
    if (i < 0) continue;
    const name = pair.slice(0, i);
    if (name !== 'r' && name !== 'k') continue;
    if (name in seen) return null; // duplicate key: ambiguous
    seen[name] = pair.slice(i + 1);
  }
  if (!ROOM_RE.test(seen.r ?? '') || !K_RE.test(seen.k ?? '')) return null;
  return { room: seen.r, k: seen.k };
}

// Phase 3: stable room for remembered devices = b64u(HMAC(k,"home"))[:22].
export async function homeRoom(k) {
  return (await hmac(k, 'home')).slice(0, 22);
}
