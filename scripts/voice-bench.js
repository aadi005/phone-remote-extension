#!/usr/bin/env node
// Voice benchmark CLI: runs test/voice/tasks.json against the real providers (or a fake one with --dry-run)
// and writes the results table. Usage: see docs/VOICE.md. Keys come from the repo-root .env, never printed.
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runVoice } from '../extension/llm/run.js';
import { createGemini, GEMINI_DEFAULT_MODEL } from '../extension/llm/gemini.js';
import { createOpenRouter, OPENROUTER_DEFAULT_MODEL } from '../extension/llm/openrouter.js';
import { renderResults, normalize } from './voice-bench-lib.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MODELS = {
  gemini: { id: GEMINI_DEFAULT_MODEL, key: 'GEMINI_API_KEY', make: createGemini },
  openrouter: { id: OPENROUTER_DEFAULT_MODEL, key: 'OPENROUTER_API_KEY', make: createOpenRouter },
};
export const RETRY_WAITS_MS = [5000, 15000];
const RETRYABLE = /HTTP (429|503)\b/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const intFlag = (name, v, min) => {
  const n = Number(v);
  if (v === undefined || v === '' || !Number.isInteger(n) || n < min) throw new Error(`${name} needs an integer >= ${min}`);
  return n;
};

// Model ids: GEMINI_MODEL / OPENROUTER_MODEL override the defaults; a set-but-blank or odd value is an error.
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:\/-]*$/;
const MODEL_ENV = { gemini: 'GEMINI_MODEL', openrouter: 'OPENROUTER_MODEL' };
function modelIds(env) {
  const ids = {};
  for (const [name, m] of Object.entries(MODELS)) {
    const v = env[MODEL_ENV[name]];
    if (v !== undefined && !MODEL_ID.test(v.trim())) throw new Error(`${MODEL_ENV[name]} must be a model id like ${m.id}`);
    ids[name] = v === undefined ? m.id : v.trim();
  }
  return ids;
}

export function parseArgs(argv, env = process.env) {
  const o = { ids: modelIds(env), models: Object.keys(MODELS), limit: Infinity, delayMs: 4000, timeoutMs: 60000, out: null, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') o.dryRun = true;
    else if (a === '--models') {
      o.models = String(argv[++i] ?? '').split(',');
      const bad = o.models.find((m) => !MODELS[m]);
      if (bad !== undefined) throw new Error(`unknown model "${bad}" (use ${Object.keys(MODELS).join(', ')})`);
    } else if (a === '--limit') o.limit = intFlag('--limit', argv[++i], 1);
    else if (a === '--delay-ms') o.delayMs = intFlag('--delay-ms', argv[++i], 0);
    else if (a === '--timeout-ms') o.timeoutMs = intFlag('--timeout-ms', argv[++i], 1);
    else if (a === '--out') {
      o.out = argv[++i];
      if (!o.out) throw new Error('--out needs a path');
    } else throw new Error(`unknown flag ${a}`);
  }
  if (o.dryRun && /(^|\/)docs\/RESULTS\.md$/.test(o.out ?? '')) throw new Error('--dry-run must not write docs/RESULTS.md');
  o.out ??= o.dryRun ? '/dev/stdout' : 'docs/RESULTS.md';
  return o;
}

// Throws a clear error when the key is missing; the message names the variable, never a value.
export function makeProvider(name, env = process.env, model = MODELS[name].id) {
  const m = MODELS[name];
  const apiKey = env[m.key];
  if (!apiKey) throw new Error(`${m.key} is missing (set it in .env, see .env.example) but --models includes ${name}`);
  return m.make({ apiKey, model });
}

// Fake provider: streams the task's first expected answer as JSON in several chunks.
export function fakeProvider(task) {
  return {
    async *stream() {
      const json = JSON.stringify({ reply: 'ok', commands: task.expect[0] });
      for (let i = 0; i < json.length; i += 12) yield { type: 'delta', text: json.slice(i, i + 12) };
      yield { type: 'done', usage: { inputTokens: 10, outputTokens: 10 } };
    },
  };
}

// One task with a per-call timeout. Provider errors with HTTP 429/503 are re-run after 5 s, then 15 s (up to 2
// extra tries); only the final attempt's result is kept, with providerRetries recording how many re-runs it took.
export async function runTask({ provider, text, tabs, timeoutMs, waits = RETRY_WAITS_MS, wait = sleep }) {
  for (let retries = 0; ; retries++) {
    const signal = AbortSignal.timeout(timeoutMs);
    const result = await runVoice({ text, tabs, provider, signal });
    if (signal.aborted && result.errorKind === 'provider') {
      result.errorKind = 'aborted';
      result.error = `timeout after ${timeoutMs} ms`;
    }
    if (result.errorKind !== 'provider' || !RETRYABLE.test(result.error) || retries >= waits.length) return { ...result, providerRetries: retries };
    await wait(waits[retries]);
  }
}

const gitSha = () => {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
};

export async function main(argv, { env = process.env, log = console.log, wait = sleep, providers: injected, lastRunPath = `${ROOT}test/voice/last-run.json` } = {}) {
  const o = parseArgs(argv, env);
  if (!o.dryRun && !injected) {
    try {
      process.loadEnvFile(`${ROOT}.env`);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  const providers = injected ?? (o.dryRun ? null : Object.fromEntries(o.models.map((m) => [m, makeProvider(m, process.env, o.ids[m])])));
  const tasks = JSON.parse(readFileSync(new URL('../test/voice/tasks.json', import.meta.url), 'utf8')).slice(0, o.limit);
  const runs = [];
  const meta = { date: new Date().toISOString().slice(0, 10), sha: gitSha() };
  for (const name of o.models) {
    for (const task of tasks) {
      if (runs.length && !o.dryRun) await wait(o.delayMs);
      const provider = providers ? providers[name] : fakeProvider({ ...task, expect: task.expect.map(normalize) });
      const result = await runTask({ provider, text: task.text, tabs: task.tabs, timeoutMs: o.timeoutMs, wait: o.dryRun ? async () => {} : wait });
      runs.push({ model: o.ids[name], taskId: task.id, result });
      if (!o.dryRun) writeFileSync(lastRunPath, `${JSON.stringify({ ...meta, runs }, null, 2)}\n`); // keep finished runs if we crash
      log(`${o.ids[name]} ${task.id} ${result.ok ? 'ok' : `fail (${result.errorKind})`} ${Math.round(result.timings.totalMs)} ms${result.providerRetries ? ` after ${result.providerRetries} retries` : ''}`);
    }
  }
  const header = [
    '# Voice benchmark results', '',
    `Models: ${o.models.map((m) => o.ids[m]).join(', ')}${o.dryRun ? ' (dry run, fake provider)' : ''}  `,
    `Per-call timeout: ${o.timeoutMs} ms${o.dryRun ? '' : `; delay between calls: ${o.delayMs} ms`}  `,
    `${runs.filter((x) => x.result.providerRetries).length} tasks needed provider retries  `,
    `Provider retries: on HTTP 429 or 503 the task is re-run after ${RETRY_WAITS_MS.map((x) => x / 1000).join(' s, then ')} s (up to ${RETRY_WAITS_MS.length} extra tries); only the final attempt counts.`, '',
  ].join('\n');
  writeFileSync(o.out, `${header}\n${renderResults(runs, tasks, meta)}`);
  return { runs, out: o.out };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`voice-bench: ${e.message}`);
    process.exit(1);
  });
}
