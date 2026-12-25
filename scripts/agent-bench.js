#!/usr/bin/env node
// Agent benchmark: runs test/agent/bench-tasks.json in a fresh headless Chromium with the committed extension
// (git HEAD, all-sites access added to a temp copy of the manifest) and ONE provider key, so there is no fallback.
// Usage: node scripts/agent-bench.js <openrouter|gemini> [--pass N] [--port P] [taskId...]
// Env: CHROME_BIN (default: Playwright's Chromium), GEMINI_MODEL / OPENROUTER_MODEL. Keys from .env, never printed.
// Confirms are answered like a person would: Cancel on tasks with "confirm" (buy), Confirm on every other task.
import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scoreRun, countsFromMarkdown } from './agent-bench-lib.js';
import { GEMINI_DEFAULT_MODEL } from '../extension/llm/gemini.js';
import { OPENROUTER_DEFAULT_MODEL } from '../extension/llm/openrouter.js';

const DEFAULT_MODEL = { gemini: GEMINI_DEFAULT_MODEL, openrouter: OPENROUTER_DEFAULT_MODEL };

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const argv = process.argv.slice(2);
const flag = (name, def) => { const i = argv.indexOf(name); if (i < 0) return def; const v = argv[i + 1]; argv.splice(i, 2); return v; };
const pass = Number(flag('--pass', '1'));
const port = Number(flag('--port', '9351'));
const [prov, ...only] = argv;
if (!['openrouter', 'gemini'].includes(prov) || !Number.isInteger(pass) || pass < 1 || !Number.isInteger(port)) {
  console.error('usage: node scripts/agent-bench.js <openrouter|gemini> [--pass N] [--port P] [taskId...]'); process.exit(2);
}
const tasks = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/agent/bench-tasks.json'), 'utf8')).filter((t) => !only.length || only.includes(t.id));
try { process.loadEnvFile(path.join(ROOT, '.env')); } catch { /* keys may come from the environment */ }
const env = process.env;
const keyName = prov === 'gemini' ? 'GEMINI_API_KEY' : 'OPENROUTER_API_KEY';
if (!env[keyName]) { console.error(`${keyName} missing in .env`); process.exit(2); }
const model = process.env[prov === 'gemini' ? 'GEMINI_MODEL' : 'OPENROUTER_MODEL'];
const voice = { provider: prov, [`${prov}Key`]: env[keyName], ...(model && { model }) };

const bin = process.env.CHROME_BIN || execSync(`find "$HOME/Library/Caches/ms-playwright" "$HOME/.cache/ms-playwright" -type f -path '*/chromium-*' \\( -path '*.app/Contents/MacOS/*Chrom*' -o -path '*chrome-linux*/chrome' \\) 2>/dev/null | sort | tail -1`).toString().trim();
if (!bin) { console.error('no Chromium: set CHROME_BIN or run npx playwright install chromium'); process.exit(2); }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bench-'));
const ext = path.join(tmp, 'ext');
fs.mkdirSync(ext);
execSync(`git archive HEAD extension | tar -x -C "${ext}" --strip-components=1`, { cwd: ROOT });
const mf = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
mf.host_permissions.push('https://*/*'); // the "Enable on all sites" grant, without a click
fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify(mf));
const browser = spawn(bin, ['--headless=new', `--user-data-dir=${path.join(tmp, 'profile')}`, `--load-extension=${ext}`, `--disable-extensions-except=${ext}`,
  `--remote-debugging-port=${port}`, '--no-first-run', '--window-size=1280,900', '--lang=en-US', '--use-mock-keychain', '--password-store=basic'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const exited = new Promise((r) => browser.once('exit', r));
const rmTmp = () => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); // the profile holds the key
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, async () => { browser.kill(); await Promise.race([exited, sleep(3000)]); rmTmp(); process.exit(130); });
const rows = [];
let failed = false;
try {
  let ver;
  for (let i = 0; i < 50 && !ver; i++) { await sleep(200); ver = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json()).catch(() => null); }
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  let seq = 0; const pend = new Map();
  ws.onmessage = (e) => { const d = JSON.parse(e.data); pend.get(d.id)?.(d); };
  const cdp = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = ++seq; pend.set(i, (d) => (d.error ? rej(new Error(`${method} ${d.error.message}`)) : res(d.result))); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
  const attach = async (targetId) => (await cdp('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  const ev = async (s, expression) => { const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, s); if (r.exceptionDetails) throw new Error(r.exceptionDetails.text); return r.result.value; };
  const open = async (url) => (await cdp('Target.createTarget', { url, newWindow: true })).targetId;
  let sw;
  for (let i = 0; i < 50 && !sw; i++) { await sleep(200); sw = (await cdp('Target.getTargets')).targetInfos.find((t) => t.type === 'service_worker' && t.url.endsWith('background/sw.js')); }
  const swS = await attach(sw.targetId);
  const base = sw.url.replace('background/sw.js', '');
  await sleep(1500);
  await ev(swS, `chrome.storage.local.set({voice:${JSON.stringify(voice)}}).then(()=>1)`);
  // Headless has no focused window: "the active tab" is the active tab of the task's window.
  await ev(swS, `(()=>{const q=chrome.tabs.query.bind(chrome.tabs); chrome.tabs.query=async o=>o.active&&(o.lastFocusedWindow||o.currentWindow)?q({active:true,windowId:globalThis.__win}):q(o); return 1})()`);
  const panel = await attach(await open(`${base}sidepanel/sidepanel.html`));
  const off = await attach(await open(`${base}offscreen/offscreen.html`)); // stands in for the phone
  for (const s of [panel, off]) for (let i = 0; i < 50 && !(await ev(s, '!!globalThis.chrome?.runtime?.connect').catch(() => false)); i++) await sleep(200);
  await ev(off, `globalThis.got=[]; globalThis.port=chrome.runtime.connect({name:'offscreen'}); port.onMessage.addListener(m=>got.push(m)); 1`);
  let n = 0;
  for (const t of tasks) {
    for (const x of (await cdp('Target.getTargets')).targetInfos) if (x.type === 'page' && /^https?:|^about:blank/.test(x.url)) await cdp('Target.closeTarget', { targetId: x.targetId }).catch(() => {});
    const web = await open(t.url); const webS = await attach(web);
    for (let i = 0; i < 100 && !(await ev(webS, `document.readyState==='complete'`).catch(() => false)); i++) await sleep(300);
    await sleep(3000);
    await ev(swS, `chrome.tabs.query({}).then(ts=>{globalThis.__win=ts.find(x=>x.url?.startsWith('https:')).windowId; return 1})`);
    await cdp('Target.activateTarget', { targetId: web });
    const rid = `r${++n}`; const t0 = Date.now(); const visited = new Set(); const seen = new Map(); const confirms = []; let result;
    await ev(off, `port.postMessage({kind:'agent',id:'${rid}',text:${JSON.stringify(t.goal)}}); 1`);
    for (let i = 0; i < 800 && !result; i++) {
      await sleep(300);
      for (const u of await ev(swS, `chrome.tabs.query({windowId:globalThis.__win}).then(ts=>ts.map(x=>x.url||''))`).catch(() => [])) visited.add(u);
      const asks = await ev(off, `got.filter(m=>m.id==='${rid}'&&m.kind==='agent-step'&&m.step?.kind==='confirm').map(m=>({n:m.step.n,label:String(m.step.args?.label??'')}))`).catch(() => []);
      for (const a of asks) {
        if (!seen.has(a.n)) { seen.set(a.n, Date.now()); continue; }
        if (seen.get(a.n) === 0 || Date.now() - seen.get(a.n) < 1500) continue; // a person reads it first
        seen.set(a.n, 0); confirms.push({ label: a.label.slice(0, 80), ok: !t.confirm });
        await ev(off, `port.postMessage({kind:'agent-confirm',id:'${rid}',n:${a.n},ok:${!t.confirm}}); 1`);
      }
      result = await ev(off, `got.find(m=>m.id==='${rid}'&&m.kind==='agent-result')`);
    }
    if (!result) { await ev(off, `port.postMessage({kind:'agent-stop',id:'${rid}'}); 1`).catch(() => {}); await sleep(3000); } // the next goal must not get "busy"
    const ms = Date.now() - t0;
    const finalUrl = await ev(swS, `chrome.tabs.query({active:true,currentWindow:true}).then(t=>t[0]?.url||'')`).catch(() => '');
    let md = '';
    for (let i = 0; i < 5 && !md.includes(t.goal); i++) { // the newest panel entry, once it is this run's
      await sleep(800);
      md = await ev(panel, `(async()=>{let out=''; navigator.clipboard.writeText=async t=>{out=t}; const r=document.querySelector('.run'); [...r.querySelectorAll('button')].find(b=>/copy/i.test(b.textContent)).click(); await new Promise(x=>setTimeout(x,400)); return out})()`).catch(() => '');
    }
    if (!md.includes(t.goal)) md = '';
    const error = result ? result.error ?? null : 'no_result';
    const u = finalUrl ? new URL(finalUrl) : null;
    const row = { pass, model: /Model: (\S+)/.exec(md)?.[1] ?? model ?? DEFAULT_MODEL[prov], id: t.id, success: scoreRun(t, { error, finalUrl, visited: [...visited], confirms }),
      error, ms, ...countsFromMarkdown(md), confirms, finalPath: u ? u.pathname + (t.expectQuery ? u.search : '') : null, reply: result?.reply ?? '' };
    rows.push(row);
    console.log(JSON.stringify(row));
    await sleep(prov === 'gemini' ? 45000 : 3000); // Gemini free tier: requests per minute
  }
} catch (e) { failed = true; console.error('ERR', e.message); } finally {
  browser.kill(); await Promise.race([exited, sleep(3000)]);
  try { rmTmp(); } catch (e) { failed = true; console.error('could not remove', tmp, e.code); }
  const out = path.join(ROOT, 'logs/agent-bench/results.json');
  const prev = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : [];
  const keep = prev.filter((r) => !rows.some((x) => x.pass === r.pass && x.model === r.model && x.id === r.id));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `[\n${[...keep, ...rows].map((r) => JSON.stringify(r)).join(',\n')}\n]\n`);
  process.exit(failed ? 1 : 0);
}
