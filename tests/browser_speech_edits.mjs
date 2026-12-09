import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';

const video = execFileSync('python3', ['-m', 'tests.browser_media', 'speech-duck']);
const bin = execFileSync('python3', ['-c', "from server.media import binary; print(binary('ffmpeg'))"], {
  encoding: 'utf8'
}).trim();
const ff = (args) => execFileSync(bin, ['-v', 'error', ...args], { maxBuffer: 4 * 1024 * 1024 });
const wav = ff([
  '-f',
  'lavfi',
  '-i',
  'sine=frequency=4400:sample_rate=48000:d=6',
  '-ac',
  '2',
  '-c:a',
  'pcm_s16le',
  '-f',
  'wav',
  'pipe:1'
]);
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
  args: ['--no-sandbox', '--no-proxy-server']
});
const page = await browser.newPage({ viewport: { width: 1500, height: 960 }, acceptDownloads: true });
page.setDefaultTimeout(20000);
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
let analyses = 0;
page.on('request', (r) => {
  if (r.url().endsWith('/api/speech-activity')) analyses++;
});
const el = (id) => page.locator('#' + id),
  click = (id) => el(id).click();
const text = (id, v) =>
  page.waitForFunction(([i, v]) => document.getElementById(i).textContent === v, [id, v]);
async function seek(t) {
  await click('edit-playhead');
  await el('playhead-time-input').fill(String(t));
  await el('playhead-time-input').press('Enter');
}
async function exported() {
  const event = page.waitForEvent('download');
  await click('export');
  const d = await event;
  const bytes = ff([
    '-i',
    await d.path(),
    '-vn',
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
function tone(pcm, t) {
  const n = 4800,
    start = Math.round(t * 48000) - n / 2;
  let x = 0,
    y = 0;
  for (let i = 0; i < n; i++) {
    const a = (2 * Math.PI * 4400 * i) / 48000;
    x += pcm[start + i] * Math.cos(a);
    y += pcm[start + i] * Math.sin(a);
  }
  return (2 * Math.hypot(x, y)) / n;
}
try {
  await page.goto(process.env.WORKBENCH_URL || 'http://127.0.0.1:8001');
  await el('file-input').setInputFiles({ name: '讲解.mp4', mimeType: 'video/mp4', buffer: video });
  await text('total-time', '00:06.000');
  await click('music-tool');
  await el('music-file').setInputFiles({ name: '背景.wav', mimeType: 'audio/wav', buffer: wav });
  await el('music-settings').waitFor();
  await el('music-duck').check();
  await page.waitForFunction(() => document.querySelector('#duck-status').textContent.includes('25%'));
  assert.equal(analyses, 1);
  await seek(1.5);
  await click('play');
  await page.waitForFunction(
    () =>
      !document.querySelector('#music-player').paused &&
      Math.abs(document.querySelector('#music-player').volume - 0.0625) < 0.004
  );
  await click('play');
  const samples = await exported(),
    full = tone(samples, 0.4);
  assert.ok(full > 0.01);
  assert.ok(Math.abs(tone(samples, 1.5) / full - 0.25) < 0.06);
  assert.ok(Math.abs(tone(samples, 5.5) / full - 1) < 0.06);
  // A cue crossing a main-track cut removes samples from both source clips.
  await click('media-tool');
  await seek(2);
  await click('split-clip');
  await click('subtitles');
  const srt =
    '1\n00:00:01,200 --> 00:00:02,800\n删掉这一句\n\n2\n00:00:04,000 --> 00:00:05,000\n保留这一句\n';
  await el('subtitle-file').setInputFiles({
    name: '讲解.srt',
    mimeType: 'application/x-subrip',
    buffer: Buffer.from(srt)
  });
  const rows = page.locator('.subtitle-cue');
  await rows.first().getByText('试听此句').click();
  await text('current-time', '00:02.800');
  const cut = rows.first().getByText('剪掉对应视频');
  page.once('dialog', (d) => d.dismiss());
  await cut.click();
  assert.equal(await rows.count(), 2);
  page.once('dialog', (d) => d.accept());
  await cut.click();
  await text('total-time', '00:04.400');
  assert.equal(await rows.count(), 1);
  assert.equal(await rows.first().locator('[data-boundary=startFrame]').inputValue(), '00:02.400');
  const shortened = await exported();
  assert.ok(Math.abs(shortened.length / 48000 - 4.4) < 0.025);
  assert.ok(Math.abs(tone(shortened, 1.9) / full - 0.25) < 0.07);
  assert.ok(Math.abs(tone(shortened, 3.3) / full - 1) < 0.06);
  await click('undo');
  await text('total-time', '00:06.000');
  assert.equal(await rows.count(), 2);
  await click('drafts-open');
  await el('draft-name').fill('讲解工程');
  await click('draft-save');
  await text('draft-state', '草稿已保存');
  await page.reload();
  await click('drafts-open');
  await el('draft-list').getByText('恢复').click();
  await el('draft-dialog').waitFor({ state: 'hidden' });
  await click('music-tool');
  assert.ok(await el('music-duck').isChecked());
  assert.equal(analyses, 1);
  await el('music-duck').uncheck();
  const ordinary = await exported();
  assert.ok(Math.abs(tone(ordinary, 1.5) / full - 1) < 0.06);
  assert.deepEqual(errors, []);
  console.log('本机语音检测、配乐试听及实际音量、跨切点字幕剪切、后续字幕定位、撤销与草稿均通过。');
} finally {
  await browser.close();
}
