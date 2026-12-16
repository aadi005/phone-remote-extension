// Minimal SSE parser: yields the `data` payload string of each event.
export async function* parseSSE(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let data = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buf += decoder.decode(value, { stream: !done });
      // Hold back a trailing \r: it may be the first half of a CRLF split across chunks.
      const hold = !done && buf.endsWith('\r') ? '\r' : '';
      const lines = buf.slice(0, buf.length - hold.length).split(/\r\n|\n|\r/);
      buf = (done ? '' : lines.pop()) + hold;
      for (const l of done ? [...lines, ''] : lines) {
        if (l === '') {
          if (data.length) yield data.join('\n');
          data = [];
        } else if (l.startsWith('data')) {
          const v = l.slice(4);
          if (v === '' || v[0] === ':') data.push(v === '' ? '' : v.slice(1).replace(/^ /, ''));
        }
      }
      if (done) return;
    }
  } finally {
    reader.releaseLock();
  }
}
