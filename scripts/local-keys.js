// Usage: node scripts/local-keys.js <env-file> <out-json>. Local builds only (see README).
// Writes {geminiKey?, openrouterKey?} (valid, non-empty only) with mode 0600. Prints key NAMES, never values.
import { readFileSync, writeFileSync, chmodSync, existsSync, rmSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
import { cleanVoiceSettings } from '../extension/options/settings.js';

const MAP = { GEMINI_API_KEY: 'geminiKey', OPENROUTER_API_KEY: 'openrouterKey' };

// Returns the env var names written ([] and no file when .env is missing or has no valid key).
export function writeLocalKeys(envPath, outPath, log = console.log) {
  rmSync(outPath, { force: true }); // never leave a stale file from an earlier build
  if (!existsSync(envPath)) { log('No .env: not writing local-keys.json (paste keys in the options page).'); return []; }
  const env = parseEnv(readFileSync(envPath, 'utf8').replace(/^﻿/, ''));
  const out = {}, names = [];
  for (const [envName, key] of Object.entries(MAP)) {
    const v = (env[envName] ?? '').trim();
    if (!v) continue;
    if (!cleanVoiceSettings({ provider: 'gemini', [key]: v }).ok) { log(`${envName} looks invalid, skipped`); continue; }
    out[key] = v; names.push(envName);
  }
  if (!names.length) { log('No valid GEMINI_API_KEY or OPENROUTER_API_KEY in .env: not writing local-keys.json.'); return []; }
  writeFileSync(outPath, JSON.stringify(out), { mode: 0o600 });
  chmodSync(outPath, 0o600);
  log(`Wrote local-keys.json (${names.join(', ')}). Keep it out of git; it is only in dist/.`);
  return names;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) writeLocalKeys(process.argv[2], process.argv[3]);
