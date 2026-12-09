import test from 'node:test';
import { cropMusic, musicSampleRate } from '../src/music.js';
import assert from 'node:assert/strict';
import { insertAt, remapRanges, frameParts, sequenceMeta, canvasSize, fitRect } from '../src/sequence.js';

test('split and reorder keep crossing cues attached to the correct use of a repeated source', () => {
  const original = { id: 'first', asset: 'same-file', start: 10, end: 30, fit: 'contain' };
  const repeated = { ...original, id: 'second' };
  const insert = { id: 'still', asset: 'image', start: 0, end: 90, fit: 'contain' };
  const next = insertAt([original, repeated], 8, [insert]);
  const [left, still, right, repeat] = next;
  const cue = { id: 'cue', startFrame: 6, endFrame: 12, text: '跟随原画面' };
  const result = remapRanges([cue], [original, repeated], [repeat, left, still, right]);
  assert.deepEqual(
    result.map((c) => [c.startFrame, c.endFrame]),
    [
      [26, 28],
      [118, 122]
    ]
  );
  assert.notEqual(result[0].id, result[1].id);
  assert.deepEqual(cue, { id: 'cue', startFrame: 6, endFrame: 12, text: '跟随原画面' });
});

test('trim, local frame offsets, VFR and speed intervals generate the same export order', () => {
  const clips = [
    { id: 'video', asset: 'v', start: 1, end: 4, fit: 'cover' },
    { id: 'still', asset: 'i', start: 0, end: 30, fit: 'contain' }
  ];
  const meta = { width: 640, height: 360, sar: 1, frames: [0, 0.04, 0.1, 0.12, 0.2] };
  const timeline = sequenceMeta(
    clips,
    new Map([
      ['v', { meta }],
      ['i', {}]
    ]),
    meta
  );
  assert.ok(Math.abs(timeline.duration - 1.16) < 1e-9);
  const parts = frameParts(clips, { startFrame: 1, endFrame: 10 }, [{ startFrame: 2, endFrame: 5, rate: 2 }]);
  assert.deepEqual(
    parts.map((p) => [p.asset, p.startFrame, p.endFrame, p.rate]),
    [
      ['v', 2, 3, 1],
      ['v', 3, 4, 2],
      ['i', 0, 2, 2],
      ['i', 2, 7, 1]
    ]
  );
});

test('aspect versions respect display aspect, exact even sizes and clip-specific framing', () => {
  const anamorphic = { width: 1440, height: 1080, sar: 4 / 3 };
  assert.deepEqual(canvasSize(anamorphic, 'source'), { width: 1920, height: 1080 });
  assert.deepEqual(canvasSize(anamorphic, '9:16'), { width: 1080, height: 1920 });
  assert.deepEqual(canvasSize(anamorphic, '1:1'), { width: 1080, height: 1080 });
  const odd = canvasSize({ width: 1962, height: 1700, sar: 1 }, '16:9');
  assert.equal(odd.width * 9, odd.height * 16);
  assert.equal((odd.width % 2) + (odd.height % 2), 0);
  assert.deepEqual(fitRect(180, 320, 320, 180, { fit: 'contain', focusY: 1 }), {
    x: 0,
    y: 109.375,
    w: 180,
    h: 101.25
  });
  assert.ok(fitRect(320, 180, 180, 320, { fit: 'cover', focusY: 0 }).y === 0);
  const clip = { id: 'c', asset: 'v', start: 0, end: 12, fit: 'cover', focusX: 0, focusY: 0.75 };
  const pieces = frameParts([clip], { startFrame: 0, endFrame: 12 }, [
    { startFrame: 4, endFrame: 8, rate: 2 }
  ]);
  assert.deepEqual(
    pieces.map((c) => [c.focusX, c.focusY]),
    [
      [0, 0.75],
      [0, 0.75],
      [0, 0.75]
    ]
  );
});

test('inserting at an edited-time cut preserves both sides of overlapping audio fades', () => {
  const audio = { volume: 80, fadeIn: 2, fadeOut: 2 };
  const intro = { id: 'intro', asset: 'still', start: 0, end: 30, fit: 'contain' };
  const clip = { id: 'body', asset: 'v', start: 20, end: 26, fit: 'contain', audio };
  const edited = [0, 0.25, 0.5, 1, 1.5, 2, 2.5];
  const [left, inserted, right] = insertAt([clip], 3, [intro], (f) => edited[f]);
  assert.equal(inserted.audio, undefined);
  assert.deepEqual(left.audio, { ...audio, outOffset: 1.5 });
  assert.deepEqual(right.audio, { ...audio, inOffset: 1 });
  right.audio.volume = 0;
  assert.equal(left.audio.volume, 80);
  assert.deepEqual(clip.audio, audio);
});

test('trimming music preserves source position and partially elapsed fades at both edit boundaries', () => {
  const rate = musicSampleRate;
  const cue = { id: 'theme', start: rate, length: 4 * rate, sourceIn: 10,
    audio: { volume: 40, fadeIn: 1, fadeOut: 1 } };
  const outside = { ...cue, id: 'later', start: 6 * rate };
  assert.deepEqual(cropMusic([outside, cue], 1.25 * rate, 4.5 * rate), [{
    ...cue, start: 0, length: 3.25 * rate, sourceIn: 10 + rate / 4,
    audio: { ...cue.audio, inOffset: .25, outOffset: .5 }
  }]);
  assert.deepEqual(cropMusic([cue], 0, rate), []);
});

test('a plain split keeps crossing ranges editable as one item and preserves layer order', () => {
  const clip = { id: 'body', start: 0, end: 30 };
  const ranges = [
    { id: 'back', startFrame: 10, endFrame: 25 },
    { id: 'front', startFrame: 2, endFrame: 20 }
  ];
  assert.deepEqual(remapRanges(ranges, [clip], insertAt([clip], 15, [])), ranges);
});

test('extending a clip leaves ranges from its neighbor attached only to the neighbor', () => {
  const clips = [{ id: 'first', start: 0, end: 10 }, { id: 'second', start: 5, end: 15 }];
  const cue = { id: 'cue', startFrame: 10, endFrame: 17 };
  assert.deepEqual(remapRanges([cue], clips, [{ ...clips[0], end: 15 }, clips[1]]), [
    { ...cue, startFrame: 15, endFrame: 22 }
  ]);
});
