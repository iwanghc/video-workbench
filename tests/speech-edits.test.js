import test from 'node:test';
import assert from 'node:assert/strict';
import { cutOutRange, remapRanges } from '../src/sequence.js';
import { speechTimeline, duckGain } from '../src/ducking.js';

test('a transcript cut within a trimmed clip keeps both source ranges and their fade progress', () => {
  const clips = [{ id: 'one', asset: 'a', start: 4, end: 14, audio: { fadeIn: 3, fadeOut: 4 } }];
  const trim = { startFrame: 1, endFrame: 9 };
  const next = cutOutRange(
    clips,
    trim,
    3,
    6,
    Array.from({ length: 11 }, (_, i) => i)
  );
  assert.deepEqual(
    next.map((c) => [c.start, c.end]),
    [
      [5, 7],
      [10, 13]
    ]
  );
  assert.equal(next[1].from, 'one');
  assert.notEqual(next[1].id, 'one');
  assert.equal(next[0].audio.fadeIn, 3);
  assert.equal(next[0].audio.fadeOut, undefined);
  assert.equal(next[1].audio.fadeIn, undefined);
  assert.equal(next[1].audio.fadeOut, 4);
  const cues = [
    { id: 'removed', startFrame: 3, endFrame: 6 },
    { id: 'kept', startFrame: 6, endFrame: 8 }
  ];
  assert.deepEqual(remapRanges(cues, clips, next), [{ id: 'kept', startFrame: 2, endFrame: 4 }]);
  assert.deepEqual(cutOutRange(clips, trim, 1, 9, []), []);
});

test('speech intervals track source trims, VFR speed changes, repeated uses and muted clips', () => {
  const source = { meta: { frames: [0, 0.1, 0.5, 1, 2] }, speech: [[0.3, 1.5]] };
  const assets = new Map([
    ['v', source],
    ['still', {}]
  ]);
  const clips = [
    { asset: 'still', start: 0, end: 1 },
    { asset: 'v', start: 1, end: 4 },
    { asset: 'v', start: 2, end: 4, audio: { muted: true } },
    { asset: 'v', start: 2, end: 4 }
  ];
  const spans = speechTimeline(clips, assets, [0, 1, 1.2, 1.45, 1.95, 2.45, 3.45, 3.95, 4.95], true);
  assert.deepEqual(spans.map(pair => pair.map(t => Number(t.toFixed(6)))), [
    [1.1, 1.7],
    [3.45, 4.45]
  ]);
  assert.equal(duckGain(spans, 1.4), 0.25);
  assert.equal(duckGain(spans, 2.6), 1);
  assert.ok(Math.abs(duckGain(spans, 1.16) - 0.625) < 1e-6);
  assert.ok(Math.abs(duckGain(spans, 1.59) - 0.625) < 1e-6);
});
