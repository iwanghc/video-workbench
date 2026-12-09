import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';

const binary = execFileSync('python3', ['-c', "from server.media import binary; print(binary('ffmpeg'))"], {
  encoding: 'utf8'
}).trim();
const ffmpeg = (args, input) =>
  execFileSync(binary, ['-v', 'error', ...args], { input, maxBuffer: 16 * 1024 * 1024 });
const fixture = (sound) =>
  execFileSync('python3', ['-m', 'tests.browser_media', sound ? 'clip-audio' : 'portrait']);
function pcm(args, input) {
  const bytes = ffmpeg(
    [...args, '-map', '0:a:0', '-ar', '48000', '-ac', '1', '-f', 'f32le', 'pipe:1'],
    input
  );
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
}
function level(samples, t) {
  const slice = samples.subarray(Math.round((t - 0.015) * 48000), Math.round((t + 0.015) * 48000));
  assert.equal(slice.length, 1440);
  return Math.sqrt(slice.reduce((sum, x) => sum + x * x, 0) / slice.length);
}
const file = fixture(true),
  reference = level(pcm(['-i', 'pipe:0'], file), 1);
function check(samples, t, gain) {
  const actual = level(samples, t) / reference;
  assert.ok(Math.abs(actual - gain) < 0.035, `声音在 ${t}s 应为 ${gain}，实际 ${actual}`);
}
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
  args: ['--no-sandbox', '--no-proxy-server']
});
const page = await browser.newPage({ viewport: { width: 1500, height: 960 }, acceptDownloads: true });
page.setDefaultTimeout(12000);
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const el = (id) => page.locator('#' + id),
  click = (id) => el(id).click();
const waitText = (id, v) =>
  page.waitForFunction(([id, v]) => document.getElementById(id).textContent === v, [id, v]);
async function field(id, v) {
  await el(id).fill(String(v));
  await el(id).press('Enter');
}
async function seek(t) {
  await click('edit-playhead');
  await field('playhead-time-input', t);
}
async function exported() {
  const result = page.waitForEvent('download');
  await click('export');
  const dl = await result;
  const data = pcm(['-i', await dl.path()]);
  await dl.delete();
  return data;
}
async function checkPlayback(t, which, expected) {
  await seek(t);
  await click('play');
  await page.waitForFunction((selector) => {
    const v = document.querySelector(selector);
    return v && !v.paused && !v.seeking;
  }, which);
  await page.waitForTimeout(120);
  const [clock, volume] = await page.locator(which).evaluate((v) => [v.currentTime, v.volume]);
  assert.ok(Math.abs(volume - expected(clock)) < 0.045, `预览 ${clock} 秒，音量 ${volume}`);
  await click('play');
}
try {
  await page.goto(process.env.WORKBENCH_URL || 'http://127.0.0.1:8001');
  await el('file-input').setInputFiles({ name: '讲解.mp4', mimeType: 'video/mp4', buffer: file });
  await waitText('total-time', '00:04.000');
  await click('media-tool');
  await el('clip-volume').scrollIntoViewIfNeeded();
  const bar = await el('clip-volume').boundingBox();
  await page.mouse.click(bar.x + bar.width / 2, bar.y + bar.height / 2);
  await waitText('volume-value', '50%');
  await field('fade-in', 2);
  await field('fade-out', 1);
  await click('mute');
  assert.equal(await el('mute').getAttribute('aria-pressed'), 'true');
  await checkPlayback(0.6, '#video', (time) => (0.5 * time) / 2);
  const single = await exported();
  for (const [t, g] of [
    [0.2, 0.05],
    [1, 0.25],
    [2.4, 0.5],
    [3.7, 0.15]
  ])
    check(single, t, g);
  await seek(1);
  await click('split-clip');
  await checkPlayback(1.05, '#sequence-stage video:not([hidden])', (time) => (0.5 * time) / 2);
  const split = await exported();
  for (const t of [0.4, 0.88, 0.98, 1.02, 1.12, 1.6, 2.1, 3.7])
    check(split, t, 0.5 * Math.min(1, t / 2, 4 - t));
  await click('clip-mute');
  assert.equal(await el('clip-mute').getAttribute('aria-pressed'), 'true');
  assert.equal(await el('clip-volume').isDisabled(), true);
  assert.match(await page.locator('.main-clip').nth(1).getAttribute('aria-label'), /静音/);
  await click('mute');
  await checkPlayback(1.25, '#sequence-stage video:not([hidden])', () => 0);
  const muted = await exported();
  check(muted, 0.6, 0.15);
  check(muted, 1.4, 0);
  check(muted, 3.5, 0);
  await click('undo');
  assert.equal(await el('clip-mute').getAttribute('aria-pressed'), 'false');
  assert.equal(await el('clip-volume').inputValue(), '50');
  await click('audio-reset');
  await waitText('volume-value', '100%');
  assert.equal(await el('fade-in').inputValue(), '0');
  await click('undo');
  await waitText('volume-value', '50%');
  await click('drafts-open');
  await el('draft-name').fill('原声草稿');
  await click('draft-save');
  await waitText('draft-state', '草稿已保存');
  await page.reload();
  await click('drafts-open');
  await el('draft-list').getByText('恢复').click();
  await el('draft-dialog').waitFor({ state: 'hidden' });
  await click('media-tool');
  await waitText('volume-value', '50%');
  assert.equal(await el('fade-out').inputValue(), '1');
  await checkPlayback(1.45, '#sequence-stage video:not([hidden])', (time) => (0.5 * time) / 2);
  // A speed boundary inside a fade divides export parts without restarting the ramp.
  for (const [id, value] of [
    ['speed-start', 1.4],
    ['speed-end', 2.0]
  ]) {
    await el(id).fill(String(value));
    await el(id).press('Tab');
  }
  await el('speed-rate').selectOption('2');
  await click('speed-apply');
  await waitText('total-time', '00:03.700');
  const retimed = await exported();
  for (const [t, g] of [
    [1.25, 0.3125],
    [1.5, 0.375],
    [1.85, 0.4625],
    [2.2, 0.5],
    [3.3, 0.2]
  ])
    check(retimed, t, g);
  await el('append-input').setInputFiles({
    name: '无音轨.mp4',
    mimeType: 'video/mp4',
    buffer: fixture(false)
  });
  await waitText('clip-name', '无音轨.mp4');
  assert.equal(await el('audio-unavailable').isVisible(), true);
  assert.equal(await el('audio-controls').isHidden(), true);
  assert.deepEqual(errors, []);
  console.log(
    '片段音量、监听与成片静音、淡变内分割和倍速、撤销及草稿恢复通过。已解码单视频与拼接 MP4 核对音量。'
  );
} finally {
  await browser.close();
}
