import assert from 'node:assert/strict';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {chromium} from 'playwright';
const root=new URL('..',import.meta.url).pathname;
const run=spawnSync('python3',['-m','tests.browser_media','speech'],{cwd:root,maxBuffer:64*1024*1024});
if(run.status)throw new Error(run.stderr.toString());
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH,args:['--no-sandbox','--no-proxy-server']});
const context=await browser.newContext({viewport:{width:1600,height:960},acceptDownloads:true});
const page=await context.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));
try{
 await page.goto(process.env.WORKBENCH_URL||'http://127.0.0.1:8001');
 await page.locator('#file-input').setInputFiles({name:'语音识别测试.mp4',mimeType:'video/mp4',buffer:run.stdout});
 await page.waitForFunction(()=>!document.getElementById('processing-dialog').open&&!document.getElementById('add').disabled);
 await page.locator('#subtitles').click();await page.locator('#subtitle-auto').click();await page.locator('#recognition-language').selectOption('en');
 // Recognition is run after a segment speed edit, using the original speech.
 await page.locator('#speed-rate').selectOption('2');await page.locator('#speed-apply').click();
 assert.equal(await page.locator('#total-time').innerText(),'00:05.500');
 await page.locator('#transcribe').click();
 await page.waitForFunction(()=>!document.getElementById('processing-dialog').open,undefined,{timeout:180000});
 const texts=await page.locator('.subtitle-cue textarea').evaluateAll(els=>els.map(el=>el.value));
 assert.ok(texts.length>0,await page.locator('#toast').textContent());
 assert.match(texts.join(' '),/country/i);
 const ranges=await page.locator('.subtitle-cue').evaluateAll(els=>els.map(el=>[...el.querySelectorAll('input')].map(i=>i.value)));
 assert.ok(ranges.every(([a,b])=>a<b&&Number(b.split(':')[1])<=5.5));
 await page.locator('.subtitle-cue textarea').first().fill('自动识别后可手动修改');
 await page.locator('.subtitle-cue textarea').first().press('Tab');
 await page.locator('#subtitle-style-tab').click();
 await page.locator('[data-prop=fontSize]').fill('26');await page.locator('[data-prop=fontSize]').press('Tab');
 await page.locator('#subtitle-content-tab').click();
 await page.screenshot({path:root+'test-results/workbench-recognition.png',fullPage:true});
 // The generated cues pass through the same real render/export pipeline.
 const resultPromise=page.waitForEvent('download',{timeout:120000});await page.locator('#export').click();const download=await resultPromise;
 const output=fs.readFileSync(await download.path());await download.delete();
 const inspect=spawnSync('python3',['-m','tests.browser_media','inspect'],{cwd:root,input:output,maxBuffer:8*1024*1024});
 if(inspect.status)throw new Error(inspect.stderr.toString());const meta=JSON.parse(inspect.stdout);
 assert.ok(Math.abs(meta.duration-5.5)<.001);assert.equal(meta.frameCount,275);
 assert.deepEqual(errors,[]);
 const report={language:'en',cues:texts.length,recognizedText:texts.join(' '),editedRanges:ranges,editedDuration:meta.duration,frames:meta.frameCount,browserErrors:errors};
 fs.writeFileSync(root+'test-results/recognition-verification.json',JSON.stringify(report,null,2));console.log(report);

 const silent = spawnSync('python3', ['-m','tests.browser_media','portrait'], {cwd:root});
 assert.equal(silent.status,0);
 await page.locator('#media-tool').click();
 await page.locator('#append-input').setInputFiles({name:'静音片段.mp4',mimeType:'video/mp4',buffer:silent.stdout});
 await page.waitForFunction(()=>document.querySelector('#total-time').textContent==='00:13.500');
 await page.locator('#move-earlier').click();
 await page.locator('#subtitles').click();
 await page.locator('#transcribe').click();
 await page.waitForFunction(n=>document.querySelectorAll('.subtitle-cue').length===2*n,texts.length,{timeout:180000});
 const shifted = await page.locator('.subtitle-cue').evaluateAll(rows=>rows.map(row=>row.querySelector('input').value));
 assert.ok(shifted.every(time=>time>='00:08.000'),JSON.stringify(shifted));
 assert.deepEqual(errors,[]);
 console.log('无声片段拼接、字幕随片段换序和多素材原声识别通过。');
}finally{await context.close();await browser.close();}
