// Packaging helpers for the Chrome Web Store build (used by scripts/package-extension.sh and tested in test/package.test.js).
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripKey } from './manifest-key.js';

// `debugger` is dev/unpacked-only (trusted input). Chrome does not allow it as an optional permission, so the Store
// build drops it entirely (no install warning). Store users get no trusted input; Skip ad reports click_ignored.
export function stripDebugger(manifest) {
  const m = { ...manifest };
  for (const k of ['permissions', 'optional_permissions']) {
    if (!Array.isArray(m[k])) continue;
    m[k] = m[k].filter((p) => p !== 'debugger');
    if (k === 'optional_permissions' && m[k].length === 0) delete m[k];
  }
  return m;
}
export function checkNoDebugger(manifest) {
  for (const k of ['permissions', 'optional_permissions']) {
    if ((manifest[k] || []).includes('debugger')) throw new Error(`"debugger" must not be in the Store build (${k})`);
  }
  return manifest;
}

// Files under extension/ that are documentation / OS junk and are not shipped. The vendored LICENSE stays.
export const EXCLUDE = [/(^|\/)\.DS_Store$/, /\.map$/, /(^|\/)vendor\/README\.md$/, /\.(test|spec)\.js$/, /~$/];

// Throws unless the config text defaults to prod and the prod endpoints are not localhost.
export function checkConfigText(text) {
  const m = /export\s+const\s+DEFAULT_ENV\s*=\s*['"](\w+)['"]/.exec(text);
  if (!m) throw new Error('config.js: DEFAULT_ENV not found');
  if (m[1] !== 'prod') throw new Error(`config.js: DEFAULT_ENV is '${m[1]}', must be 'prod'`);
  const prod = /prod:\s*Object\.freeze\(\{([\s\S]*?)\}\)/.exec(text);
  if (!prod) throw new Error('config.js: prod block not found');
  if (/localhost|127\.0\.0\.1|\[::1\]/i.test(prod[1])) throw new Error('config.js: prod endpoints point at localhost');
}

// Secret-looking files must never ship, even if present in the folder.
export const SECRET_FILES = [/\.pem$/i, /\.key$/i, /(^|\/)\.env(\.|$)/i, /(^|\/)\.dev\.vars/i];

// Files git tracks under dir, or null when dir is not in a git work tree (e.g. a temp copy).
function trackedFiles(dir) {
  try {
    const out = execFileSync('git', ['ls-files', '-z', '--', '.'], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
    const list = out.split('\0').filter(Boolean);
    return list.length ? new Set(list) : null;
  } catch { return null; }
}

// Untracked, non-ignored files under dir (git ls-files --others --exclude-standard); [] outside a git work tree.
function untrackedFiles(dir) {
  try {
    const out = execFileSync('git', ['ls-files', '-z', '--others', '--exclude-standard', '--', '.'], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
    return out.split('\0').filter(Boolean);
  } catch { return []; }
}

function listFiles(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? listFiles(p, base) : [path.relative(base, p).split(path.sep).join('/')];
  });
}

// Copies srcDir to destDir (minus EXCLUDE), strips "key" from manifest.json and verifies. Returns {version, files}.
export function stageExtension(srcDir, destDir) {
  checkConfigText(fs.readFileSync(path.join(srcDir, 'config.js'), 'utf8'));
  const all = listFiles(srcDir);
  const secret = all.find((f) => SECRET_FILES.some((re) => re.test(f)));
  if (secret) throw new Error(`refusing to package secret-looking file: ${secret}`);
  const tracked = trackedFiles(srcDir); // only what git tracks
  if (tracked) { // a forgotten `git add` must not silently produce a zip that lacks a file the code imports
    const loose = untrackedFiles(srcDir).filter((f) => !EXCLUDE.some((re) => re.test(f)));
    if (loose.length) {
      throw new Error(`untracked files under ${srcDir} would be left out of the package; git add them, delete them or add them to .gitignore:\n  ${loose.join('\n  ')}`);
    }
  }
  const files = all.filter((f) => !EXCLUDE.some((re) => re.test(f)) && (!tracked || tracked.has(f)));
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(destDir, f)), { recursive: true });
    fs.copyFileSync(path.join(srcDir, f), path.join(destDir, f));
  }
  const mp = path.join(destDir, 'manifest.json');
  const manifest = checkNoDebugger(stripDebugger(stripKey(JSON.parse(fs.readFileSync(mp, 'utf8')))));
  fs.writeFileSync(mp, JSON.stringify(manifest, null, 2) + '\n');
  const again = JSON.parse(fs.readFileSync(mp, 'utf8'));
  if ('key' in again) throw new Error('manifest.json still has "key" after stripping');
  checkNoDebugger(again);
  if (!/^\d+(\.\d+){0,3}$/.test(again.version)) throw new Error(`bad manifest version: ${again.version}`);
  return { version: again.version, files };
}

// CLI: node scripts/package-lib.js stage <srcDir> <destDir>  -> prints the version
if (import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [cmd, src, dest] = process.argv.slice(2);
  if (cmd === 'stage') {
    try { console.log(stageExtension(src, dest).version); } catch (e) { console.error('ERROR: ' + e.message); process.exit(1); }
  } else { console.error('usage: package-lib.js stage <src> <dest>'); process.exit(2); }
}
