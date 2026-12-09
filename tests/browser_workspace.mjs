import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const source = (name, fixture) => ({
  name,
  mimeType: 'video/mp4',
  buffer: execFileSync('python3', ['-m', 'tests.browser_media', fixture])
});
const a = source('A.mp4', 'landscape'),
  b = source('B.mp4', 'portrait');
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
  args: ['--no-sandbox', '--no-proxy-server']
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const click = (id) => page.locator('#' + id).click();
const field = (id) => page.locator('#' + id);
const total = (t) => page.waitForFunction((t) => document.querySelector('#total-time').textContent === t, t);
const seek = async (t) => {
  await click('edit-playhead');
  await field('playhead-time-input').fill(t);
  await field('playhead-time-input').press('Enter');
};
const bars = page.locator('.main-clip');
const titles = () => bars.evaluateAll((items) => items.map((el) => el.title));
const download = async (id) => {
  const waiting = page.waitForEvent('download');
  await click(id);
  return (await waiting).path();
};
const ffmpeg = execFileSync('python3', ['-c', "from server.media import binary; print(binary('ffmpeg'))"], {
  encoding: 'utf8'
}).trim();
const frame = (path) =>
  execFileSync(ffmpeg, [
    '-v',
    'error',
    '-ss',
    '3',
    '-i',
    path,
    '-frames:v',
    '1',
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgb24',
    'pipe:1'
  ]);
try {
  await page.goto(process.env.WORKBENCH_URL || 'http://127.0.0.1:8001');
  await field('file-input').setInputFiles(a);
  await total('00:10.000');
  await click('subtitles');
  await field('subtitle-file').setInputFiles({
    name: 'speech.srt',
    mimeType: 'text/plain',
    buffer: Buffer.from('1\n00:00:02,000 --> 00:00:06,000\n讲解字幕\n')
  });
  await page.locator('.subtitle-cue').waitFor();
  await click('media-tool');
  await seek('4');
  const picker = page.waitForEvent('filechooser');
  await click('insert-video');
  await (await picker).setFiles(b);
  await total('00:18.000');
  assert.deepEqual(await titles(), ['A.mp4', 'B.mp4', 'A.mp4']);
  await click('undo');
  await total('00:10.000');
  await click('redo');
  await total('00:18.000');
  await seek('12');
  await page.getByRole('button', { name: '插入到播放头' }).last().click();
  await total('00:26.000');
  assert.deepEqual(await titles(), ['A.mp4', 'B.mp4', 'B.mp4', 'A.mp4']);
  await click('undo');
  await total('00:18.000');
  await click('subtitles');
  const srt = await readFile(await download('subtitle-download'), 'utf8');
  assert.match(srt, /00:00:02,000 --> 00:00:04,000/);
  assert.match(srt, /00:00:12,000 --> 00:00:14,000/);
  await field('subtitle-format').selectOption('vtt');
  assert.match(await readFile(await download('subtitle-download'), 'utf8'), /^WEBVTT\n\n00:00:02.000/);
  const withText = frame(await download('export'));
  await field('burn-subtitles').uncheck();
  const clean = frame(await download('export'));
  assert.equal(clean.length, withText.length);
  assert.ok(clean.filter((v, i) => Math.abs(v - withText[i]) > 30).length > 100);
  await seek('1');
  await click('cover-tool');
  await field('cover-title').fill('产品演示');
  await field('cover-badge').fill('演示版');
  await field('cover-seconds').fill('1.2');
  await field('intro-templates').locator('summary').click();
  await field('template-name').fill('每周演示');
  await click('template-save');
  await field('template-list').getByText('每周演示').waitFor();
  await field('cover-title').fill('待替换');
  await field('template-list').getByText('套用').click();
  await page.waitForFunction(() => document.querySelector('#cover-title').value === '产品演示');
  assert.equal(await field('cover-badge').inputValue(), '演示版');
  await click('cover-intro');
  await total('00:19.200');
  await seek('1.2');
  await click('timeline-add');
  await field('text-content').fill('可编辑标题');
  await field('text-content').press('Tab');
  await click('drafts-open');
  await field('draft-name').fill('演示草稿');
  await click('draft-save');
  await field('draft-dialog').waitFor({ state: 'hidden' });
  await seek('2.2');
  await field('text-content').fill('自动保存的标题');
  await field('text-content').press('Tab');
  await page.waitForFunction(() => document.querySelector('#draft-state').textContent === '草稿已保存');
  await page.reload();
  await click('drafts-open');
  await field('draft-list').getByText('恢复').click();
  await total('00:19.200');
  assert.deepEqual(await titles(), ['封面片头', 'A.mp4', 'B.mp4', 'A.mp4']);
  assert.equal(await field('current-time').textContent(), '00:02.200');
  assert.equal(await field('text-content').inputValue(), '自动保存的标题');
  assert.equal(await field('burn-subtitles').isChecked(), false);
  await click('cover-tool');
  assert.equal(await field('cover-title').inputValue(), '产品演示');
  await click('cover-close');
  // Metadata-only copies request original videos together; images remain local.
  await click('drafts-open');
  await field('draft-name').fill('轻量草稿');
  await field('draft-cache').uncheck();
  await click('draft-copy');
  await field('draft-dialog').waitFor({ state: 'hidden' });
  await page.reload();
  await click('drafts-open');
  await field('draft-list').locator('.saved-item').filter({ hasText: '轻量草稿' }).getByText('恢复').click();
  await field('draft-locate').waitFor();
  const wrong = Buffer.from(a.buffer);
  wrong[100] ^= 1;
  await field('draft-files').setInputFiles([{ ...a, buffer: wrong }, b]);
  await page.waitForFunction(() =>
    document.querySelector('#draft-feedback').textContent.includes('仍需选择')
  );
  await field('draft-files').setInputFiles({ ...a, name: '移动后重新命名.mp4' });
  await total('00:19.200');
  assert.equal(await field('text-content').inputValue(), '自动保存的标题');
  // A new project can reuse the template and replace its title independently.
  await field('file-input').setInputFiles(b);
  await total('00:08.000');
  await click('cover-tool');
  await field('intro-templates').locator('summary').click();
  await field('template-list').getByText('套用').click();
  await page.waitForFunction(() => document.querySelector('#cover-title').value === '产品演示');
  await field('cover-title').fill('第二期');
  await click('cover-intro');
  await total('00:09.200');
  assert.deepEqual(await titles(), ['封面片头', 'B.mp4']);
  await page.keyboard.press('Control+s');
  await field('draft-dialog').waitFor();
  await click('draft-close');
  assert.deepEqual(errors, []);
  console.log('视频插入与撤销、两种字幕文件、成片烧录开关、片头模板、自动保存及两种草稿恢复均通过。');
} finally {
  await browser.close();
}
