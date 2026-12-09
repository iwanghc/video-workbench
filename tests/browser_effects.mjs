import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';

const ffmpeg = execFileSync('python3', ['-c', "from server.media import binary; print(binary('ffmpeg'))"], {
  encoding: 'utf8'
}).trim();
const run = (args, input) =>
  execFileSync(ffmpeg, ['-v', 'error', ...args], { input, maxBuffer: 8 * 1024 * 1024 });
const source = run([
  '-f',
  'lavfi',
  '-i',
  'color=red:s=320x180:r=25:d=4',
  '-vf',
  'drawbox=160:0:160:180:blue:t=fill',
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
const png = run([
  '-f',
  'lavfi',
  '-i',
  'color=lime:s=320x180',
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
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
  args: ['--no-sandbox', '--no-proxy-server']
});
const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const el = (id) => page.locator('#' + id),
  click = (id) => el(id).click();
async function input(id, time) {
  await el(id).fill(String(time));
  await el(id).press('Enter');
}
async function seek(time) {
  await click('edit-playhead');
  await input('playhead-time-input', time);
}
async function dragArea(a, b) {
  const box = await el('overlay').boundingBox();
  await page.mouse.move(box.x + a[0] * box.width, box.y + a[1] * box.height);
  await page.mouse.down();
  await page.mouse.move(box.x + b[0] * box.width, box.y + b[1] * box.height, { steps: 8 });
  await page.mouse.up();
}
function verify(rgb, color, detail) {
  assert.equal(rgb.length, 3, detail);
  assert.ok(
    color.every((v, i) => Math.abs(v - rgb[i]) < 18),
    detail + ' ' + [...rgb] + ' expected ' + color
  );
}
const red = [255, 0, 0],
  green = [0, 255, 0],
  blue = [0, 0, 255],
  black = [0, 0, 0];
async function verifyPreview(time, color) {
  await seek(time);
  await page.waitForFunction(() =>
    [...document.querySelectorAll('#stage video')].every(
      (v) => v.hidden || !v.currentSrc || (!v.seeking && v.readyState >= 2)
    )
  );
  const data = await el('stage').screenshot();
  const rgb = run(
    ['-i', 'pipe:0', '-vf', 'scale=64:36,format=rgb24,crop=1:1:14:9', '-f', 'rawvideo', 'pipe:1'],
    data
  );
  verify(rgb, color, '预览 ' + time);
}
async function encoded() {
  const download = page.waitForEvent('download');
  await click('export');
  return run([
    '-i',
    await (await download).path(),
    '-vf',
    'format=rgb24,crop=1:1:70:45',
    '-fps_mode',
    'passthrough',
    '-f',
    'rawvideo',
    'pipe:1'
  ]);
}
const testFrame = (rgb, i, color) => verify(rgb.subarray(i * 3, i * 3 + 3), color, '导出帧 ' + i);
try {
  await page.goto(process.env.WORKBENCH_URL || 'http://127.0.0.1:8001');
  await el('file-input').setInputFiles({ name: '左右分色.mp4', mimeType: 'video/mp4', buffer: source });
  await page.waitForFunction(() => document.querySelector('#total-time').textContent === '00:04.000');
  await seek(0.4);
  await click('effects-tool');
  await click('add-zoom');
  await dragArea([0.55, 0.1], [0.95, 0.5]);
  assert.equal(await el('effect-start').inputValue(), '00:00.400');
  assert.equal(await el('effect-end').inputValue(), '00:03.400');
  await seek(0.8);
  await click('add-mask');
  await dragArea([0.12, 0.1], [0.36, 0.4]);
  await input('effect-end', 1.2);
  await click('redraw-effect');
  await dragArea([0.2, 0.24], [0.22, 0.24]);
  await click('redraw-effect');
  await page.keyboard.press('Escape');
  assert.equal(await el('cancel-region').isHidden(), true);
  await click('remove-effect');
  assert.equal(await page.locator('.effect-clip').count(), 1);
  await click('undo');
  assert.equal(await page.locator('.effect-clip').count(), 2);
  await verifyPreview(0.36, red);
  await verifyPreview(0.4, blue);
  await verifyPreview(0.8, black);
  await click('cover-tool');
  await el('cover-dialog').waitFor();
  const sample = await el('cover-preview').evaluate((c) => {
    const ctx = c.getContext('2d');
    return [70, 145].map((x) => Array.from(ctx.getImageData(x, 45, 1, 1).data).slice(0, 3));
  });
  verify(sample[0], black, '封面遮挡');
  verify(sample[1], blue, '封面取景');
  await click('cover-close');
  await verifyPreview(1.2, blue);
  await verifyPreview(3.4, red);
  // An old backend accepts extra JSON fields but would silently omit the mask.
  await page.route('**/api/export', (route) => route.fulfill({ status: 200, body: 'legacy exporter' }));
  await click('export');
  await page.waitForFunction(() =>
    document.querySelector('#processing-detail').textContent.includes('尚未支持画面效果')
  );
  await click('processing-close');
  await page.unroute('**/api/export');
  const single = await encoded();
  assert.equal(single.length, 100 * 3);
  for (const [i, c] of [
    [9, red],
    [10, blue],
    [19, blue],
    [20, black],
    [29, black],
    [30, blue],
    [84, blue],
    [85, red]
  ])
    testFrame(single, i, c);

  await click('media-tool');
  await el('image-input').setInputFiles({ name: '绿片头.png', mimeType: 'image/png', buffer: png });
  await page.getByRole('button', { name: '用作片头', exact: true }).click();
  await el('zoom-fit').click();
  const mask = page.locator('.effect-clip').filter({ hasText: '区域遮挡' });
  await mask.focus();
  await mask.press('Enter');
  assert.equal(await el('effect-start').inputValue(), '00:02.800');
  const handle = await mask.locator('[data-edge=start]').boundingBox();
  const cut = await page.locator('.cut-guide').first().boundingBox();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(cut.x + handle.width / 2 + 2, handle.y + handle.height / 2, { steps: 8 });
  await page.mouse.up();
  assert.equal(await el('effect-start').inputValue(), '00:02.000', '效果吸附到片头结束');
  await input('effect-start', 1.8);
  const seq = await encoded();
  assert.equal(seq.length, 180 * 3);
  for (const [i, c] of [
    [53, green],
    [54, black],
    [59, black],
    [60, black],
    [95, black],
    [96, blue],
    [161, blue],
    [162, red]
  ])
    testFrame(seq, i, c);
  await verifyPreview(1.8, black);
  await verifyPreview(3.2, blue);
  await click('drafts-open');
  await el('draft-name').fill('区域效果草稿');
  await click('draft-save');
  await page.waitForFunction(() => document.querySelector('#draft-state').textContent === '草稿已保存');
  await page.reload();
  await click('drafts-open');
  await el('draft-list').getByText('恢复').click();
  await el('draft-dialog').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.effect-clip').count(), 2);
  await verifyPreview(1.8, black);
  await verifyPreview(3.2, blue);
  // A 25 fps cut at 40 ms falls between two output frames in a 30 fps sequence.
  await page.reload();
  await el('file-input').setInputFiles({ name: '分帧.mp4', mimeType: 'video/mp4', buffer: source });
  await page.waitForFunction(() => document.querySelector('#total-time').textContent === '00:04.000');
  await seek(0.04);
  await click('media-tool');
  await click('split-clip');
  await seek(0.04);
  await click('effects-tool');
  await click('add-mask');
  await dragArea([0.12, 0.1], [0.36, 0.4]);
  await input('effect-end', 0.08);
  const shortMask = await encoded();
  for (const [i, c] of [
    [0, red],
    [1, black],
    [2, black],
    [3, red]
  ])
    testFrame(shortMask, i, c);
  assert.deepEqual(errors, []);
  console.log('局部放大和遮挡通过框选、调整、切点吸附、草稿恢复、封面和两种 MP4 逐帧验证。');
} finally {
  await browser.close();
}
