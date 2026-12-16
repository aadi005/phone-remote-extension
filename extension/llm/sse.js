// Minimal SSE parser: yields the `data` payload string of each event.
const MAX_BUF = 1024 * 1024;

export async function* parseSSE(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let data = [];
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buf += decoder.decode(value, { stream: !done });
      // Hold back a trailing \r: it may be the first half of a CRLF split across chunks.
      const hold = !done && buf.endsWith('\r') ? '\r' : '';
      const lines = buf.slice(0, buf.length - hold.length).split(/\r\n|\n|\r/);
      buf = (done ? '' : lines.pop()) + hold;
      if (buf.length > MAX_BUF) throw new Error('sse: line exceeds 1 MiB');
      for (const l of done ? [...lines, ''] : lines) {
        if (l === '') {
          if (data.length) yield data.join('\n');
          data = [];
        } else if (l.startsWith('data')) {
          const v = l.slice(4);
          if (v === '' || v[0] === ':') data.push(v === '' ? '' : v.slice(1).replace(/^ /, ''));
        }
      }
      if (done) {
        finished = true;
        return;
      }
    }
  } finally {
    if (!finished) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
