// Helpers for the pinned dev extension id (manifest "key"). Used by tests and by T20's packaging.
import crypto from 'node:crypto';

// Chrome extension id: first 32 hex chars of sha256(DER public key), each hex digit 0-f mapped to a-p.
export function extensionIdFromKey(b64Der) {
  const hex = crypto.createHash('sha256').update(Buffer.from(b64Der, 'base64')).digest('hex').slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

// The Chrome Web Store rejects manifests containing "key": package builds must use this.
export function stripKey(manifest) {
  const { key, ...rest } = manifest;
  return rest;
}
