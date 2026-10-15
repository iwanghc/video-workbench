import test from 'node:test';
import assert from 'node:assert/strict';
import { readExport, readEvents } from '../src/api.js';

function response(bytes, split) {
  return new Response(new ReadableStream({ start(controller) {
    for (let i = 0; i < bytes.length; i += split) controller.enqueue(bytes.slice(i, i + split));
    controller.close();
  } }));
}
const encoder = new TextEncoder();
function payload(prefix, binary = new Uint8Array()) {
  const h = encoder.encode(prefix), p = new Uint8Array(h.length + binary.length); p.set(h); p.set(binary, h.length); return p;
}

test('export parser handles progress, UTF-8 and MP4 data split at every chunk boundary', async () => {
  const bytes = new Uint8Array([0, 10, 255, 128, 0, 42]);
  const data = payload('{"type":"progress","percent":12}\n{"type":"file","size":6}\n', bytes);
  for (let split = 1; split <= data.length; split++) {
    const progress = [], blob = await readExport(response(data, split), p => progress.push(p));
    assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), bytes); assert.deepEqual(progress, [12,100]); assert.equal(blob.type, 'video/mp4');
  }
});
test('export parser surfaces server failures without losing their reason', async () => {
  const data = payload('{"type":"error","error":"视频编码失败"}\n');
  await assert.rejects(readExport(response(data, 1), () => {}), /视频编码失败/);
});
test('truncated exports fail instead of downloading corrupted MP4 files', async () => {
  const data = payload('{"type":"file","size":12}\n', new Uint8Array(3));
  await assert.rejects(readExport(response(data, 5), () => {}), /下载中断/);
  await assert.rejects(readExport(response(encoder.encode('{"type":"progress","percent":5}\n'), 3), () => {}), /下载中断/);
});
test('VFR preview streams deliver frame metadata and binary video across split UTF-8 chunks', async () => {
  const bytes = new Uint8Array([0,255,10,1]), expected = {name:'可变帧率',frames:[0,.04,.12,.16],previewNormalized:true};
  const data = payload(JSON.stringify({type:'metadata',metadata:expected})+'\n{"type":"file","size":4}\n',bytes);
  let metadata;
  const blob = await readExport(response(data,1),()=>{},value=>metadata=value);
  assert.deepEqual(metadata,expected);assert.deepEqual(new Uint8Array(await blob.arrayBuffer()),bytes);
});
test('long-video frame timestamp metadata can exceed one megabyte', async () => {
  const frames=Array.from({length:200000},(_,n)=>n/30);
  const data=payload(JSON.stringify({type:'metadata',metadata:{frames}})+'\n{"type":"file","size":1}\n',new Uint8Array([42]));
  assert.ok(data.length>1024*1024);
  let metadata;
  await readExport(response(data,65536),()=>{},value=>metadata=value);
  assert.equal(metadata.frames.length,frames.length);assert.equal(metadata.frames.at(-1),frames.at(-1));
});

test('recognition streaming preserves split Chinese UTF-8 and rejects incomplete or failed results', async () => {
  const result={type:'subtitles',language:'zh',cues:[{start:1,end:2,text:'你好，世界'}]};
  const data=payload('{"type":"progress","percent":5}\n'+JSON.stringify(result)+'\n');
  for(let split=1;split<data.length;split++) {
    const events=[];
    assert.deepEqual(await readEvents(response(data,split),event=>events.push(event)),result);
    assert.equal(events[0].percent,5);
  }
  await assert.rejects(readEvents(response(payload('{"type":"progress","percent":5}\n'),1),()=>{}),/中断/);
  await assert.rejects(readEvents(response(payload('{"type":"error","error":"没有音轨"}\n'),1),()=>{}),/没有音轨/);
});
