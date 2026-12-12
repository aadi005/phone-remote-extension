// Test-page helper: builds a 90 s generated WAV (quiet tone, no network) and attaches it to every <video>/<audio>
// with data-gen. Seek, volume, rate, mute and state sync all work on it. Load with <script src="media-player.js">.
(() => {
  const rate = 8000, secs = 90, n = rate * secs;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
  v.setUint16(22, 1, true); v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true);
  v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.sin((i / rate) * 2 * Math.PI * (220 + 110 * Math.floor(i / rate / 10 % 4))) * 3000, true);
  const url = URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
  document.querySelectorAll('[data-gen]').forEach((m) => { m.src = url; });
  if (navigator.mediaSession) navigator.mediaSession.metadata = new MediaMetadata({ title: 'Test tone', artist: 'Phone Remote' });
  const log = document.getElementById('log');
  if (log) {
    const show = () => {
      log.textContent = [...document.querySelectorAll('video,audio')].map((m, i) =>
        `#${i} ${m.tagName} paused=${m.paused} t=${m.currentTime.toFixed(1)}/${m.duration.toFixed(0)} vol=${m.volume.toFixed(2)} muted=${m.muted} rate=${m.playbackRate}`).join('\n');
    };
    setInterval(show, 250);
  }
})();
