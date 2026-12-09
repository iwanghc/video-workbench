import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
  args: ['--no-sandbox', '--no-proxy-server']
});
const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, hasTouch: true });
page.setDefaultTimeout(12000);
const el = (id) => page.locator('#' + id);
const click = (id) => el(id).click();
const duration = (time) =>
  page.waitForFunction((t) => document.querySelector('#total-time').textContent === t, time);
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
const buffer = execFileSync('python3', ['-m', 'tests.browser_media', 'clip-audio']);
const video = (name) => ({ name, buffer, mimeType: 'video/mp4' });
const open = (files) => el('file-input').setInputFiles(files);
const clips = page.locator('.main-clip');
const cues = page.locator('.subtitle-cue');
const next = [video('新片 A.mp4'), video('新片 B.mp4')];
const underPointer = (locator) =>
  locator.evaluate((node) => {
    const { left, top, width, height } = node.getBoundingClientRect();
    return node.contains(document.elementFromPoint(left + width / 2, top + height / 2));
  });
try {
  await page.goto(process.env.WORKBENCH_URL || 'http://127.0.0.1:8001');
  await open(video('讲解.mp4'));
  await duration('00:04.000');
  await click('subtitles');
  await el('subtitle-file').setInputFiles({
    name: '台词.srt',
    mimeType: 'text/plain',
    buffer: Buffer.from('1\n00:00:00,800 --> 00:00:03,200\n一条连续字幕\n')
  });
  await cues.waitFor();
  await click('media-tool');
  await click('edit-playhead');
  await el('playhead-time-input').fill('2');
  await el('playhead-time-input').press('Enter');
  await click('split-clip');
  assert.equal(await clips.count(), 2);
  await click('subtitles');
  assert.equal(await cues.count(), 1);
  const download = page.waitForEvent('download');
  await click('subtitle-download');
  const srt = await readFile(await (await download).path(), 'utf8');
  assert.equal(srt.match(/-->/g).length, 1);
  assert.match(srt, /00:00:00,800 --> 00:00:03,200/);

  await open(next);
  await click('replace-cancel');
  await duration('00:04.000');
  await open([next[0], { ...next[1], buffer: Buffer.from('invalid MP4') }]);
  await click('replace-confirm');
  await page.locator('#toast.error').waitFor();
  await duration('00:04.000');
  assert.equal(await cues.count(), 1);
  assert.deepEqual(await clips.evaluateAll((nodes) => nodes.map((c) => c.title)), ['讲解.mp4', '讲解.mp4']);

  await open(next);
  await click('replace-confirm');
  await duration('00:08.000');
  assert.deepEqual(
    await clips.evaluateAll((nodes) => nodes.map((c) => c.title)),
    next.map((file) => file.name)
  );
  assert.equal(await cues.count(), 0);
  assert.ok(await el('undo').isDisabled());
  await el('append-input').setInputFiles(next[0]);
  await duration('00:12.000');
  assert.equal(await clips.count(), 3);

  await page.setViewportSize({ width: 896, height: 414 });
  await page.mouse.move(890, 80);
  await page.mouse.wheel(0, 650);
  await page.waitForFunction(
    () => document.querySelector('#ruler').getBoundingClientRect().bottom <= innerHeight
  );
  assert.ok(await underPointer(el('ruler')));
  await page.setViewportSize({ width: 390, height: 844 });
  await el('music-tool').tap();
  assert.ok(await underPointer(el('music-import')));
  await el('effects-tool').tap();
  assert.ok(await underPointer(el('add-mask')));
  await el('add-mask').tap();
  assert.ok(await underPointer(el('overlay')));
  const { x, y, width, height } = await el('overlay').boundingBox();
  const touch = await page.context().newCDPSession(page);
  for (const [type, fraction] of [
    ['touchStart', 0.2],
    ['touchMove', 0.55],
    ['touchEnd', null]
  ]) {
    await touch.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: fraction ? [{ x: x + fraction * width, y: y + fraction * height }] : []
    });
  }
  assert.equal(await page.locator('.effect-clip').count(), 1);
  await el('media-tool').tap();
  assert.ok(await underPointer(el('insert-video')));
  // Keep the track headers level with their lanes after scrolling in both axes.
  await el('timeline-scroll').evaluate((scroller) => {
    scroller.scrollLeft = scroller.scrollWidth;
    scroller.scrollTop = scroller.scrollHeight;
  });
  await page.waitForFunction(() => {
    const offset = document.querySelector('#timeline-scroll').scrollTop;
    return (
      offset > 0 &&
      parseFloat(document.querySelector('.track-labels').style.getPropertyValue('--track-scroll')) === -offset
    );
  });
  for (const id of ['transition-track', 'effect-track']) {
    const lane = await el(id).boundingBox(),
      label = await el(id + '-label').boundingBox();
    assert.ok(Math.abs(lane.y - label.y) <= 1, id + ' label position');
    assert.equal(lane.height, label.height);
  }
  assert.deepEqual(errors, []);
  console.log('连续字幕导出、多选替换事务、矮窗口时间轴及手机触屏面板与画面绘制通过。');
} finally {
  await browser.close();
}
