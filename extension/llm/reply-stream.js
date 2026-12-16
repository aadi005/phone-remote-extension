// Pulls the top-level "reply" string out of streamed JSON text, chunk by chunk, so the phone can show it as it arrives.
// feed(chunk) returns only the newly available reply characters. Display only: the full text is validated by schema.js.
const MAX_REPLY = 200;
const ESC = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '"': '"', '\\': '\\', '/': '/' };

export function createReplyStream() {
  let s;
  const reset = () => {
    s = { depth: 0, str: false, esc: false, uni: null, isKey: false, key: '', expectKey: false, wantValue: false, inReply: false, done: false, count: 0, held: '' };
  };
  reset();

  function feed(chunk) {
    let out = '';
    if (typeof chunk !== 'string') return out;
    const emit = (ch, escaped) => {
      if (s.count >= MAX_REPLY) { s.inReply = false; s.done = true; return; }
      if (s.held) { out += s.held; s.count++; s.held = ''; if (s.count >= MAX_REPLY) { s.inReply = false; s.done = true; return; } }
      const c = ch.charCodeAt(0);
      if (escaped && c >= 0xd800 && c <= 0xdbff) { // wait for the low surrogate, but never end the capped text on one
        if (s.count < MAX_REPLY - 1) s.held = ch; else { s.inReply = false; s.done = true; }
        return;
      }
      out += ch; s.count++;
    };
    for (const ch of chunk) {
      if (s.str) {
        if (s.uni !== null) {
          s.uni += ch;
          if (s.uni.length === 4) {
            const n = /^[0-9a-fA-F]{4}$/.test(s.uni) ? parseInt(s.uni, 16) : 0xfffd;
            s.uni = null;
            if (s.inReply) emit(String.fromCharCode(n), true);
          }
        } else if (s.esc) {
          s.esc = false;
          if (ch === 'u') s.uni = '';
          else if (s.inReply) emit(ESC[ch] ?? ch);
          else if (s.isKey && s.key.length < 20) s.key += ESC[ch] ?? ch;
        } else if (ch === '\\') s.esc = true;
        else if (ch === '"') {
          if (s.inReply) { s.inReply = false; s.done = true; s.held = ''; }
          s.str = false;
        } else if (s.inReply) emit(ch);
        else if (s.isKey && s.key.length < 20) s.key += ch;
        continue;
      }
      if (ch === '"') {
        s.str = true; s.isKey = s.depth === 1 && s.expectKey; s.key = ''; s.expectKey = false;
        if (s.wantValue) { s.wantValue = false; s.inReply = !s.done; }
      } else if (ch === '{' || ch === '[') {
        s.depth++; s.expectKey = ch === '{' && s.depth === 1; s.wantValue = false;
      } else if (ch === '}' || ch === ']') { s.depth--; s.wantValue = false; }
      else if (ch === ':' && s.depth === 1) s.wantValue = s.key === 'reply';
      else if (ch > ' ') { s.wantValue = false; if (ch === ',') s.expectKey = s.depth === 1; } // null/number value
    }
    return out;
  }
  return { feed, reset };
}
