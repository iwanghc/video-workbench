import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';

const binary = (name) =>
  execFileSync('python3', ['-c', `from server.media import binary; print(binary('${name}'))`], {
    encoding: 'utf8'
  }).trim();
const ffmpeg = binary('ffmpeg'),
  ffprobe = binary('ffprobe');
const source = execFileSync(ffmpeg, [
  '-v',
  'error',
  '-f',
  'lavfi',
  '-i',
  'color=red:s=320x180:r=25:d=3',
  '-vf',
  'drawbox=x=160:y=0:w=160:h=180:color=blue:t=fill',
  '-c:v',
  'libx264',
  '-threads',
  '1',
  '-bf',
  '0',
  '-movflags',
  'frag_keyframe+empty_moov',
  '-f',
  'mp4',
  'pipe:1'
]);
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
  args: ['--no-sandbox', '--no-proxy-server']
});
const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
const field = (id) => page.locator('#' + id),
  click = (id) => field(id).click();
const waitText = (id, text) =>
  page.waitForFunction(([id, text]) => document.getElementById(id).textContent === text, [id, text]);
const seek = async (time) => {
  await click('edit-playhead');
  await field('playhead-time-input').fill(String(time));
  await field('playhead-time-input').press('Enter');
};
async function create(ratio, name) {
  await click('aspect-open');
  await field('aspect-ratio').selectOption(ratio);
  await field('aspect-name').fill(name);
  await click('aspect-create');
  await field('aspect-dialog').waitFor({ state: 'hidden' });
  await waitText('aspect-open', '画幅 · ' + ratio);
}
async function restore(name) {
  await click('drafts-open');
  const row = field('draft-list')
    .locator('.saved-item')
    .filter({ has: page.getByText(name, { exact: true }) });
  await row.getByText('恢复').click();
  await field('draft-dialog').waitFor({ state: 'hidden' });
}
async function exportFile() {
  const event = page.waitForEvent('download');
  await click('export');
  return (await event).path();
}
const pixels = (args, input) =>
  execFileSync(
    ffmpeg,
    ['-v', 'error', ...args, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'],
    { input, maxBuffer: 8 * 1024 * 1024 }
  );
async function verifyPreview(path, time, color) {
  await seek(time);
  await page.waitForFunction(() =>
    [...document.querySelectorAll('#sequence-stage video')].every(
      (v) => v.hidden || (!v.seeking && v.readyState >= 2)
    )
  );
  const shot = await field('stage').screenshot();
  const preview = pixels(['-i', 'pipe:0', '-vf', 'scale=180:320'], shot);
  const encoded = pixels(['-ss', String(time), '-i', path]);
  assert.equal(encoded.length, 180 * 320 * 3);
  const pos = (180 * 100 + 90) * 3;
  for (let i = 0; i < 3; i++)
    assert.ok(Math.abs(encoded[pos + i] - color[i]) < 14, 'encoded crop at ' + time);
  const mean = encoded.reduce((sum, v, i) => sum + Math.abs(v - preview[i]), 0) / encoded.length;
  assert.ok(mean < 7, `preview differs at ${time}s by ${mean}`);
  return encoded;
}
try {
  await page.goto(process.env.WORKBENCH_URL || 'http://127.0.0.1:8001');
  await field('file-input').setInputFiles({ name: '演示.mp4', mimeType: 'video/mp4', buffer: source });
  await waitText('total-time', '00:03.000');
  await click('media-tool');
  const png = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 320;
    c.height = 180;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#00ff00';
    ctx.fillRect(0, 0, 320, 180);
    return c.toDataURL().split(',')[1];
  });
  await field('image-input').setInputFiles({
    name: '片头.png',
    mimeType: 'image/png',
    buffer: Buffer.from(png, 'base64')
  });
  await page.getByRole('button', { name: '用作片头', exact: true }).click();
  await waitText('total-time', '00:05.000');
  await seek(2);
  await click('timeline-add');
  await field('text-content').fill('演示标题');
  await field('text-content').press('Tab');
  const y = page.locator('[data-prop="y"]');
  await y.fill('35');
  await y.press('Tab');
  await click('subtitles');
  await field('subtitle-file').setInputFiles({
    name: '配音.srt',
    mimeType: 'text/plain',
    buffer: Buffer.from('1\n00:00:03,000 --> 00:00:04,000\n测试字幕\n')
  });
  await page.locator('.subtitle-cue').first().waitFor();
  await create('9:16', '手机演示');
  await waitText('resolution', '180 × 320');
  assert.equal(await field('clip-fit').inputValue(), 'cover');
  const box = await field('overlay').boundingBox();
  const cx = box.x + box.width * 0.58,
    cy = box.y + box.height * 0.48;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx - 90, cy, { steps: 8 });
  await page.mouse.up();
  assert.ok(Number(await field('framing-position').inputValue()) > 50);
  await click('undo');
  assert.equal(Number(await field('framing-position').inputValue()), 50);
  await click('redo');
  assert.ok(Number(await field('framing-position').inputValue()) > 50);
  await field('framing-position').focus();
  await field('framing-position').press('End');
  assert.equal(await field('framing-position').inputValue(), '100');
  await field('framing-position').blur();
  const path = await exportFile();
  const stream = JSON.parse(
    execFileSync(ffprobe, [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height,nb_frames',
      '-of',
      'json',
      path
    ])
  ).streams[0];
  assert.deepEqual([stream.width, stream.height, Number(stream.nb_frames)], [180, 320, 150]);
  const intro = await verifyPreview(path, 0.2, [0, 0, 0]);
  assert.ok(intro[(180 * 160 + 90) * 3 + 1] > 240);
  const body = await verifyPreview(path, 3.4, [0, 0, 255]);
  const bright = (y1, y2) => {
    let n = 0;
    for (let i = y1 * 180 * 3; i < y2 * 180 * 3; i += 3) if (body[i] > 180 && body[i + 1] > 180) n++;
    return n;
  };
  assert.ok(bright(0, 135) > 40 && bright(180, 320) > 40, 'title and subtitle in separate regions');
  // Switching the second clip's fit must not touch other clips or alter duration.
  await field('clip-fit').selectOption('contain');
  assert.equal(await field('clip-framing').isHidden(), true);
  await click('undo');
  assert.equal(await field('framing-position').inputValue(), '100');
  await waitText('total-time', '00:05.000');
  await page.waitForFunction(() => document.querySelector('#draft-state').textContent === '草稿已保存');
  await page.reload();
  await restore('手机演示');
  await waitText('resolution', '180 × 320');
  assert.equal(await field('framing-position').inputValue(), '100');
  await restore('演示');
  await waitText('resolution', '320 × 180');
  await waitText('aspect-open', '画幅版本');
  await create('1:1', '方形演示');
  await waitText('resolution', '180 × 180');
  await create('16:9', '横屏演示');
  await waitText('resolution', '320 × 180');
  const portraitImage = await page.evaluate(() => {
    const image = document.createElement('canvas');
    image.width = 90;
    image.height = 160;
    const ctx = image.getContext('2d');
    ctx.fillStyle = 'red';
    ctx.fillRect(0, 0, 90, 80);
    ctx.fillStyle = 'lime';
    ctx.fillRect(0, 80, 90, 80);
    return image.toDataURL().split(',')[1];
  });
  await field('image-input').setInputFiles({
    name: '上下分色.png',
    mimeType: 'image/png',
    buffer: Buffer.from(portraitImage, 'base64')
  });
  await field('asset-list')
    .locator('article')
    .filter({ hasText: '上下分色.png' })
    .getByText('用作片头')
    .click();
  await field('clip-fit').selectOption('cover');
  await waitText('framing-axis', '垂直取景');
  await field('framing-position').focus();
  await field('framing-position').press('End');
  await field('framing-position').blur();
  const landscape = await exportFile();
  const rgb = pixels(['-ss', '0.2', '-i', landscape, '-vf', 'scale=1:1']);
  assert.ok(rgb[0] < 10 && rgb[1] > 240 && rgb[2] < 10, 'vertical crop of a portrait intro');
  await click('cover-tool');
  await click('cover-frame');
  await page.waitForFunction(() => {
    const canvas = document.querySelector('#cover-preview');
    return canvas.width === 320 && canvas.getContext('2d').getImageData(160, 90, 1, 1).data[1] > 240;
  });
  await click('cover-close');
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    assert.ok(await field('aspect-open').evaluate((b) => b.getBoundingClientRect().right <= innerWidth));
    await click('aspect-open');
    await field('aspect-create').waitFor();
    assert.ok(await field('aspect-dialog').evaluate((d) => d.scrollWidth <= d.clientWidth + 1));
    await click('aspect-cancel');
  }
  assert.deepEqual(errors, []);
  console.log('三种画幅、独立草稿、逐段取景、撤销和恢复均通过；已解码对比竖版片头、标题和字幕。');
} finally {
  await browser.close();
}
