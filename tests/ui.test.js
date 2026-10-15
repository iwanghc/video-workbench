import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

let JSDOM;
try { ({ JSDOM } = createRequire(import.meta.url)('jsdom')); }
catch {
  // CI may point to an existing installation without downloading dependencies.
  try { if (process.env.JSDOM_PATH) ({ JSDOM } = createRequire(import.meta.url)(process.env.JSDOM_PATH)); } catch {}
}

test('workbench interactions: load, edit, overlapping clips, copy isolation, keyboard guards, undo and invalid time', { skip: !JSDOM }, async () => {
  const dom = new JSDOM(fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8'), { url: 'http://localhost:8000/' });
  const win = dom.window, doc = win.document;
  const saved = new Map(), timers = [];
  const globals = {
    window: win, document: doc, FontFace: class { async load() { return this; } },
    ResizeObserver: class { observe() {} },
    requestAnimationFrame: callback => queueMicrotask(callback),
    getComputedStyle: () => ({ paddingLeft:'30px',paddingRight:'30px',paddingTop:'30px',paddingBottom:'30px' }),
  };
  const meta = { width:640,height:360,sar:1,duration:8,frames:Array.from({length:201},(_,i)=>i/25),frameCount:200,fps:25,
    thumbnail:'iVBORw0KGgo=',thumbnailCount:1,thumbnailWidth:160,thumbnailHeight:90 };
  let analyzeMeta = meta, delayMainLoadedData = false, playCalls = 0, pauseCalls = 0;
  globals.fetch = async url => url === '/api/health' ? new Response(JSON.stringify({ready:true}))
    : url === '/api/analyze' ? new Response(JSON.stringify(analyzeMeta)) : new Response(JSON.stringify({error:'测试导出错误'}), {status:400});
  doc.fonts = { add(){} };
  if (!win.Element.prototype.replaceChildren) win.Element.prototype.replaceChildren = function(...children){ this.innerHTML='';this.append(...children); };
  Object.defineProperty(win.HTMLElement.prototype, 'clientWidth', {get(){ return this.id === 'overlay' ? 640 : 900; }});
  Object.defineProperty(win.HTMLElement.prototype, 'clientHeight', {get(){ return 500; }});
  win.HTMLElement.prototype.getBoundingClientRect = function(){return {left:0,top:0,right:640,bottom:360,width:640,height:360};};
  win.HTMLDialogElement.prototype.showModal = function(){ this.setAttribute('open',''); };
  win.HTMLDialogElement.prototype.close = function(){ this.removeAttribute('open'); };
  win.HTMLMediaElement.prototype.pause = function(){ pauseCalls++; };
  win.HTMLMediaElement.prototype.play = async function(){ playCalls++; };
  win.HTMLMediaElement.prototype.load = function(){};
  Object.defineProperty(win.HTMLMediaElement.prototype, 'duration', {get(){return 8;}});
  Object.defineProperty(win.HTMLMediaElement.prototype, 'src', {get(){return this.getAttribute('src');},set(value){
    this.setAttribute('src',value);
    if (this.id === 'video' && delayMainLoadedData) return;
    queueMicrotask(()=>this.dispatchEvent(new win.Event('loadeddata')));
  }});
  const context = { font:'',measureText(text){return {width:[...text].length*18};},getImageData(x,y,w,h){return {data:new Uint8ClampedArray(w*h*4)};},drawImage(){},clearRect(){},save(){},restore(){},translate(){},rotate(){},transform(){},fillRect(){},strokeRect(){},beginPath(){},moveTo(){},lineTo(){},stroke(){},fill(){},arc(){},strokeText(){},fillText(){} };
  win.HTMLCanvasElement.prototype.getContext = function(){return {...context,canvas:this};};
  const originalTimeout = globalThis.setTimeout;
  globals.setTimeout = (fn, delay, ...args) => {const id=originalTimeout(fn,delay,...args);timers.push(id);return id;};
  for (const [name,value] of Object.entries(globals)) {saved.set(name,globalThis[name]);globalThis[name]=value;}
  const click = id => doc.getElementById(id).click();
  const count = () => doc.querySelectorAll('.caption-clip').length;
  const key = (element, name, options={}) => element.dispatchEvent(new win.KeyboardEvent('keydown',{key:name,code:name,bubbles:true,cancelable:true,...options}));
  const settle = async () => {for(let i=0;i<10;i++) await new Promise(resolve=>setImmediate(resolve));};
  try {
    await import('../src/app.js'); await settle();
    assert.equal(doc.getElementById('add').disabled,true);
    const file = new File([new Uint8Array(100)],'test.mp4',{type:'video/mp4'});
    Object.defineProperty(doc.getElementById('file-input'),'files',{value:[file],configurable:true});
    doc.getElementById('file-input').dispatchEvent(new win.Event('change'));
    await settle();
    assert.equal(doc.getElementById('filename').textContent,'test.mp4');
    assert.equal(doc.getElementById('add').disabled,false);
    click('add'); assert.equal(count(),1);
    const text=doc.getElementById('text-content'); text.focus(); text.value='你好\nHello 2026!'; text.dispatchEvent(new win.Event('input',{bubbles:true}));
    key(text,'c',{ctrlKey:true}); key(text,'v',{ctrlKey:true}); assert.equal(count(),1);
    text.blur();
    click('duplicate'); assert.equal(count(),2);
    assert.notEqual(doc.querySelectorAll('.caption-clip')[0].style.top,doc.querySelectorAll('.caption-clip')[1].style.top);
    text.focus();text.value='独立副本';text.dispatchEvent(new win.Event('input'));text.blur();
    const labels=[...doc.querySelectorAll('.caption-clip span')].map(x=>x.textContent);
    assert.ok(labels.includes('你好\nHello 2026!'));assert.ok(labels.includes('独立副本'));
    click('delete');assert.equal(count(),1);click('undo');assert.equal(count(),2);click('redo');assert.equal(count(),1);
    const start=doc.getElementById('start-time');const old=start.value;start.value='99:59';start.dispatchEvent(new win.Event('change'));assert.equal(start.value,old);
    const stage=doc.getElementById('overlay');stage.focus();key(stage,'ArrowRight');assert.equal(doc.getElementById('current-time').textContent,'00:00.040');
    text.focus();key(text,'ArrowRight');assert.equal(doc.getElementById('current-time').textContent,'00:00.040');text.blur();
    stage.focus();key(stage,'c',{ctrlKey:true});key(stage,'v',{ctrlKey:true});assert.equal(count(),2);
    const caption=doc.querySelector('.caption-clip.selected');
    caption.dispatchEvent(new win.MouseEvent('pointerdown',{button:0,clientX:100,bubbles:true,cancelable:true}));
    doc.dispatchEvent(new win.MouseEvent('pointermove',{clientX:210,bubbles:true}));
    doc.dispatchEvent(new win.MouseEvent('pointerup',{clientX:210,bubbles:true}));
    assert.notEqual(doc.getElementById('start-time').value,'00:00.040');
    // Select the moved clip, then drag its text on the preview canvas.
    const moved=doc.querySelector('.caption-clip.selected');
    moved.dispatchEvent(new win.MouseEvent('pointerdown',{button:0,clientX:100,bubbles:true,cancelable:true}));
    doc.dispatchEvent(new win.MouseEvent('pointerup',{clientX:100,bubbles:true}));
    const xField=doc.querySelector('[data-prop=x]'),yField=doc.querySelector('[data-prop=y]');
    const originalX=Number(xField.value),originalY=Number(yField.value);
    stage.dispatchEvent(new win.MouseEvent('pointerdown',{button:0,clientX:originalX,clientY:originalY,bubbles:true,cancelable:true}));
    doc.dispatchEvent(new win.MouseEvent('pointermove',{clientX:originalX+30,clientY:originalY+10,bubbles:true}));
    doc.dispatchEvent(new win.MouseEvent('pointerup',{clientX:originalX+30,clientY:originalY+10,bubbles:true}));
    assert.equal(Number(xField.value),originalX+30);assert.equal(Number(yField.value),originalY+10);
    // A side handle changes wrapping width without changing font size.
    const widthField=doc.querySelector('[data-prop=width]'),fontField=doc.querySelector('[data-prop=fontSize]');
    const oldWidth=Number(widthField.value),oldFont=Number(fontField.value),cx=Number(xField.value),cy=Number(yField.value);
    stage.dispatchEvent(new win.MouseEvent('pointerdown',{button:0,clientX:cx+oldWidth/2,clientY:cy,bubbles:true,cancelable:true}));
    doc.dispatchEvent(new win.MouseEvent('pointermove',{clientX:cx+oldWidth/2+20,clientY:cy,bubbles:true}));
    doc.dispatchEvent(new win.MouseEvent('pointerup',{clientX:cx+oldWidth/2+20,clientY:cy,bubbles:true}));
    assert.equal(Number(widthField.value),oldWidth+40);assert.equal(Number(fontField.value),oldFont);
    // Serif disables its unsupported italic style.
    const fontSelect=doc.getElementById('font');fontSelect.value='serif';fontSelect.dispatchEvent(new win.Event('input'));fontSelect.dispatchEvent(new win.Event('change'));
    assert.equal(doc.getElementById('italic').disabled,true);
    // File replacement is explicit and cancel leaves current editing intact.
    doc.getElementById('file-input').dispatchEvent(new win.Event('change'));assert.equal(doc.getElementById('replace-dialog').open,true);click('replace-cancel');assert.equal(count(),2);
    // Failed exports retain edits and provide a retry action.
    click('export'); await settle();
    assert.equal(doc.getElementById('processing-actions').hidden,false);assert.equal(count(),2);click('processing-close');
    // Video trim handles seek during the drag and create one undo entry.
    doc.getElementById('trim-left').dispatchEvent(new win.MouseEvent('pointerdown',{button:0,clientX:0,bubbles:true,cancelable:true}));
    doc.dispatchEvent(new win.MouseEvent('pointermove',{clientX:72,bubbles:true}));
    doc.dispatchEvent(new win.MouseEvent('pointerup',{clientX:72,bubbles:true}));
    assert.equal(doc.getElementById('trim-start').value,'00:01.000');
    assert.equal(doc.getElementById('current-time').textContent,'00:01.000');
    doc.getElementById('trim-right').dispatchEvent(new win.MouseEvent('pointerdown',{button:0,clientX:576,bubbles:true,cancelable:true}));
    doc.dispatchEvent(new win.MouseEvent('pointermove',{clientX:360,bubbles:true}));
    doc.dispatchEvent(new win.MouseEvent('pointerup',{clientX:360,bubbles:true}));
    assert.equal(doc.getElementById('trim-end').value,'00:05.000');
    assert.equal(doc.getElementById('trim-summary').textContent,'保留 4.000 秒');
    click('undo');assert.equal(doc.getElementById('trim-end').value,'00:08.000');
    click('undo');assert.equal(doc.getElementById('trim-start').value,'00:00.000');
    click('redo');assert.equal(doc.getElementById('trim-start').value,'00:01.000');
    click('trim-reset');assert.equal(doc.getElementById('trim-start').value,'00:00.000');
    const trimEnd=doc.getElementById('trim-end');trimEnd.value='00:00.000';trimEnd.dispatchEvent(new win.Event('change'));
    assert.equal(trimEnd.value,'00:08.000');assert.equal(count(),2);
    // A delayed first frame can finish loading after an early play click.
    analyzeMeta = {...meta,frames:meta.frames.map(time=>time+.055633),duration:8.055633};
    delayMainLoadedData = true;
    doc.getElementById('file-input').dispatchEvent(new win.Event('change'));click('replace-confirm');await settle();
    click('play');await settle();
    assert.equal(playCalls,1);
    const pausesBeforeLoad = pauseCalls;
    doc.getElementById('video').dispatchEvent(new win.Event('loadeddata'));await settle();
    assert.equal(pauseCalls,pausesBeforeLoad);
    assert.equal(doc.getElementById('play').getAttribute('aria-label'),'暂停');
    click('play');assert.equal(doc.getElementById('play').getAttribute('aria-label'),'播放');
  } finally {
    timers.forEach(clearTimeout);
    for (const [name,value] of saved) {if(value===undefined) delete globalThis[name];else globalThis[name]=value;}
    dom.window.close();
  }
});
