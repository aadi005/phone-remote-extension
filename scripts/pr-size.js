// Reads `git diff --numstat` on stdin, drops excluded paths, prints the total and sets the exit code.
// Exclusion file: gitignore-style. No "/" -> a name at any depth; with "/" -> repo-relative path; trailing "/" -> directory.
import fs from 'node:fs';

const SOFT = 300, HARD = 500;
const rx = (g) => g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\0').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\0/g, '.*');
const lines = fs.existsSync(process.argv[2]) ? fs.readFileSync(process.argv[2], 'utf8').split('\n') : [];
const pats = lines.map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((raw) => {
  const dir = raw.endsWith('/');
  const body = raw.replace(/^\/+|\/+$/g, '');
  return { dir, anchored: body.includes('/'), re: new RegExp(`^${rx(body)}$`) };
});
const hit = (path) => {
  const parts = path.split('/');
  return pats.some((p) => {
    if (p.dir) {
      const dirs = p.anchored ? parts.slice(0, -1).map((_, n) => parts.slice(0, n + 1).join('/')) : parts.slice(0, -1);
      return dirs.some((d) => p.re.test(d));
    }
    return (p.anchored ? [path] : parts).some((c) => p.re.test(c));
  });
};
const builtin = (f) => f === 'package-lock.json' || f.endsWith('/package-lock.json') || f.startsWith('extension/vendor/') || f.endsWith('.png');

let total = 0, skipped = 0;
for (const row of fs.readFileSync(0, 'utf8').split('\n')) {
  if (!row) continue;
  const [a, d, ...rest] = row.split('\t');
  const file = rest.join('\t');
  const n = (Number(a) || 0) + (Number(d) || 0); // binary files show "-": count 0
  if (builtin(file) || hit(file)) skipped += n; else total += n;
}
const exempt = process.env.PR_SIZE_EXEMPT === '1';
console.log(`pr-size: ${total} changed lines (${skipped} excluded); soft ${SOFT}, hard ${HARD}`);
if (total > HARD) { console.log(exempt ? 'pr-size: over hard cap, EXEMPT (reporting only)' : 'pr-size: FAIL over hard cap'); process.exit(exempt ? 0 : 1); }
if (total > SOFT) console.log('pr-size: WARN over soft limit, consider splitting');
