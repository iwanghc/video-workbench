import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';

const bin = execFileSync('python3', ['-c', "from server.media import binary; print(binary('ffmpeg'))"], {
  encoding: 'utf8'
}).trim();
const ff = (args, input) =>
  execFileSync(bin, ['-v', 'error', ...args], { input, maxBuffer: 24 * 1024 * 1024 });
const video = execFileSync('python3', ['-m', 'tests.browser_media', 'clip-audio']);
const still = ff([
  '-f',
  'lavfi',
  '-i',
  'color=red:s=320x180',
  '-frames:v',
  '1',
  '-threads',
  '1',
  '-c:v',
  'png',
  '-f',
  'image2pipe',
  'pipe:1'
]);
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
const change = async (id, v) => {
  await el(id).fill(String(v));
  await el(id).press('Tab');
};
const waitText = (id, val) =>
  page.waitForFunction(([i, v]) => document.getElementById(i).textContent === v, [id, val]);
async function seek(t) {
  await click('edit-playhead');
  await el('playhead-time-input').fill(String(t));
  await el('playhead-time-input').press('Enter');
}
function similar(actual, expected) {
  assert.ok(
    [...actual].every((v, i) => Math.abs(v - expected[i]) < 14),
    `颜色 ${actual}，预期 ${expected}`
  );
}
async function scene() {
  const data = await el('main-viewport').screenshot();
  return [...ff(['-i', 'pipe:0', '-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], data)];
}
async function rendered() {
  const download = page.waitForEvent('download');
  await click('export');
  const d = await download;
  const bytes = ff([
    '-i',
    await d.path(),
    '-an',
    '-vf',
    'scale=1:1',
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgb24',
    'pipe:1'
  ]);
  await d.delete();
  return { count: bytes.length / 3, at: (n) => [...bytes.subarray(3 * n, 3 * n + 3)] };
}
try {
  await page.goto(process.env.WORKBENCH_URL || 'http://127.0.0.1:8001');
  await el('file-input').setInputFiles({ name: '蓝色视频.mp4', mimeType: 'video/mp4', buffer: video });
  await waitText('total-time', '00:04.000');
  await click('media-tool');
  await el('image-input').setInputFiles({ name: '红色片头.png', mimeType: 'image/png', buffer: still });
  await page.getByRole('button', { name: '用作片头', exact: true }).click();
  await waitText('total-time', '00:06.000');
  const cuts = page.locator('.junction-button');
  await cuts.first().click();
  await el('cut-kind').selectOption('black');
  await change('cut-duration', 1);
  await seek(2);
  similar(await scene(), [0, 0, 0]);
  let out = await rendered();
  assert.equal(out.count, 180);
  similar(out.at(60), [0, 0, 0]);
  similar(out.at(52), [136, 0, 0]);
  similar(out.at(68), [0, 0, 136]);
  await el('cut-kind').selectOption('dissolve');
  await seek(2);
  similar(await scene(), [127, 0, 127]);
  await click('cover-tool');
  await el('cover-preview').waitFor();
  await page.waitForFunction(() => {
    const c = document.querySelector('#cover-preview');
    const rgb = c.getContext('2d').getImageData(c.width / 2, c.height / 2, 1, 1).data;
    return rgb[0] > 90 && rgb[2] > 90;
  });
  await click('cover-close');
  await click('drafts-open');
  await el('draft-name').fill('转场工程');
  await click('draft-save');
  await waitText('draft-state', '草稿已保存');
  await page.reload();
  await click('drafts-open');
  await el('draft-list').getByText('恢复').click();
  await el('draft-dialog').waitFor({ state: 'hidden' });
  assert.equal(await cuts.first().textContent(), '交叉溶解');
  out = await rendered();
  assert.equal(out.count, 180);
  similar(out.at(52), [195, 0, 60]);
  similar(out.at(60), [127, 0, 127]);
  similar(out.at(68), [60, 0, 195]);
  await change('trim-start', 2.2);
  out = await rendered();
  similar(out.at(0), [76, 0, 178]);
  await click('trim-reset');
  await seek(1);
  await click('media-tool');
  await click('split-clip');
  assert.equal(await cuts.count(), 2);
  assert.equal(await cuts.last().innerText(), '交叉溶解');
  await cuts.last().click();
  await el('cut-kind').selectOption('');
  assert.equal(await cuts.last().innerText(), '＋');
  await click('undo');
  assert.equal(await cuts.last().innerText(), '交叉溶解');
  await click('move-earlier');
  assert.equal(await page.locator('.junction-button.applied').count(), 0);
  await click('undo');
  assert.equal(await page.locator('.junction-button.applied').count(), 1);
  assert.deepEqual(errors, []);
  console.log('两种切点转场、缩略轨操作、切点中间裁剪、拆分换序、草稿、撤销、封面和成片逐帧颜色均通过。');
} finally {
  await browser.close();
}
