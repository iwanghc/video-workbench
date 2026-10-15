import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const baseURL = process.env.WORKBENCH_URL || 'http://127.0.0.1:8001';
const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const results = path.join(root, 'test-results');
fs.mkdirSync(results, { recursive: true });
function media(action, input) {
  const run = spawnSync('python3', ['-m', 'tests.browser_media', action], { cwd: root, input, maxBuffer: 64*1024*1024 });
  if (run.status !== 0) throw new Error(run.stderr.toString());
  return run.stdout;
}
const fixture = media('cfr'), variableFixture = media('vfr'), longFixture = media('long');
const fixtureMeta = JSON.parse(media('inspect', fixture)), variableMeta = JSON.parse(media('inspect', variableFixture)), longMeta = JSON.parse(media('inspect',longFixture));
const browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox', '--no-proxy-server'] });
const context = await browser.newContext({ viewport: { width: 1600, height: 960 }, acceptDownloads: true });
const errors = [];
context.on('page', page => page.on('pageerror', error => errors.push(error.message)));
const page = await context.newPage();
const fill = async (prop, value) => {
  const locator = page.locator(`[data-prop="${prop}"]`);
  if (await locator.getAttribute('type') === 'color' || await locator.getAttribute('type') === 'range') {
    await locator.evaluate((element, value) => { element.focus(); element.value=String(value); element.dispatchEvent(new Event('input',{bubbles:true})); element.dispatchEvent(new Event('change',{bubbles:true})); element.blur(); }, value);
  } else {
    await locator.fill(String(value)); await locator.press('Tab');
  }
};
async function load(page, buffer, name) {
  await page.locator('#file-input').setInputFiles({name,mimeType:'video/mp4',buffer});
  await page.waitForFunction(() => !document.getElementById('add').disabled && !document.getElementById('processing-dialog').open);
  await page.waitForFunction(() => document.getElementById('video').readyState >= 2);
}
async function seekSettled(page) {
  await page.waitForFunction(() => !document.getElementById('video').seeking);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}
async function marker(page) {
  return page.evaluate(() => { const canvas=document.createElement('canvas'); canvas.width=640;canvas.height=360;const ctx=canvas.getContext('2d');ctx.drawImage(document.getElementById('video'),0,0);return [...ctx.getImageData(0,0,1,1).data].slice(0,3); });
}
function sameMarker(actual, expected) {
  // Browser and FFmpeg use slightly different YUV→RGB rounding.
  assert.ok(actual.every((channel,index)=>Math.abs(channel-expected[index]) <= 2), `${actual} != ${expected}`);
}
async function scrubWhileHeld(page, meta, targets, expectedMarker) {
  const head = await page.locator('#playhead').boundingBox();
  const track = await page.locator('#video-track').boundingBox();
  const content = await page.locator('#timeline-content').boundingBox();
  const scale = await page.locator('#video-track').evaluate((element,duration)=>parseFloat(element.style.width)/duration,meta.duration);
  await page.evaluate(() => {
    window.scrubRecording = true; window.scrubSamples = [];
    const video = document.getElementById('video');
    const sample = (_,info) => {
      if (!window.scrubRecording) return;
      window.scrubSamples.push(info.mediaTime); video.requestVideoFrameCallback(sample);
    };
    video.requestVideoFrameCallback(sample);
  });
  await page.mouse.move(head.x+head.width/2,track.y+track.height/2);
  await page.mouse.down();
  try {
    for (const frame of targets) await page.mouse.move(content.x+meta.frames[frame]*scale,track.y+track.height/2,{steps:25});
    const time = meta.frames[targets.at(-1)];
    await page.waitForFunction(time=>!document.getElementById('video').seeking&&Math.abs(document.getElementById('video').currentTime-time)<.003,time);
    await seekSettled(page);
    sameMarker(await marker(page),expectedMarker);
    assert.equal(await page.locator('#video').evaluate(video=>video.paused),true);
    assert.equal(Number((await page.locator('#current-time').innerText()).split(':')[1]),time);
    const samples = await page.evaluate(()=>window.scrubSamples);
    assert.ok(new Set(samples).size > 2, `Preview did not update while the pointer was held: ${samples}`);
    return samples.length;
  } finally {
    await page.mouse.up(); await page.evaluate(()=>window.scrubRecording=false);
  }
}
try {
  await page.goto(baseURL);
  await page.screenshot({path:path.join(results,'workbench-empty.png'),fullPage:true});
  await load(page, fixture, '字幕功能验证.mp4');
  assert.equal(await page.locator('#total-time').innerText(),'00:06.000');
  assert.ok(await page.locator('.thumbnail').count() > 0);
  sameMarker(await marker(page),fixtureMeta.markers[0]);
  await page.locator('#next-frame').click(); await seekSettled(page);
  assert.equal(await page.locator('#current-time').innerText(),'00:00.040');
  sameMarker(await marker(page),fixtureMeta.markers[1]);
  await page.locator('#prev-frame').click(); await seekSettled(page);
  await page.locator('#add').click();
  await fill('text','山海之间\nHELLO, FRAME'); await fill('fontSize',28); await fill('width',330);
  await fill('x',320); await fill('y',235); await fill('rotation',12); await fill('letterSpacing',1.5);
  await fill('lineHeight',1.45); await fill('opacity',78); await fill('color','#f5f8fa');
  await page.locator('[data-toggle=italic]').click(); await page.locator('[data-toggle=underline]').click();
  await page.locator('#background').click(); await fill('backgroundColor','#234c3f');
  await page.locator('#add').click(); await fill('text','与画面一起，说故事'); await fill('fontSize',24);
  await fill('y',110); await fill('color','#9ae8cf');
  assert.equal(await page.locator('.caption-clip').count(),2);
  // Exercise real canvas pointer coordinates, including width, scale, rotation.
  async function gesture(from,to){const box=await page.locator('#overlay').boundingBox();await page.mouse.move(box.x+from.x/640*box.width,box.y+from.y/360*box.height);await page.mouse.down();await page.mouse.move(box.x+to.x/640*box.width,box.y+to.y/360*box.height,{steps:8});await page.mouse.up();}
  await gesture({x:320,y:110},{x:350,y:120});assert.equal(Number(await page.locator('[data-prop=x]').inputValue()),350);await page.locator('#undo').click();
  const oldWidth=Number(await page.locator('[data-prop=width]').inputValue());
  await gesture({x:320+oldWidth/2,y:110},{x:300+oldWidth/2,y:110});assert.equal(Number(await page.locator('[data-prop=width]').inputValue()),oldWidth-40);await page.locator('#undo').click();
  const height=await page.evaluate(async()=>{const {layoutText}=await import('/src/render.js');const c={};document.querySelectorAll('[data-prop]').forEach(x=>c[x.dataset.prop]=x.type==='number'||x.type==='range'||x.hasAttribute('data-number')?Number(x.value):x.value);return layoutText(document.getElementById('overlay').getContext('2d'),c).height;});
  const stageSize=await page.locator('#overlay').boundingBox(),gap=26/(stageSize.width/640);
  await gesture({x:320,y:110-height/2-gap},{x:320+height/2+gap,y:110});assert.ok(Math.abs(Number(await page.locator('[data-prop=rotation]').inputValue())-90)<.01);await page.locator('#undo').click();
  await gesture({x:320-oldWidth/2,y:110-height/2},{x:320-oldWidth/2*1.1,y:110-height/2*1.1});assert.ok(Number(await page.locator('[data-prop=fontSize]').inputValue())>24);await page.locator('#undo').click();
  const tops = await page.locator('.caption-clip').evaluateAll(items=>items.map(x=>x.style.top));assert.notEqual(tops[0],tops[1]);
  await page.locator('#caption-list button').first().click();
  await page.locator('#overlay').focus();await page.keyboard.press('Control+c');
  await page.locator('#next-frame').click();await seekSettled(page);
  await page.keyboard.press('Control+v');assert.equal(await page.locator('.caption-clip').count(),3);
  await fill('text','独立的副本');assert.ok((await page.locator('#caption-list').innerText()).includes('山海之间'));
  await page.locator('#delete').click();assert.equal(await page.locator('.caption-clip').count(),2);
  await page.locator('#undo').click();assert.equal(await page.locator('.caption-clip').count(),3);
  await page.locator('#redo').click();assert.equal(await page.locator('.caption-clip').count(),2);
  await page.locator('#text-content').focus();await page.keyboard.press('Control+c');await page.keyboard.press('Control+v');assert.equal(await page.locator('.caption-clip').count(),2);
  await page.keyboard.press('Tab');
  const rect = await page.locator('#overlay').boundingBox();await page.mouse.click(rect.x+rect.width-4,rect.y+4);
  await seekSettled(page);
  const frame = Math.round(Number((await page.locator('#current-time').innerText()).split(':')[1])*25);
  const overlay = await page.locator('#overlay').evaluate(canvas=>{const bytes=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;let binary='';for(let start=0;start<bytes.length;start+=8192)binary+=String.fromCharCode(...bytes.subarray(start,start+8192));return btoa(binary);});
  await page.screenshot({path:path.join(results,'workbench-editing.png'),fullPage:true});
  const downloading=page.waitForEvent('download');await page.locator('#export').click();const download=await downloading;
  assert.equal(download.suggestedFilename(),'字幕功能验证_字幕.mp4');
  const stream=await download.createReadStream(),chunks=[];for await(const chunk of stream)chunks.push(chunk);const exported=Buffer.concat(chunks);
  const verification=JSON.parse(media('verify',JSON.stringify({source:fixture.toString('base64'),output:exported.toString('base64'),overlay,frame})));
  console.log('真实浏览器与导出验证：',verification);
  await download.delete();
  await page.locator('#play').click();
  await page.waitForFunction(()=>document.getElementById('video').currentTime>.15 && document.getElementById('play').classList.contains('playing'));
  const playBox = await page.locator('#play').boundingBox();
  await page.evaluate(()=>window.pressedPlayIcon=document.getElementById('play').firstElementChild);
  await page.mouse.move(playBox.x+playBox.width/2,playBox.y+playBox.height/2);await page.mouse.down();
  const pressedAt = await page.locator('#video').evaluate(video=>video.currentTime);
  await page.waitForFunction(time=>document.getElementById('video').currentTime>time+.16,pressedAt);
  assert.equal(await page.evaluate(()=>window.pressedPlayIcon===document.getElementById('play').firstElementChild),true);
  await page.mouse.up();
  await page.waitForFunction(()=>document.getElementById('video').paused);await seekSettled(page);
  assert.equal(await page.locator('#video').evaluate(video=>video.paused),true);
  const cfrScrubFrames = await scrubWhileHeld(page,fixtureMeta,[50,100,25],fixtureMeta.markers[1]);
  await page.locator('#timeline-content').focus();
  await page.locator('#timeline-content').evaluate(element=>{for(let i=0;i<150;i++)element.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true,cancelable:true}));});
  await seekSettled(page);assert.equal(await page.locator('#current-time').innerText(),'00:06.000');
  await page.locator('#add').click();assert.equal(await page.locator('.caption-clip').count(),2);
  await page.locator('#play').click();
  await page.waitForFunction(()=>document.getElementById('play').classList.contains('playing') && document.getElementById('video').currentTime<1);
  await page.locator('#play').click();await seekSettled(page);
  // A separate VFR session must step over the actual nonuniform timestamps.
  const vfr=await context.newPage();await vfr.goto(baseURL);await load(vfr,variableFixture,'可变帧率验证.mp4');
  for(let n=1;n<4;n++){
    await vfr.locator('#next-frame').click();await seekSettled(vfr);
    const displayed=await vfr.locator('#current-time').innerText();
    assert.equal(Number(displayed.split(':')[1]),variableMeta.frames[n]);
    sameMarker(await marker(vfr),variableMeta.markers[n]);
  }
  const vfrScrubFrames = await scrubWhileHeld(vfr,variableMeta,[5,7,2],variableMeta.markers[2]);
  // Trim source boundaries with the actual mouse; retained subtitles are
  // clipped only for export, so resetting or undoing restores the source.
  async function trimDrag(edge, targets) {
    const handle=await page.locator(edge==='start'?'#trim-left':'#trim-right').boundingBox();
    const content=await page.locator('#timeline-content').boundingBox();
    const scale=await page.locator('#video-track').evaluate(e=>parseFloat(e.style.width)/6);
    await page.mouse.move(handle.x+handle.width/2,handle.y+handle.height/2);await page.mouse.down();
    try {
      for(const frame of targets)await page.mouse.move(content.x+fixtureMeta.frames[frame]*scale,handle.y+handle.height/2,{steps:15});
      await seekSettled(page);
      const final=targets.at(-1),preview=edge==='end'?final-1:final;
      assert.equal(Number((await page.locator('#current-time').innerText()).split(':')[1]),fixtureMeta.frames[final]);
      sameMarker(await marker(page),fixtureMeta.markers[preview%2]);
    }finally{await page.mouse.up();}
  }
  await trimDrag('start',[15,30,26]);await trimDrag('end',[125,100,101]);
  assert.equal(await page.locator('#trim-start').inputValue(),'00:01.040');assert.equal(await page.locator('#trim-end').inputValue(),'00:04.040');
  assert.equal(await page.locator('#trim-summary').innerText(),'保留 3.000 秒');assert.equal(await page.locator('.caption-clip').count(),2);
  await page.locator('#undo').click();assert.equal(await page.locator('#trim-end').inputValue(),'00:06.000');
  await page.locator('#redo').click();assert.equal(await page.locator('#trim-end').inputValue(),'00:04.040');
  await page.locator('#play').click();
  await page.waitForFunction(()=>!document.getElementById('video').paused&&document.getElementById('video').currentTime>=1.04);
  await page.waitForFunction(()=>document.getElementById('video').paused&&document.getElementById('current-time').textContent==='00:04.040');await seekSettled(page);
  sameMarker(await marker(page),fixtureMeta.markers[0]);
  await page.screenshot({path:path.join(results,'workbench-trimming.png'),fullPage:true});
  const trimDownloading=page.waitForEvent('download');await page.locator('#export').click();const trimDownload=await trimDownloading;
  let trimVerification;
  try {
    const stream=await trimDownload.createReadStream(),chunks=[];for await(const chunk of stream)chunks.push(chunk);
    trimVerification=JSON.parse(media('verify_trim',JSON.stringify({source:fixture.toString('base64'),output:Buffer.concat(chunks).toString('base64'),trim:{startFrame:26,endFrame:101}})));
  }finally{await trimDownload.delete();}
  await page.locator('#trim-reset').click();assert.equal(await page.locator('#trim-start').inputValue(),'00:00.000');
  await page.locator('#undo').click();assert.equal(await page.locator('#trim-start').inputValue(),'00:01.040');
  await page.locator('#redo').click();assert.equal(await page.locator('#trim-end').inputValue(),'00:06.000');
  // A one-minute source must extend beyond the viewport at the default scale.
  const long=await context.newPage();await long.goto(baseURL);await load(long,longFixture,'长时间轴验证.mp4');
  const metrics=await long.locator('#timeline-scroll').evaluate(e=>({width:e.clientWidth,content:e.scrollWidth,left:e.scrollLeft}));
  assert.ok(metrics.content>metrics.width*3);assert.ok(await long.locator('.thumbnail').count()<40);
  const content=await long.locator('#timeline-content').boundingBox(),ruler=await long.locator('#ruler').boundingBox();
  const startTime=(metrics.width-160)/72;
  await long.mouse.click(content.x+startTime*72,ruler.y+15);await seekSettled(long);await long.locator('#play').click();
  await long.waitForFunction(()=>document.getElementById('timeline-scroll').scrollLeft>0);
  await long.locator('#play').click();await seekSettled(long);
  const head=await long.locator('#playhead').boundingBox(),scroll=await long.locator('#timeline-scroll').boundingBox();
  await long.mouse.move(head.x+head.width/2,ruler.y+8);await long.mouse.down();
  try {
    await long.mouse.move(scroll.x+scroll.width-8,ruler.y+8,{steps:12});
    const before=await long.locator('#timeline-scroll').evaluate(e=>e.scrollLeft);
    await long.waitForFunction(left=>document.getElementById('timeline-scroll').scrollLeft>left+160,before);
  }finally{await long.mouse.up();}
  await seekSettled(long);assert.ok(await long.locator('.thumbnail').count()<40);
  await long.screenshot({path:path.join(results,'workbench-long-timeline.png'),fullPage:true});
  const longScroll=await long.locator('#timeline-scroll').evaluate(e=>e.scrollLeft);
  await page.setViewportSize({width:390,height:844});
  await page.screenshot({path:path.join(results,'workbench-mobile.png'),fullPage:true});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(errors,[]);
  fs.writeFileSync(path.join(results,'browser-verification.json'),JSON.stringify({...verification,vfrFrameTimes:variableMeta.frames.slice(0,4),cfrScrubFrames,vfrScrubFrames,trimVerification,longTimeline:{...metrics,finalScroll:longScroll},browserErrors:errors},null,2));
  console.log('鼠标暂停、实时预览、首尾裁剪及导出、撤销恢复、长时间轴自动滚动、移动端布局：通过',trimVerification);
} finally {await context.close();await browser.close();}
