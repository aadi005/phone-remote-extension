// Pure ranking, ordinals and guards for the Point agent (docs/AGENT.md §4). Items come from point.scan; every string is page data.
const RISKY = /\b(buy|pay|purchase|place (your )?order|checkout|check out|delete|remove|log[ -]?out|sign[ -]?out|unsubscribe|deactivate|revoke|submit|send|transfer|donate|post|publish|reply|comment|subscribe)\b/i;
const words = (s) => String(s ?? '').normalize('NFKC').toLowerCase().replace(/['’]/g, '')
  .split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
export const normalize = (s) => words(s).join(' ');

// Best 5: exact label, then prefix, then word overlap; search fields jump up when the query says "search".
export function rankMatches(items, query, role = 'any') {
  const q = words(query), text = q.join(' ');
  if (!text) return [];
  const score = (it) => {
    const have = words(it.label), label = have.join(' ');
    const base = label === text ? 100 : label.startsWith(text) ? 70 : Math.round(50 * q.filter((w) => have.includes(w)).length / q.length);
    return base + (q.includes('search') && it.search ? 80 : 0);
  };
  const tie = (it) => (it.inView ? 0 : 4) + (it.region === 'main' ? 0 : 2) + (it.ad ? 1 : 0);
  return items.filter((it) => role === 'any' || it.role === role || (role === 'textbox' && ['searchbox', 'combobox'].includes(it.role)))
    .map((item) => ({ item, score: score(item) })).filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score || !!a.item.covered - !!b.item.covered || tie(a.item) - tie(b.item)).slice(0, 5);
}

// Same target = same key. The query counts (?id=, ?v=), but YouTube adds tracking next to v, so v alone decides there.
function linkKey(href) {
  try {
    const u = new URL(href), v = u.pathname === '/watch' && u.searchParams.get('v');
    return u.host + u.pathname + (v ? `?v=${v}` : u.search);
  } catch { return null; }
}

// "The 3rd result": content links, title links first, one per target, reading order.
export function orderResults(items, kind = 'any') {
  const region = items.some((it) => it.region === 'main') ? 'main' : 'other';
  const best = new Map();
  for (const it of items) {
    if (it.role !== 'link' || it.region !== region || it.ad || !it.label) continue;
    const key = linkKey(it.href);
    if (!key || (kind === 'video' && !/\/(watch|shorts|videos?)(\/|\?|$)/.test(key))) continue;
    const old = best.get(key); // a thumbnail link ("12:04") loses to the title link
    if (!old || (it.heading && !old.heading) || (!!it.heading === !!old.heading && it.label.length > old.label.length)) best.set(key, it);
  }
  return [...best.values()].sort((a, b) => !!b.heading - !!a.heading || a.rect.y - b.rect.y || a.rect.x - b.rect.x);
}

export const isRisky = (item) => !!(item.risky || item.secret_submit || RISKY.test(String(item.label ?? '').normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ')));

// First word of `text` that the user never said; '' when text has no words at all; null when every word is theirs.
export function unsaidWord(text, request) {
  const said = new Set(words(request)), typed = words(text);
  return typed.length ? typed.find((w) => !said.has(w)) ?? null : '';
}

// host + path of a web page; never the query string, hash or credentials.
export function pagePath(url) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? (u.host + u.pathname).slice(0, 200) : '';
  } catch { return ''; }
}
