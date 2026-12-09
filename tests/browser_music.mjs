import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
const bin = execFileSync('python3', ['-c', "from server.media import binary; print(binary('ffmpeg'))"], {
  encoding: 'utf8'
}).trim();
const ff = (args, input) =>
  execFileSync(bin, ['-v', 'error', ...args], { input, maxBuffer: 8 * 1024 * 1024 });
const video = execFileSync('python3', ['-m', 'tests.browser_media', 'clip-audio']);
const rate = 48000;
function wav() {
  const samples = 4 * rate,
    data = Buffer.alloc(44 + samples * 4);
  data.write('RIFF', 0);
  data.writeUInt32LE(data.length - 8, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(2, 22);
  data.writeUInt32LE(rate, 24);
  data.writeUInt32LE(4 * rate, 28);
  data.writeUInt16LE(4, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36);
  data.writeUInt32LE(samples * 4, 40);
  for (let i = 0; i < samples; i++) {
    const v = Math.round(4000 * Math.sin((2 * Math.PI * (i < 1.5 * rate ? 880 : 1320) * i) / rate));
    data.writeInt16LE(v, 44 + i * 4);
    data.writeInt16LE(v, 46 + i * 4);
  }
  return data;
}
function tone(pcm, t, hz) {
  let re = 0,
    im = 0;
  const count = 2400,
    first = Math.round(t * rate) - count / 2;
  assert.ok(first >= 0 && first + count <= pcm.length);
  for (let i = 0; i < count; i++) {
    const phase = (2 * Math.PI * hz * i) / rate;
    re += pcm[first + i] * Math.cos(phase);
    im += pcm[first + i] * Math.sin(phase);
  }
  return (2 * Math.hypot(re, im)) / count;
}
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
  args: ['--no-sandbox', '--no-proxy-server']
});
const page = await browser.newPage({ viewport: { width: 1500, height: 960 }, acceptDownloads: true });
page.setDefaultTimeout(12000);
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
const el = (id) => page.locator('#' + id),
  click = (id) => el(id).click();
async function input(id, v) {
  await el(id).fill(String(v));
  await el(id).press('Enter');
}
async function seek(t) {
  await click('edit-playhead');
  await input('playhead-time-input', t);
}
async function total(s) {
  await page.waitForFunction((s) => document.querySelector('#total-time').textContent === s, s);
}
async function exportAudio() {
  const event = page.waitForEvent('download');
  await click('export');
  const d = await event;
  const path = await d.path();
  const bytes = ff([
    '-i',
    path,
    '-map',
    '0:a:0',
    '-af',
    'pan=mono|c0=c0',
    '-ar',
    '48000',
    '-f',
    'f32le',
    'pipe:1'
  ]);
  await d.delete();
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
}
try {
  await page.goto(process.env.WORKBENCH_URL || 'http://127.0.0.1:8001');
  await el('file-input').setInputFiles({ name: '讲解.mp4', mimeType: 'video/mp4', buffer: video });
  await total('00:04.000');
  await seek(0.4);
  await click('music-tool');
  await el('music-file').setInputFiles({ name: '配乐.wav', mimeType: 'audio/wav', buffer: wav() });
  await el('music-name').waitFor();
  assert.equal(await el('music-start').inputValue(), '0.4');
  assert.equal(await el('music-length').inputValue(), '3.6');
  assert.equal(await el('music-volume').inputValue(), '25');
  await input('music-length', 2);
  await input('music-in', 0.5);
  await input('music-fade-in', 0.4);
  await el('music-volume').scrollIntoViewIfNeeded();
  const slider = await el('music-volume').boundingBox();
  await page.mouse.click(slider.x + slider.width / 2, slider.y + slider.height / 2);
  assert.equal(await el('music-volume').inputValue(), '50');
  await seek(0.8);
  await click('play');
  await page.waitForFunction(() => {
    const a = document.querySelector('#music-player');
    return !a.paused && a.currentTime > 1;
  });
  const drift = await page.evaluate(() =>
    Math.abs(
      document.querySelector('#music-player').currentTime - document.querySelector('#video').currentTime - 0.1
    )
  );
  assert.ok(drift < 0.12, '音乐试听与视频的时间差 ' + drift);
  await click('play');
  assert.ok(await el('music-player').evaluate((a) => a.paused));
  await click('mute');
  const single = await exportAudio();
  const full = tone(single, 1, 880);
  assert.ok(Math.abs(full - (4000 / 32768) * 0.5) < 0.012);
  assert.ok(Math.abs(tone(single, 0.6, 880) / full - 0.5) < 0.06);
  assert.ok(tone(single, 0.2, 880) < 0.001 && tone(single, 2.6, 1320) < 0.001);
  assert.ok(tone(single, 1.65, 1320) > full * 0.93 && tone(single, 1.65, 440) > 0.055);
  await click('music-mute');
  const muted = await exportAudio();
  assert.ok(tone(muted, 1, 880) < 0.001 && tone(muted, 1, 440) > 0.055);
  await click('undo');
  await seek(3);
  await el('music-library').getByRole('button', { name: '加入配乐轨' }).click();
  assert.equal(await page.locator('.music-clip').count(), 2);
  await input('music-start', 1);
  assert.equal(await el('music-start').inputValue(), '3'); // no overlap
  await click('music-remove');
  await click('undo');
  assert.equal(await page.locator('.music-clip').count(), 2);
  await click('drafts-open');
  await el('draft-name').fill('配乐工程');
  await click('draft-save');
  await page.waitForFunction(() => document.querySelector('#draft-state').textContent === '草稿已保存');
  await page.reload();
  await click('drafts-open');
  await el('draft-list').getByText('恢复').click();
  await page.waitForFunction(
    () =>
      !document.querySelector('#draft-dialog').open || document.querySelector('#draft-feedback').textContent
  );
  assert.equal(await el('draft-feedback').textContent(), '');
  assert.equal(await page.locator('.music-clip').count(), 2);
  await click('media-tool');
  const png = ff([
    '-f',
    'lavfi',
    '-i',
    'color=red:s=320x180',
    '-frames:v',
    '1',
    '-c:v',
    'png',
    '-threads',
    '1',
    '-f',
    'image2pipe',
    'pipe:1'
  ]);
  await el('image-input').setInputFiles({ name: '片头.png', mimeType: 'image/png', buffer: png });
  await page.getByRole('button', { name: '用作片头', exact: true }).click();
  await total('00:06.000');
  await seek(1.5);
  await click('play');
  await page.waitForFunction(() => !document.querySelector('#music-player').paused);
  await page.waitForFunction(
    () =>
      !document.querySelector('#sequence-stage video:not([hidden])')?.paused &&
      document.querySelector('#sequence-stage img').hidden &&
      !document.querySelector('#music-player').paused
  );
  await click('play');
  const seq = await exportAudio();
  assert.ok(tone(seq, 1, 880) > full * 0.93 && tone(seq, 1, 440) < 0.001);
  assert.ok(tone(seq, 2.2, 1320) > full * 0.93 && tone(seq, 2.2, 440) > 0.055);
  assert.ok(tone(seq, 3.6, 880) > 0.02);
  const firstCue = page.locator('.music-clip').first(),
    handle = await firstCue.locator('[data-edge=end]').boundingBox();
  const box = await firstCue.boundingBox(),
    scale = box.width / 2;
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2 - 0.4 * scale + 2, handle.y + handle.height / 2, {
    steps: 6
  });
  assert.match(await el('snap-guide').innerText(), /第 2 段起点/);
  await page.mouse.up();
  assert.equal(await el('music-length').inputValue(), '1.6');
  await click('undo');
  assert.equal(await el('music-length').inputValue(), '2');
  for (const [id, value] of [
    ['speed-start', 0],
    ['speed-end', 2]
  ]) {
    await el(id).fill(String(value));
    await el(id).press('Tab');
  }
  await el('speed-rate').selectOption('2');
  await click('speed-apply');
  await total('00:05.000');
  const fast = await exportAudio();
  assert.ok(tone(fast, 0.85, 880) > full * 0.93 && tone(fast, 0.85, 440) < 0.001);
  assert.ok(tone(fast, 1.65, 1320) > full * 0.93 && tone(fast, 1.65, 440) > 0.055);
  await click('undo');
  await total('00:06.000');
  await el('trim-start').fill('1');
  await el('trim-start').press('Tab');
  await el('trim-end').fill('3');
  await el('trim-end').press('Tab');
  const trimmed = await exportAudio();
  assert.ok(tone(trimmed, 0.15, 880) > full * 0.93 && tone(trimmed, 0.7, 1320) > full * 0.93);
  assert.deepEqual(errors, []);
  console.log('配乐独立定位、素材入点、音量淡变、预览同步、静音、草稿、图片片头及裁剪导出的双声源均已验证。');
} finally {
  await browser.close();
}
