// Live-mode text diffing (pure, no DOM). Strings are compared by Unicode code points so a surrogate pair (emoji) is
// never split. The remote caret is assumed to sit where the phone caret sits; the common suffix is stepped over with
// arrow keys so mid-text edits and autocorrect replacements land in the right place.

export const MAX_COUNT = 50;   // shared/protocol.js key.special count limit
export const MAX_CHUNK = 1000; // shared/protocol.js MAX_TEXT_CHARS (UTF-16 units)

const cps = (s) => Array.from(s);

// -> {prefix, del, ins, suffix}: prefix/suffix lengths and deleted count in code points, ins = inserted string.
export function diff(prev, next) {
  const a = cps(prev);
  const b = cps(next);
  const max = Math.min(a.length, b.length);
  let p = 0;
  while (p < max && a[p] === b[p]) p++;
  let s = 0;
  while (s < max - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  return { prefix: p, del: a.length - p - s, ins: b.slice(p, b.length - s).join(''), suffix: s };
}

// Split a string into pieces of at most `max` UTF-16 units without breaking a code point.
export function chunkText(text, max = MAX_CHUNK) {
  const out = [];
  let cur = '';
  for (const ch of text) {
    if (cur.length + ch.length > max) { out.push(cur); cur = ''; }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

const special = (key, count) => {
  const ops = [];
  for (let left = count; left > 0; left -= MAX_COUNT) ops.push({ action: 'key.special', args: { key, count: Math.min(left, MAX_COUNT) } });
  return ops;
};

// Ordered list of commands that turn the remote text `prev` into `next`: [{action, args}].
export function plan(prev, next) {
  if (prev === next) return [];
  const d = diff(prev, next);
  return [
    ...special('ArrowLeft', d.suffix),
    ...special('Backspace', d.del),
    ...chunkText(d.ins).map((text) => ({ action: 'key.text', args: { text } })),
    ...special('ArrowRight', d.suffix),
  ];
}
