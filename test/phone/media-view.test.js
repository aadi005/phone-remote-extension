import test from 'node:test';
import assert from 'node:assert/strict';
import { fmtTime, progressPct, fmtRate, controls, estimateTime } from '../../phone/media-view.js';

test('fmtTime', () => {
  assert.equal(fmtTime(0), '0:00'); assert.equal(fmtTime(63.9), '1:03'); assert.equal(fmtTime(3725), '1:02:05');
  assert.equal(fmtTime(NaN), '0:00'); assert.equal(fmtTime(-4), '0:00'); assert.equal(fmtTime(Infinity), '0:00');
});
test('progressPct / fmtRate', () => {
  assert.equal(progressPct(50, 200), 25); assert.equal(progressPct(5, 0), 0); assert.equal(progressPct(300, 200), 100);
  assert.equal(fmtRate(1.25), '1.25x'); assert.equal(fmtRate(undefined), '1x');
});
test('controls follow capability flags', () => {
  assert.equal(controls(null).transport, false);
  const c = controls({ hasMedia: true, canNext: true, canPrev: false, canSkipAd: false });
  assert.deepEqual([c.transport, c.next, c.prev, c.skipAd], [true, true, false, false]);
  assert.equal(controls({ hasMedia: true, live: true }).seek, false);
  assert.equal(controls({ hasMedia: true, canSkipAd: true }).skipAd, true);
});
test('estimateTime interpolates while playing and clamps to duration', () => {
  const st = { playing: true, currentTime: 10, duration: 12, rate: 2 };
  assert.equal(estimateTime(st, 1000, 1500), 11);
  assert.equal(estimateTime(st, 1000, 9000), 12);
  assert.equal(estimateTime({ ...st, playing: false }, 1000, 9000), 10);
});
