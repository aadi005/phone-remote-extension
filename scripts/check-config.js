// CLI: node scripts/check-config.js  -> exits 1 unless extension/config.js defaults to prod.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// Throws unless the config text defaults to prod and the prod endpoints are not localhost.
export function checkConfigText(text) {
  const m = /export\s+const\s+DEFAULT_ENV\s*=\s*['"](\w+)['"]/.exec(text);
  if (!m) throw new Error('config.js: DEFAULT_ENV not found');
  if (m[1] !== 'prod') throw new Error(`config.js: DEFAULT_ENV is '${m[1]}', must be 'prod'`);
  const prod = /prod:\s*Object\.freeze\(\{([\s\S]*?)\}\)/.exec(text);
  if (!prod) throw new Error('config.js: prod block not found');
  if (/localhost|127\.0\.0\.1|\[::1\]/i.test(prod[1])) throw new Error('config.js: prod endpoints point at localhost');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  try {
    checkConfigText(fs.readFileSync(new URL('../extension/config.js', import.meta.url), 'utf8'));
  } catch (e) { console.error('ERROR: ' + e.message); process.exit(1); }
}
