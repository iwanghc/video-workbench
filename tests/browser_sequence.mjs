import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const fixture = (name) => execFileSync('python3', ['-m', 'tests.browser_media', name]);
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
  args: ['--no-sandbox', '--no-proxy-server']
});
const page = await browser.newPage({ viewport: { width: 1600, height: 960 }, acceptDownloads: true });
page.setDefaultTimeout(12000);
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const click = (id) => page.locator('#' + id).click();
const duration = async (value) =>
  page.waitForFunction((t) => document.querySelector('#total-time').textContent === t, value);
const download = async (action) => {
  const got = page.waitForEvent('download');
  await action();
  const file = await got;
  const data = await readFile(await file.path());
  await file.delete();
  return data;
};
async function verifyExport(seconds) {
  const bytes = await download(() => click('export'));
  const meta = JSON.parse(
    execFileSync('python3', ['-m', 'tests.browser_media', 'inspect'], { input: bytes })
  );
  assert.equal(meta.frameCount, 30 * seconds);
  assert.ok(Math.abs(meta.duration - seconds) < 0.001);
  return bytes;
}
async function seek(time) {
  const width = await page.locator('#video-track').evaluate((el) => parseFloat(el.style.width));
  const total = await page.locator('#total-time').textContent();
  const duration = Number(total.split(':')[1]);
  const ruler = await page.locator('#ruler').boundingBox();
  await page.mouse.click(ruler.x + (width * time) / duration, ruler.y + 20);
}
async function verifyTextAlignment() {
  await click('media-tool');
  await page.getByRole('button', { name: '追加到末尾' }).nth(1).click();
  await page.getByRole('button', { name: '用作片头', exact: true }).first().click();
  await duration('00:20.000');
  assert.equal(await page.locator('.cut-guide').count(), 2);
  const current = page.locator('#current-time');
  await click('next-cut');
  assert.equal(await current.textContent(), '00:02.000');
  await page.keyboard.press('ArrowDown');
  assert.equal(await current.textContent(), '00:12.000');
  await page.keyboard.press('ArrowUp');
  assert.equal(await current.textContent(), '00:02.000');

  const track = await page.locator('#video-track').boundingBox(), px = track.width / 20;
  const at = t => track.x + t * px;
  await page.locator('.main-clip').nth(2).click();
  await click('clip-add-text');
  const start = page.locator('#start-time'), end = page.locator('#end-time');
  assert.equal(await start.inputValue(), '00:12.000');
  assert.equal(await end.inputValue(), '00:15.000');
  await page.locator('[data-prop="text"]').fill('视频 A 的说明');
  await page.locator('[data-prop="text"]').press('Tab');
  const cue = page.locator('.caption-clip.selected');
  const drag = async (x, to) => {
    const box = await cue.boundingBox();
    await page.mouse.move(x, box.y + box.height / 2);
    await page.mouse.down(); await page.mouse.move(to, box.y + box.height / 2, { steps: 9 });
  };
  // Whole-clip movement anchors its left edge to the image/video cut.
  await drag(at(13), at(3) + 4);
  assert.equal(await start.inputValue(), '00:02.000');
  assert.equal(await end.inputValue(), '00:05.000');
  assert.match(await page.locator('#snap-guide').innerText(), /第 2 段起点/);
  await page.mouse.up();
  assert.equal(await page.locator('#snap-guide').isHidden(), true);
  // Its right edge can then end exactly on the A/B cut with the playhead elsewhere.
  await seek(6);
  await page.locator('#toast').waitFor({ state: 'hidden' });
  await drag(at(5) - 3, at(12) - 6);
  assert.equal(await end.inputValue(), '00:12.000');
  assert.match(await page.locator('#snap-guide').innerText(), /第 3 段起点/);
  await page.locator('.timeline').screenshot({ path: 'test-results/timeline-text-alignment.png' });
  await page.mouse.up();
  await click('undo');
  assert.equal(await end.inputValue(), '00:05.000');
  // Pin the playhead inside video A and trim the cue to that exact frame.
  await click('edit-playhead');
  await page.locator('#playhead-time-input').fill('3.2');
  await page.locator('#playhead-time-input').press('Enter');
  assert.equal(await current.textContent(), '00:03.200');
  await drag(at(2) + 3, at(3.2) + 7);
  assert.equal(await start.inputValue(), '00:03.200');
  assert.match(await page.locator('#snap-guide').innerText(), /播放头/);
  await page.mouse.up();
  await seek(2.08);
  assert.equal(await current.textContent(), '00:02.000');
  await page.keyboard.down('Alt');
  await seek(2.08);
  await page.keyboard.up('Alt');
  assert.equal(await current.textContent(), '00:02.080');
  await page.keyboard.press('s');
  assert.equal(await page.locator('#snap-toggle').getAttribute('aria-pressed'), 'false');
  await seek(2.08);
  assert.equal(await current.textContent(), '00:02.080');
  await click('timeline-add');
  assert.equal(await start.inputValue(), '00:02.080');
  await page.selectOption('#speed-rate', '2');
  await click('speed-apply');
  await duration('00:10.000');
  await seek(0); await click('next-cut');
  assert.equal(await current.textContent(), '00:01.000');
  await click('next-cut');
  assert.equal(await current.textContent(), '00:06.000');
  await click('timeline-add');
  assert.equal(await start.inputValue(), '00:06.000');
}
try {
  await page.goto(process.env.WORKBENCH_URL || 'http://127.0.0.1:8001');
  await page.locator('#file-input').setInputFiles([
    { name: 'A.mp4', mimeType: 'video/mp4', buffer: fixture('landscape') },
    { name: 'B.mp4', mimeType: 'video/mp4', buffer: fixture('portrait') }
  ]);
  await duration('00:18.000');
  await click('zoom-fit');
  await seek(2);
  await click('split-clip');
  await seek(5);
  await click('split-clip');
  const bars = page.locator('.main-clip');
  await bars.nth(1).focus();
  await bars.nth(1).press('Enter');
  await click('remove-clip');
  await duration('00:15.000');
  await click('undo');
  await duration('00:18.000');
  await click('redo');
  await duration('00:15.000');
  await seek(6.8);
  await click('play');
  await page.waitForFunction(() => document.querySelector('#current-time').textContent > '00:07.150');
  await click('play');
  await seek(8);
  const data = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 80;
    c.height = 40;
    const ctx = c.getContext('2d');
    ctx.fillStyle = 'rgba(0,255,0,.7)';
    ctx.fillRect(0, 0, 80, 40);
    return c.toDataURL().split(',')[1];
  });
  await page
    .locator('#image-input')
    .setInputFiles({ name: '截图.png', mimeType: 'image/png', buffer: Buffer.from(data, 'base64') });
  await page.getByRole('button', { name: '用作片头', exact: true }).click();
  await duration('00:17.000');
  assert.equal(await bars.first().getAttribute('title'), '截图.png');
  assert.equal(await page.locator('#current-time').textContent(), '00:00.000');
  assert.equal(await page.locator('#clip-out').inputValue(), '2');
  const intro = bars.first();
  assert.equal(await intro.locator('.clip-name').textContent(), '片头');
  assert.equal(await intro.locator('.clip-duration').textContent(), '2.0 秒');
  assert.equal(await intro.locator('.still-filmstrip').count(), 1);
  const first = await intro.boundingBox();
  const surface = await intro.locator('.clip-surface').boundingBox();
  const track = await page.locator('#video-track').boundingBox();
  const following = await bars.nth(1).boundingBox();
  const filmstrip = await bars.nth(1).locator('.clip-filmstrip').boundingBox();
  const cut = first.x + first.width, y = first.y + first.height * 0.8;
  assert.ok(Math.abs(first.height - track.height) <= 2 && surface.height === first.height);
  assert.ok(Math.abs(following.x - cut) < 1 && Math.abs(filmstrip.x - following.x) < 1);
  const edgeAt = (x) => page.evaluate(([x, y]) => {
    const el = document.elementFromPoint(x, y);
    return [el.dataset.edge, el.closest('.main-clip')?.title];
  }, [x, y]);
  assert.deepEqual(await edgeAt(first.x + 1), ['start', '截图.png']);

  // Drag the playhead by its ruler grip to the cut. The selected clip owns the same x on the track.
  const head = await page.locator('#playhead > span').boundingBox();
  await page.mouse.move(head.x + head.width / 2, head.y + head.height / 2);
  await page.mouse.down();
  await page.mouse.move(cut, head.y + head.height / 2, { steps: 6 });
  await page.mouse.up();
  assert.equal(await page.locator('#current-time').textContent(), '00:02.000');
  assert.deepEqual(await edgeAt(cut), ['end', '截图.png']);
  await mkdir('test-results', { recursive: true });
  await page.locator('.timeline').screenshot({ path: 'test-results/timeline-intro.png' });
  await page.mouse.move(cut, y);
  await page.mouse.down();
  await page.mouse.move(cut - first.width / 4, y, { steps: 6 });
  assert.equal(await intro.locator('.clip-duration').textContent(), '1.5 秒');
  assert.equal(await page.locator('#current-time').textContent(), '00:02.000');
  await page.mouse.up();
  await duration('00:16.500');
  assert.equal(await page.locator('#clip-out').inputValue(), '1.5');
  // 2.0 s now lies between frames of the following 25 fps clip (1.980 s and 2.020 s).
  assert.match(await page.locator('#current-time').textContent(), /^00:(01\.980|02\.020)$/);
  await click('undo');
  await duration('00:17.000');
  assert.equal(await intro.locator('.clip-duration').textContent(), '2.0 秒');
  await seek(2);
  await page.mouse.move(cut, y);
  await page.mouse.down();
  await page.mouse.move(cut + first.width / 4, y, { steps: 6 });
  await page.mouse.up();
  await duration('00:17.500');
  assert.equal(await page.locator('#clip-out').inputValue(), '2.5');
  assert.equal(await page.locator('#current-time').textContent(), '00:02.000');
  await click('undo');
  await duration('00:17.000');
  await click('undo');
  await duration('00:15.000');
  await seek(8);
  await page.getByRole('button', { name: '叠加到画面' }).click();
  await duration('00:15.000');
  await click('picture-fit');
  assert.equal(await page.locator('#picture-width').inputValue(), '320');
  await verifyExport(15);
  await click('remove-picture');
  await seek(7);
  await page.getByRole('button', { name: '插入全屏片段' }).click();
  await duration('00:18.000');
  await verifyExport(18);
  await seek(0.5);
  await click('cover-tool');
  await page.locator('#cover-file').setInputFiles({
    name: '封面.png', mimeType: 'image/png', buffer: Buffer.from(data, 'base64')
  });
  await page.waitForFunction(() => !document.getElementById('cover-save').disabled);
  await page.locator('#cover-title').fill('片头');
  const jpg = await download(() => click('cover-save'));
  assert.equal(jpg.readUInt16BE(0), 0xffd8);
  await duration('00:18.000');
  await click('cover-intro');
  await duration('00:20.000');
  await verifyExport(20);
  await click('move-later');
  await duration('00:20.000');
  while (await bars.count()) await click('remove-clip');
  await duration('00:00.000');
  await click('undo');
  assert.equal(await bars.count(), 1);
  await click('redo');
  await page.getByRole('button', {name: '追加到末尾'}).first().click();
  await duration('00:10.000');
  await click('cover-tool');
  await click('cover-frame');
  await page.waitForFunction(() => !document.getElementById('cover-save').disabled);
  await click('cover-close');
  await verifyTextAlignment();
  assert.deepEqual(errors, []);
  console.log(
    '主轨剪切与换序、跨切点播放、图片叠加与插入、独立 JPG 和 2 秒片头通过，已解码 15、18、20 秒成片。'
  );
} finally {
  await browser.close();
}
