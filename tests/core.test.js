import test from 'node:test';
import assert from 'node:assert/strict';
import { nearestFrame, displayedFrame, timeLabel, parseTime, visible, newCaption, copyCaption, moveCaption, arrangeTracks, History, trimBoundary, clipCaptionRange, timelineScale, timelineScrollTarget } from '../src/core.js';

const cfr = { frames: Array.from({ length: 361 }, (_, i) => i / 30), frameCount: 360, duration: 12, width: 1920, height: 1080 };
const vfr = { frames: [0, .04, .12, .15, .25, .29], frameCount: 5, duration: .29, width: 640, height: 360 };

test('video trim boundaries stay inside the source and preserve at least one actual frame', () => {
  assert.deepEqual(trimBoundary({startFrame:2,endFrame:5},'start',9,10),{startFrame:4,endFrame:5});
  assert.deepEqual(trimBoundary({startFrame:2,endFrame:5},'end',0,10),{startFrame:2,endFrame:3});
  assert.deepEqual(trimBoundary({startFrame:2,endFrame:5},'end',20,10),{startFrame:2,endFrame:10});
  const caption={id:'a',text:'保留',startFrame:0,endFrame:4};
  assert.deepEqual(clipCaptionRange(caption,{startFrame:2,endFrame:3}),{...caption,startFrame:2,endFrame:3});
  assert.equal(clipCaptionRange(caption,{startFrame:4,endFrame:5}),null);
  assert.equal(caption.startFrame,0);
});

test('long timelines retain a useful default scale and follow the playhead near viewport edges', () => {
  const meta={duration:600,minFrameDuration:.04};
  const scale=timelineScale(meta,900,0);
  assert.equal(scale,72);assert.ok(scale*meta.duration>900*40);
  assert.ok(timelineScale(meta,900,100)*meta.minFrameDuration>=6);
  assert.ok(timelineScale(meta,900,0,true)*meta.duration<=900);
  assert.equal(timelineScrollTarget(400,0,900,43200),0);
  assert.ok(timelineScrollTarget(850,0,900,43200)>0);
  assert.equal(timelineScrollTarget(0,200,900,43200),0);
  assert.equal(timelineScrollTarget(43200,42300,900,43200),42300);
});

test('actual VFR timestamps govern adjacent-frame positioning and nearest-boundary snapping', () => {
  assert.equal(displayedFrame(vfr.frames, .10), 1);
  assert.equal(displayedFrame(vfr.frames, .12), 2);
  assert.equal(nearestFrame(vfr.frames, .10), 2);
  assert.equal(nearestFrame(vfr.frames, .135), 2);
  assert.equal(nearestFrame(vfr.frames, -.2), 0);
  assert.equal(nearestFrame(vfr.frames, .5), 5);
});

test('default caption spans three seconds and truncates at the last frame', () => {
  const c = newCaption(cfr, 300, 'a');
  assert.equal(c.startFrame, 300); assert.equal(c.endFrame, 360);
  assert.equal(c.color, '#ffffff'); assert.equal(c.strokeColor, '#000000');
  assert.equal(newCaption(cfr, 360), null);
  assert.equal(newCaption(vfr, 4, 'last').endFrame, 5);
});

test('captions can be created and copied over HTTP without crypto.randomUUID', () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const getRandomValues = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { getRandomValues } });
  try {
    const original = newCaption(cfr, 0);
    const second = newCaption(cfr, 0);
    const copy = copyCaption(original, cfr, 30).caption;
    assert.equal(new Set([original.id, second.id, copy.id]).size, 3);
    assert.equal(copy.startFrame, 30);
    assert.equal(newCaption(cfr, cfr.frameCount), null);
  } finally {
    Object.defineProperty(globalThis, 'crypto', descriptor);
  }
});

test('adjacent subtitles switch on the exact boundary and hide at video end', () => {
  const a = { startFrame: 0, endFrame: 2 }, b = { startFrame: 2, endFrame: 5 };
  assert.equal(visible(a, 2), false); assert.equal(visible(b, 2), true);
  assert.equal(visible(b, 5), false);
});

test('copy at the target frame retains all styles and is independent', () => {
  const original = { ...newCaption(cfr, 0, 'a'), text: '你好\nHello!', rotation: 45, color: '#ffcc11', opacity: 55 };
  const { caption, shortened } = copyCaption(original, cfr, 150, 'b');
  assert.equal(caption.startFrame, 150); assert.equal(caption.endFrame, 240);
  assert.equal(caption.rotation, 45); assert.equal(caption.color, '#ffcc11'); assert.equal(caption.opacity, 55);
  assert.equal(shortened, false);
  caption.text = 'changed'; assert.equal(original.text, '你好\nHello!');
  assert.equal(copyCaption(original, cfr, 330, 'c').shortened, true);
  assert.equal(copyCaption(original, cfr, 330, 'c').caption.endFrame, 360);
  assert.equal(copyCaption(original, cfr, 360), null);
});

test('moving a CFR caption retains duration and stays in bounds', () => {
  const c = newCaption(cfr, 0, 'a');
  assert.deepEqual(moveCaption(c, cfr, 150), { startFrame: 150, endFrame: 240 });
  assert.deepEqual(moveCaption(c, cfr, 350), { startFrame: 270, endFrame: 360 });
  assert.deepEqual(moveCaption(c, cfr, -10), { startFrame: 0, endFrame: 90 });
});

test('overlaps occupy different rows while touching intervals share a row', () => {
  const { rows, count } = arrangeTracks([{ id:'a',startFrame:0,endFrame:4 },{ id:'b',startFrame:2,endFrame:6 },{ id:'c',startFrame:4,endFrame:5 }]);
  assert.notEqual(rows.get('a'), rows.get('b')); assert.equal(rows.get('a'), rows.get('c')); assert.equal(count, 2);
});

test('invalid times are rejected, minute timestamps round-trip, and milliseconds carry', () => {
  assert.equal(parseTime('01:12.025'), 72.025); assert.equal(parseTime('10.1'), 10.1);
  for (const raw of ['', '-1', '01:60', 'a', '1:3.4x']) assert.ok(Number.isNaN(parseTime(raw)));
  assert.equal(timeLabel(59.9999), '01:00.000');
  assert.equal(timeLabel(3661.125), '61:01.125');
});

test('undo/redo restore independent snapshots and a new edit clears redo', () => {
  const h = new History(), before = { captions: [], selected: null }, after = { captions: [{ text: 'a' }], selected: 'a' };
  h.push(before, after); after.captions[0].text = 'b';
  assert.deepEqual(h.undo(after), before);
  assert.equal(h.redo(before).captions[0].text, 'b');
  h.undo(after); h.push(before, { captions: [{ text:'new' }], selected:'new' }); assert.equal(h.future.length, 0);
  h.reset(); assert.equal(h.past.length, 0);
});

test('segment speed replacement splits, merges and restores rates without overlapping', async () => {
  const {setSpeed,speedAt}=await import('../src/core.js');
  let speeds=setSpeed([],{startFrame:10,endFrame:80},2);
  speeds=setSpeed(speeds,{startFrame:30,endFrame:50},.5);
  assert.deepEqual(speeds,[{startFrame:10,endFrame:30,rate:2},{startFrame:30,endFrame:50,rate:.5},{startFrame:50,endFrame:80,rate:2}]);
  assert.equal(speedAt(speeds,29),2);assert.equal(speedAt(speeds,30),.5);assert.equal(speedAt(speeds,80),1);
  speeds=setSpeed(speeds,{startFrame:30,endFrame:50},2);
  assert.deepEqual(speeds,[{startFrame:10,endFrame:80,rate:2}]);
  assert.deepEqual(setSpeed(speeds,{startFrame:0,endFrame:100},1),[]);
});

test('edited VFR clock integrates all five speeds while retaining source frame identities', async () => {
  const {retimeMeta,nearestFrame}=await import('../src/core.js');
  const meta={frames:[.055,.095,.175,.215,.335,.535],frameCount:5,duration:.535};
  const mapped=retimeMeta(meta,[{startFrame:0,endFrame:1,rate:.5},{startFrame:2,endFrame:3,rate:2},{startFrame:3,endFrame:4,rate:4},{startFrame:4,endFrame:5,rate:8}]);
  const expected=[.055,.135,.215,.235,.265,.290];
  mapped.frames.forEach((value,i)=>assert.ok(Math.abs(value-expected[i])<1e-9));
  assert.equal(nearestFrame(mapped.frames,.265),4);
  assert.deepEqual(meta.frames,[.055,.095,.175,.215,.335,.535]);
});

test('SRT and VTT imports validate complete cue files and preserve Chinese multiline text', async () => {
  const {parseSubtitles}=await import('../src/core.js');
  assert.deepEqual(parseSubtitles('\uFEFF1\r\n00:00:01,200 --> 00:00:03,400\r\n你好\r\nHello\r\n\r\n2\r\n00:01:00,000 --> 00:01:01,000\r\n第二条'),[{start:1.2,end:3.4,text:'你好\nHello'},{start:60,end:61,text:'第二条'}]);
  assert.deepEqual(parseSubtitles('WEBVTT\n\nNOTE comment\nignored\n\ncue-one\n00:01.000 --> 00:02.500 align:center\n<b>字幕</b> &amp; Text'),[{start:1,end:2.5,text:'字幕 & Text'}]);
  for(const text of ['坏文件','1\n00:00:03,000 --> 00:00:01,000\n文本','1\n00:61:00,000 --> 00:62:00,000\n文本','WEBVTT']) assert.throws(()=>parseSubtitles(text));
});

test('sidecar captions use trimmed edited time, preserve text and exclude titles', async () => {
  const { subtitleFile, parseSubtitles } = await import('../src/core.js');
  const frames = [0, .1, .13, .5, .8, 1.3];
  const trim = { startFrame: 1, endFrame: 4 };
  const cues = [{ kind: 'subtitle', startFrame: 3, endFrame: 5, text: '第三行' },
    { kind: 'subtitle', startFrame: 0, endFrame: 2, text: '<演示> &\n说明' },
    { startFrame: 1, endFrame: 4, text: '普通标题' }];
  for (const ext of ['srt','vtt']) {
    assert.deepEqual(parseSubtitles(subtitleFile(cues, frames, trim, ext)), [
      { start: 0, end: .03, text: '<演示> &\n说明' }, { start: .4, end: .7, text: '第三行' }
    ]);
  }
});
