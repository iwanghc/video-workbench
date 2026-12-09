import test from 'node:test';
import assert from 'node:assert/strict';
import { insertAt, remapRanges, frameParts, sequenceMeta } from '../src/sequence.js';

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
