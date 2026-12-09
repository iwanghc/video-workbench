import { hasAudioEdit } from './clip-audio.js';
import { musicSampleRate } from './music.js';
import { regionEditor, pixelRect } from './region-effects.js';
import { draftManager } from './drafts.js';
import { mediaEditor } from './media-editor.js';
import { clamp, nearestFrame, displayedFrame, timeLabel, parseTime, visible, newCaption, copyCaption, moveCaption, arrangeTracks, History, trimBoundary, clipCaptionRange, timelineScale, timelineScrollTarget, setSpeed, speedAt, retimeMeta, parseSubtitles, subtitleFile } from './core.js';
import { FONTS, loadFonts, layoutText, paintCaption, localPoint, captionPNG } from './render.js';
import { readExport, readEvents } from './api.js';

const $ = id => document.getElementById(id);
const video = $('video'), canvas = $('overlay'), ctx = canvas.getContext('2d');
const state = { file: null, meta: null, captions: [], selected: null, frame: 0,
  playing: false, busy: false, zoom: 0, fitTimeline: false, trim: null, speeds: [], speedRange: null, speedSelecting: false, snapping: true,
  panel: 'text', subtitleTab: 'content', subtitleShared: true, clipboard: null, fontsReady: false, health: null };
const history = new History();
let toastTimer, pendingFiles, propertyBefore = null, inlineBefore = null;
let renderKey = '', pixelsPerSecond = 60, seekTarget = null, pendingSeek = null, playbackRequest = 0;
let playbackStopTimer, auditionEnd = null;
const playbackEnd = () => auditionEnd ?? state.trim.endFrame;
const selected = () => state.captions.find(c => c.id === state.selected);
const workspace = mediaEditor(state, { render, pause, seek: seekFrame, fit: fitStage, paint, toast, processing, close: closeProcessing,
  previewFrame, snapTargets, closestSnap, showSnap, flush: flushProperties, change, record, snapshot: () => snapshot(), drag: pointerDrag, timelineDrag, point: stagePoint, time: timelineTime,
  edited: () => drafts.changed(), prepare: prepareVideo, open: openFile, frames: () => editFrames(), invalidate: () => { renderKey = ''; },
  audioChanged: () => { if (state.playing && !state.sequence) schedulePlaybackRate(); },
  seeking: () => seekTarget !== null || pendingSeek !== null });
const regions = regionEditor(state, {render, paint, flush:flushProperties, pause, seek:seekFrame, change,
  drag:pointerDrag, point:stagePoint, toast, previewFrame, frames:() => editFrames()});
Object.assign(state, { ducking: false, music: [], musicId:null, effects: [], effectId: null, sequence: false, aspect: 'source', clips: [], clipId: null, pictures: [], pictureId: null });
const snapshot = () => ({ ducking: !!state.ducking, music:structuredClone(state.music), musicId:state.musicId, effects: structuredClone(state.effects), effectId: state.effectId, sequence: state.sequence, aspect: state.aspect, clips: structuredClone(state.clips), clipId: state.clipId,
  pictures: structuredClone(state.pictures), pictureId: state.pictureId, captions: structuredClone(state.captions), selected: state.selected, trim: state.trim ? { ...state.trim } : null, speeds: structuredClone(state.speeds), speedRange: state.speedRange ? { ...state.speedRange } : null });
const drafts = draftManager({
  pause, finish: flushProperties, toast,
  hasProject: () => !!state.file,
  defaultName: () => state.file?.name.replace(/\.mp4$/i, '') || '',
  capture: async cacheVideos => {
    const edit = snapshot(), view = { frame: state.frame, panel: state.panel, zoom: state.zoom,
      fitTimeline: state.fitTimeline, snapping: state.snapping, subtitleShared: state.subtitleShared,
      burnSubtitles: $('burn-subtitles').checked };
    return { edit, view, ...await workspace.projectMedia(cacheVideos) };
  },
  restore: restoreDraft
});
let cachedMeta, cachedSpeeds, cachedTimeline;
function timelineMeta() {
  if (state.meta !== cachedMeta || state.speeds !== cachedSpeeds) {
    cachedMeta = state.meta; cachedSpeeds = state.speeds;
    cachedTimeline = state.meta ? retimeMeta(state.meta, state.speeds) : null;
  }
  return cachedTimeline;
}
const editFrames = () => timelineMeta().frames;
const isTrimmed = () => state.meta && (state.trim.startFrame !== 0 || state.trim.endFrame !== state.meta.frameCount);
function previewFrame() { return state.frame === state.trim.endFrame ? state.trim.endFrame - 1 : state.frame; }
const editing = element => !!element?.closest('input, textarea, select, [contenteditable=true]');
const icon = name => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;

function toast(message, error = false) {
  clearTimeout(toastTimer);
  $('toast').textContent = message;
  $('toast').classList.toggle('error', error);
  $('toast').hidden = false;
  toastTimer = setTimeout(() => $('toast').hidden = true, error ? 6500 : 3400);
}

function record(before) {
  if (history.push(before, snapshot())) drafts.changed();
  updateButtons();
}

function change(operation) {
  flushProperties();
  const before = snapshot();
  operation();
  record(before);
  render();
}

function patch(id, values) {
  if ('text' in values) drafts.changed();
  const shared = state.subtitleShared && state.captions.find(c => c.id === id)?.kind === 'subtitle';
  const styles = Object.fromEntries(Object.entries(values).filter(([key]) => !['text', 'startFrame', 'endFrame', 'id', 'kind'].includes(key)));
  state.captions = state.captions.map(c => c.id === id ? { ...c, ...values } : shared && c.kind === 'subtitle' ? { ...c, ...styles } : c);
  if ('text' in values || 'startFrame' in values || 'endFrame' in values) updateSubtitleDownload();
}

function flushProperties() {
  if (propertyBefore) { record(propertyBefore); propertyBefore = null; }
  if (inlineBefore) finishInline();
}

function updateSubtitleDownload() {
  $('subtitle-download').disabled = !state.trim || state.busy || !state.captions.some(c => c.kind === 'subtitle' && c.text.trim() && clipCaptionRange(c, state.trim));
}
function updateButtons() {
  $('undo').disabled = !history.past.length || state.busy;
  $('redo').disabled = !history.future.length || state.busy;
  for (const id of ['add', 'subtitles', 'timeline-add', 'edit-playhead', 'snap-toggle', 'prev-cut', 'next-cut', 'play', 'prev-frame', 'next-frame', 'mute', 'zoom', 'zoom-fit', 'export', 'trim-start', 'trim-end', 'trim-reset', 'speed-select', 'speed-start', 'speed-end', 'speed-rate', 'speed-apply', 'speed-reset']) {
    $(id).disabled = !state.meta || state.busy;
  }
  $('effects-tool').disabled = !state.meta || state.busy;
  $('open').disabled = state.busy;
  $('insert-video').disabled = !state.meta || state.busy;
  $('drafts-open').disabled = state.busy;
  $('aspect-open').disabled = state.busy || !state.meta;
  $('aspect-open').textContent = state.aspect === 'source' ? '画幅版本' : `画幅 · ${state.aspect}`;
  updateSubtitleDownload();
  $('cover-tool').disabled = state.busy || !state.meta;
  $('trim-reset').disabled = !state.meta || state.busy || !isTrimmed();
  $('export').innerHTML = icon('download') + '导出视频<span class="button-tag">MP4</span>';
  $('caption-count').textContent = state.captions.filter(c => (c.kind === 'subtitle') === (state.panel === 'subtitle')).length;
  $('speed-reset').disabled = !state.speeds.length || state.busy;
}

function renderProperties() {
  const c = selected();
  const subtitles = state.panel === 'subtitle';
  $('panel-title').textContent = subtitles ? '字幕' : '文本';
  $('subtitle-panel').hidden = !subtitles;
  $('properties').hidden = !c || subtitles && state.subtitleTab !== 'style';
  $('inspector-empty').hidden = subtitles || !!c || state.captions.some(c => c.kind !== 'subtitle');
  $('subtitle-cues').hidden = state.subtitleTab !== 'content';
  $('subtitle-add').hidden = state.subtitleTab !== 'content';
  $('subtitle-style-options').hidden = state.subtitleTab !== 'style';
  $('subtitle-content-tab').setAttribute('aria-pressed', String(state.subtitleTab === 'content'));
  $('subtitle-style-tab').setAttribute('aria-pressed', String(state.subtitleTab === 'style'));
  $('subtitles').classList.toggle('active', subtitles);
  $('add').classList.toggle('active', state.panel === 'text');
  $('aside-open').innerHTML = icon('plus') + (state.meta ? '新建文本' : '打开视频');
  if (!c) {
    $('inspector-empty').querySelector('h2').textContent = state.meta ? '添加你的第一段文字' : '让画面有话可说';
    $('inspector-empty').querySelector('p').innerHTML = state.meta ? '定位到想要的画面，<br>点击「新建文本」即可开始。' : '打开视频，在想要的画面<br>添加你的第一段文字。';
  }
  if (c) {
    document.querySelectorAll('[data-prop]').forEach(el => {
      if (document.activeElement === el) return;
      const value = c[el.dataset.prop];
      el.value = typeof value === 'number' ? Number(value.toFixed(3)) : value;
    });
    document.querySelectorAll('[data-toggle]').forEach(el => {
      if (el.dataset.toggle === 'background') el.setAttribute('aria-checked', String(c.background));
      else el.setAttribute('aria-pressed', String(c[el.dataset.toggle]));
    });
    document.querySelectorAll('[data-align]').forEach(el => el.setAttribute('aria-pressed', String(el.dataset.align === c.align)));
    $('italic').disabled = !FONTS[c.font].italic;
    $('italic').title = FONTS[c.font].italic ? '斜体' : '此宋体未提供斜体样式';
    for (const opt of document.querySelector('[data-prop=weight]').options) opt.disabled = !FONTS[c.font].weights.includes(Number(opt.value));
    $('opacity-label').textContent = `${c.opacity}%`;
    $('color-label').textContent = c.color.toUpperCase();
    if (document.activeElement !== $('start-time')) $('start-time').value = timeLabel(editFrames()[c.startFrame]);
    if (document.activeElement !== $('end-time')) $('end-time').value = timeLabel(editFrames()[c.endFrame]);
    $('caption-duration').textContent = `${(editFrames()[c.endFrame] - editFrames()[c.startFrame]).toFixed(3)} 秒`;
  }
  const list = $('caption-list');
  list.replaceChildren();
  if (state.captions.length) {
    const title = document.createElement('div'); title.className = 'caption-list-title'; title.textContent = '全部文本'; list.append(title);
    for (const caption of state.captions.filter(c => c.kind !== 'subtitle')) {
      const button = document.createElement('button');
      button.className = caption.id === state.selected ? 'selected' : '';
      button.innerHTML = icon('text');
      const label = document.createElement('span'); label.textContent = caption.text || '空文本';
      button.append(label); button.title = `${caption.text}\n${timeLabel(editFrames()[caption.startFrame])} → ${timeLabel(editFrames()[caption.endFrame])}`;
      button.addEventListener('click', () => selectCaption(caption.id, true)); list.append(button);
    }
  }
  list.hidden = subtitles;
  renderSubtitleList(); workspace.panel(); regions.panel();
}

function render() {
  updateButtons(); renderProperties(); renderTimeline(); renderTrim(); paint(); updateTime(); workspace.syncAudio();
}

function renderSubtitleList() {
  const list = $('subtitle-cues');
  const cues = state.captions.filter(c => c.kind === 'subtitle').sort((a, b) => a.startFrame - b.startFrame || a.endFrame - b.endFrame);
  const key = cues.map(c => c.id).join(':');
  if (list.dataset.key !== key) {
    list.dataset.key = key; list.replaceChildren();
    for (const [index, cue] of cues.entries()) {
      const row = document.createElement('div'); row.className = 'subtitle-cue'; row.dataset.id = cue.id;
      row.innerHTML = `<div class="cue-heading"><button class="cue-select">${String(index + 1).padStart(2, '0')}</button><span>字幕</span><button class="cue-delete" aria-label="删除此条字幕">${icon('trash')}</button></div><textarea rows="2" maxlength="5000" aria-label="第 ${index + 1} 条字幕内容" placeholder="输入听到的内容"></textarea><div class="cue-times"><input data-boundary="startFrame" aria-label="第 ${index + 1} 条字幕开始时间"><span>→</span><input data-boundary="endFrame" aria-label="第 ${index + 1} 条字幕结束时间"></div>`;
      row.querySelector('.cue-select').addEventListener('click', () => selectCaption(cue.id, true));
      row.querySelector('.cue-delete').addEventListener('click', () => { selectCaption(cue.id); deleteCaption(); });
      const actions = document.createElement('div');
      actions.className = 'cue-edit-actions media-actions';
      for (const [label, cut] of [['试听此句', false], ['剪掉对应视频', true]]) {
        const button = document.createElement('button'); button.textContent = label;
        button.onclick = () => {
          flushProperties(); pause();
          const item = state.captions.find(c => c.id === cue.id);
          const range = item && state.trim && clipCaptionRange(item, state.trim);
          if (!range) return;
          selectCaption(item.id);
          if (!cut) {
            seekFrame(range.startFrame, true); auditionEnd = range.endFrame; togglePlayback(); return;
          }
          const frames = editFrames();
          const message = '剪掉 ' + timeLabel(frames[range.startFrame]) + ' 至 ' + timeLabel(frames[range.endFrame]) +
            ' 的画面、原声和字幕？后续画面会前移，可撤销。';
          if (window.confirm(message)) {
            try { workspace.cutSubtitle(range); } catch (error) { toast(error.message, true); }
          }
        };
        actions.append(button);
      }
      row.append(actions);
      const text = row.querySelector('textarea');
      text.addEventListener('focus', () => { selectCaption(cue.id, true); propertyBefore = snapshot(); });
      text.addEventListener('input', () => { patch(cue.id, { text: text.value.slice(0, 5000) }); renderTimeline(); paint(); });
      text.addEventListener('blur', () => { flushProperties(); renderProperties(); });
      for (const input of row.querySelectorAll('input')) {
        input.addEventListener('change', () => {
          selectCaption(cue.id);
          editCaptionTime(cue.id, input.dataset.boundary, input.value);
          input.value = timeLabel(editFrames()[state.captions.find(c => c.id === cue.id)[input.dataset.boundary]]);
          renderProperties();
        });
        input.addEventListener('keydown', e => { if (e.key === 'Enter') input.blur(); });
      }
      list.append(row);
    }
  }
  for (const row of list.children) {
    const c = cues.find(c => c.id === row.dataset.id);
    row.classList.toggle('selected', c.id === state.selected);
    for (const b of row.querySelectorAll('.cue-edit-actions button')) b.disabled = !state.trim || !clipCaptionRange(c, state.trim);
    const text = row.querySelector('textarea'); if (document.activeElement !== text) text.value = c.text;
    for (const input of row.querySelectorAll('input')) if (document.activeElement !== input) input.value = timeLabel(editFrames()[c[input.dataset.boundary]]);
  }
}

function editCaptionTime(id, prop, raw) {
  const c = state.captions.find(c => c.id === id), value = parseTime(raw), frame = nearestFrame(editFrames(), value);
  if (!Number.isFinite(value) || value < 0 || value > timelineMeta().duration + .0005 || prop === 'startFrame' && frame >= c.endFrame || prop === 'endFrame' && frame <= c.startFrame) {
    toast('时间无效：开始须早于结束，范围须在视频内，最短为一帧。已保留原值。', true); return false;
  }
  change(() => patch(id, { [prop]: frame }));
  return true;
}

function subtitleFromCue(cue, frames = editFrames()) {
  const startFrame = clamp(nearestFrame(frames, cue.start), state.trim.startFrame, state.trim.endFrame);
  const endFrame = clamp(nearestFrame(frames, cue.end), state.trim.startFrame, state.trim.endFrame);
  if (startFrame >= endFrame || cue.end <= frames[state.trim.startFrame] || cue.start >= frames[state.trim.endFrame]) return null;
  const c = newCaption(timelineMeta(), startFrame);
  const style = state.captions.find(c => c.kind === 'subtitle');
  if (style && state.subtitleShared) {
    for (const key of Object.keys(c)) if (!['id', 'text', 'startFrame', 'endFrame'].includes(key)) c[key] = style[key];
  }
  return { ...c, kind: 'subtitle', text: cue.text, startFrame, endFrame };
}

function appendSubtitles(cues, frames) {
  const captions = cues.map(c => subtitleFromCue(c, frames)).filter(Boolean);
  if (!captions.length) throw new Error('当前保留的视频区间内没有可用字幕。');
  if (state.captions.length + state.pictures.length + captions.length > 300) throw new Error('当前最多支持 300 条文字和字幕，请减少数量后重试。');
  change(() => {
    state.captions.push(...captions); state.selected = captions[0].id;
    state.panel = 'subtitle'; state.subtitleTab = 'content';
  });
  seekFrame(captions[0].startFrame, true);
  toast(`已添加 ${captions.length} 条字幕，可编辑内容、时间和样式。`);
}

function addSubtitle() {
  if (!state.meta || state.busy) return;
  pause();
  const cues = state.captions.filter(c => c.kind === 'subtitle').sort((a, b) => a.startFrame - b.startFrame);
  let start = clamp(state.frame, state.trim.startFrame, state.trim.endFrame);
  for (const c of cues) if (c.startFrame <= start && start < c.endFrame) start = c.endFrame;
  if (start >= state.trim.endFrame) return toast('结尾没有可用时间，请将播放线移到空白区间。', true);
  let end = clamp(nearestFrame(editFrames(), editFrames()[start] + 3), start + 1, state.trim.endFrame);
  const next = cues.find(c => c.startFrame > start); if (next) end = Math.min(end, next.startFrame);
  const caption = subtitleFromCue({ start: editFrames()[start], end: editFrames()[end], text: '' });
  if (state.captions.length + state.pictures.length >= 300) return toast('当前最多支持 300 条文字和字幕。', true);
  change(() => { state.panel = 'subtitle'; state.subtitleTab = 'content'; state.captions.push(caption); state.selected = caption.id; });
  seekFrame(start, true);
  $('subtitle-cues').querySelector(`[data-id="${caption.id}"] textarea`).focus({ preventScroll: true });
}

async function importSubtitles(file) {
  if (!file || !state.meta || state.busy) return;
  if (!/\.(srt|vtt)$/i.test(file.name) || file.size > 2 * 1024 * 1024) return toast('请选择不超过 2 MB 的 SRT / VTT 字幕文件。', true);
  try {
    const bytes = await file.arrayBuffer();
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { text = new TextDecoder('gb18030').decode(bytes); }
    appendSubtitles(parseSubtitles(text));
  } catch (error) { toast(error.message, true); }
}

async function transcribe() {
  if (!state.meta || state.busy) return;
  flushProperties(); pause();
  processing('正在自动识别字幕', '正在读取声音，随后在本机识别语音…', true);
  try {
    const progress = event => {
      if (event.detail) $('processing-detail').textContent = event.detail;
      if (event.percent !== undefined) { $('progress-fill').style.width = event.percent+'%'; $('progress-label').textContent = event.percent+'%'; }
    };
    const language = $('recognition-language').value;
    let result;
    if (state.sequence) result = await workspace.recognize(language, progress);
    else {
      const header = new TextEncoder().encode(JSON.stringify({ videoSize: state.file.size, trim: state.trim, language }));
      const prefix = new ArrayBuffer(8); new DataView(prefix).setBigUint64(0, BigInt(header.length));
      const response = await fetch('/api/transcribe', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: new Blob([prefix, header, state.file]) });
      result = await readEvents(response, progress);
    }
    if (!result.cues.length) throw new Error('未检测到可识别的语音，请检查音轨或选择正确的语言。');
    closeProcessing(); appendSubtitles(result.cues, state.meta.frames);
  } catch (error) { closeProcessing(); toast(error.message, true); }
}

function fitStage() {
  if (!state.meta) return;
  const area = $('preview-area');
  const style = getComputedStyle(area);
  const aw = area.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const ah = area.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
  const ratio = state.meta.width * state.meta.sar / state.meta.height;
  const w = Math.min(aw, ah * ratio), h = w / ratio;
  $('stage').style.width = `${w}px`; $('stage').style.height = `${h}px`;
  paint();
}

function paint(clock) {
  if (!state.meta) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  workspace.paintTransition(previewFrame(), typeof clock === 'number' ? clock : undefined);
  workspace.paintPictures(ctx, previewFrame(), true);
  for (const c of state.captions) if (visible(c, previewFrame())) paintCaption(ctx, c);
  regions.preview(ctx, previewFrame());
  const c = selected();
  $('stage-tip').hidden = !c || !visible(c, previewFrame()) || state.playing;
  if (!c || !visible(c, previewFrame()) || state.playing || !$('inline-text').hidden) return;
  const box = layoutText(ctx, c), scale = canvas.clientWidth / canvas.width;
  const radius = 4 / scale, gap = 26 / scale;
  ctx.save(); ctx.translate(c.x, c.y); ctx.rotate(c.rotation * Math.PI / 180);
  ctx.strokeStyle = '#adf4d7'; ctx.fillStyle = '#163a2b'; ctx.lineWidth = 1 / scale;
  ctx.strokeRect(-box.width / 2, -box.height / 2, box.width, box.height);
  ctx.beginPath(); ctx.moveTo(0, -box.height / 2); ctx.lineTo(0, -box.height / 2 - gap); ctx.stroke();
  for (const [x, y] of [[-box.width/2,-box.height/2],[box.width/2,-box.height/2],[-box.width/2,box.height/2],[box.width/2,box.height/2],[-box.width/2,0],[box.width/2,0]]) {
    ctx.fillRect(x-radius, y-radius, radius*2, radius*2); ctx.strokeRect(x-radius, y-radius, radius*2, radius*2);
  }
  ctx.beginPath(); ctx.arc(0, -box.height / 2 - gap, radius*1.3, 0, Math.PI*2); ctx.fill(); ctx.stroke();
  ctx.restore();
}

function updateTime() {
  if (!state.meta) return;
  const time = editFrames()[state.frame];
  $('current-time').textContent = timeLabel(time);
  $('total-time').textContent = timeLabel(timelineMeta().duration);
  $('frame-number').textContent = state.frame === state.trim.endFrame ? '片段结束' : `第 ${state.frame + 1} / ${state.meta.frameCount} 帧`;
  $('playhead').style.left = `${time * pixelsPerSecond}px`;
  $('playhead').hidden = false;
  const play = $('play'), label = state.playing ? '暂停' : '播放';
  // Keep the pressed DOM node alive between pointerdown and pointerup.
  if (play.getAttribute('aria-label') !== label) {
    play.classList.toggle('playing', state.playing);
    play.innerHTML = icon(state.playing ? 'pause' : 'play');
    play.setAttribute('aria-label', label);
  }
  const cut = state.playing ? -1 : workspace.clipRows().findIndex(row => row.first === state.frame);
  $('timeline-status').textContent = state.playing ? '播放中' : state.frame === state.trim.endFrame ? '片段结束' : cut >= 0 ? `第 ${cut + 1} 段起点` : '准备就绪';
  $('prev-cut').disabled = state.busy || state.frame === 0;
  $('next-cut').disabled = state.busy || state.frame === state.meta.frameCount;
}

function scrollToHead() {
  const scroll = $('timeline-scroll'), x = editFrames()[state.frame] * pixelsPerSecond;
  scroll.scrollLeft = timelineScrollTarget(x, scroll.scrollLeft, scroll.clientWidth, scroll.scrollWidth);
}

// Seek inside the requested frame, not on a decoder rounding boundary. The
// state still stores that frame's exact boundary and all edits use its index.
function seekFrame(frame, autoScroll = false) {
  if (!state.meta) return;
  pause();
  regions.cancel();
  const previous = state.frame;
  state.frame = clamp(frame, 0, state.meta.frameCount);
  if (previous !== state.frame) drafts.changed();
  const index = state.frame === state.trim.endFrame ? state.trim.endFrame - 1 : Math.min(state.frame, state.meta.frameCount - 1);
  if (state.sequence) {
    workspace.show(index); updateTime(); paint();
    if (autoScroll) scrollToHead();
    return;
  }
  const start = state.meta.frames[index], end = state.meta.frames[index + 1];
  const duration = Number.isFinite(video.duration) ? video.duration : state.meta.duration;
  pendingSeek = Math.max(0, Math.min(duration - .000001, start + Math.min((end - start) * .1, .001)));
  requestSeek();
  updateTime(); paint();
  if (autoScroll) scrollToHead();
}

function requestSeek() {
  // Finish the current decode before seeking to the latest pointer position.
  // Reassigning currentTime on every move otherwise cancels every preview.
  if (pendingSeek === null || seekTarget !== null || video.seeking || video.readyState === 0) return;
  const target = pendingSeek; pendingSeek = null;
  if (Math.abs(video.currentTime - target) < 1e-7 && video.readyState >= 2) return;
  seekTarget = target;
  video.currentTime = target;
}

function pause() {
  if (state.playing) drafts.changed();
  auditionEnd = null;
  clearTimeout(playbackStopTimer);
  workspace.music.stop();
  if (state.sequence) workspace.stop();
  playbackRequest++;
  video.pause(); state.playing = false; updateTime(); paint();
}

async function togglePlayback() {
  if (!state.meta || state.busy) return;
  finishInline(); regions.cancel();
  if (!state.playing) {
    if (state.ducking && state.music.length && workspace.music.missingSpeech().length) {
      processing('正在检测主轨人声', '正在读取原声…');
      try { await workspace.music.ensureSpeech(); drafts.changed(); }
      catch (error) { toast(error.message, true); return; }
      finally { closeProcessing(); }
    } else workspace.music.prepare();
  }
  if (state.sequence) {
    if (state.playing) { pause(); seekFrame(state.frame); return; }
    if (state.frame < state.trim.startFrame || state.frame >= state.trim.endFrame) seekFrame(state.trim.startFrame);
    state.playing = true; updateTime(); paint();
    await workspace.play(state.frame, playbackEnd(), timelineMeta(), (frame, clock) => {
      if (state.music.length) {
        if (clock === null) workspace.music.stop();
        else workspace.music.sync(clock);
      }
      state.frame = frame; updateTime(); paint(clock); scrollToHead();
    }, finishPlayback, error => { pause(); toast(error.message, true); });
    return;
  }
  if (state.playing || !video.paused) {
    pause(); seekFrame(displayedFrame(state.meta.frames, video.currentTime));
  } else {
    if (state.frame < state.trim.startFrame || state.frame >= state.trim.endFrame) seekFrame(state.trim.startFrame, true);
    const request = ++playbackRequest;
    state.playing = true; updateTime(); paint();
    try {
      while (video.seeking || seekTarget !== null || pendingSeek !== null) {
        const event = video.readyState === 0 ? 'loadedmetadata' : 'seeked';
        await new Promise(resolve => video.addEventListener(event, resolve, { once: true }));
        if (request !== playbackRequest) return;
      }
      if (request !== playbackRequest) return;
      video.playbackRate = speedAt(state.speeds, state.frame);
      workspace.syncAudio();
      await video.play();
      if (request === playbackRequest) schedulePlaybackRate();
    } catch {
      if (request !== playbackRequest) return;
      state.playing = false; updateTime(); paint();
      toast('浏览器无法播放此视频，请转换为 H.264 编码的 MP4 后重试。', true);
    }
  }
}

function playbackFrame(time) {
  if (!state.meta || seekTarget !== null) return;
  if (time >= state.meta.frames[playbackEnd()] - 1e-7) { finishPlayback(); return; }
  state.frame = Math.min(state.meta.frameCount - 1, displayedFrame(state.meta.frames, time));
  if (video.playbackRate !== speedAt(state.speeds, state.frame)) schedulePlaybackRate();
  updateTime(); paint(); if (state.playing) scrollToHead();
}
function schedulePlaybackRate() {
  clearTimeout(playbackStopTimer);
  if (!state.playing) return;
  const time = video.currentTime, frames = state.meta.frames;
  if (time >= frames[playbackEnd()] - .0001) return finishPlayback();
  const frame = displayedFrame(frames, time + .000001);
  const rate = speedAt(state.speeds, frame);
  video.playbackRate = rate;
  const boundaries = [playbackEnd(), ...state.speeds.flatMap(s => [s.startFrame, s.endFrame])];
  const next = Math.min(...boundaries.filter(f => frames[f] > time + .000001 && f <= playbackEnd()).map(f => frames[f]));
  workspace.syncAudio();
  const audio = state.clips[0]?.audio;
  if (state.music.length) {
    if (video.readyState < 3 || video.seeking || video.paused) workspace.music.stop();
    else workspace.music.sync(editFrames()[frame] + (time - frames[frame]) / (time < frames[0] ? 1 : rate));
  }
  const delay = (next - time) / rate * 1000;
  playbackStopTimer = setTimeout(schedulePlaybackRate, Math.max(10, state.music.length || audio?.fadeIn || audio?.fadeOut ? Math.min(delay, 16) : delay));
}
function finishPlayback() {
  if (!state.meta) return;
  const end = playbackEnd();
  pause(); seekFrame(end, true);
}
if ('requestVideoFrameCallback' in video) {
  const callback = (_, info) => { if (state.playing && !state.sequence) playbackFrame(info.mediaTime); video.requestVideoFrameCallback(callback); };
  video.requestVideoFrameCallback(callback);
} else video.addEventListener('timeupdate', () => { if (state.playing && !state.sequence) playbackFrame(video.currentTime); });
video.addEventListener('loadedmetadata', requestSeek);
video.addEventListener('seeked', () => {
  seekTarget = null;
  requestSeek();
});
video.addEventListener('ended', () => { if (!state.sequence) finishPlayback(); });
video.addEventListener('error', () => { if (state.meta) toast('此 MP4 的编码无法在当前浏览器播放，建议使用 H.264 / AAC 编码。', true); });

function selectCaption(id, jump = false) {
  flushProperties(); pause(); state.selected = id;
  const c = selected();
  if (c) state.panel = c.kind === 'subtitle' ? 'subtitle' : 'text';
  if (jump && c && !visible(c, state.frame)) seekFrame(c.startFrame, true);
  render();
}

function addCaption(endLimit = state.trim?.endFrame) {
  if (!state.meta || state.busy) return;
  pause();
  if (state.frame < state.trim.startFrame || state.frame >= state.trim.endFrame) return toast('请先定位到保留的视频区间，再添加文本。', true);
  state.panel = 'text';
  const c = clipCaptionRange(newCaption(timelineMeta(), state.frame), { ...state.trim, endFrame: endLimit });
  if (state.captions.length + state.pictures.length >= 300) return toast('首版最多支持 300 个文本。', true);
  change(() => { state.captions.push(c); state.selected = c.id; });
}

function pasteCaption() {
  if (!state.meta || !state.clipboard || state.busy) return;
  if (state.frame < state.trim.startFrame || state.frame >= state.trim.endFrame) return toast('请先定位到保留的视频区间，再粘贴文本。', true);
  const copy = copyCaption(state.clipboard, timelineMeta(), state.frame);
  if (!copy) return toast('剩余不足一帧，无法粘贴；请先移动到有效画面。', true);
  if (state.captions.length + state.pictures.length >= 300) return toast('首版最多支持 300 个文本。', true);
  const clipped = clipCaptionRange(copy.caption, state.trim);
  copy.shortened ||= clipped.endFrame !== copy.caption.endFrame;
  pause(); change(() => { state.captions.push(clipped); state.selected = clipped.id; state.panel = clipped.kind === 'subtitle' ? 'subtitle' : 'text'; });
  toast(copy.shortened ? '已粘贴；超出结尾的部分已自动缩短。' : '已在当前帧粘贴独立副本。');
}

function deleteCaption() {
  if (!selected() || state.busy) return;
  const subtitle = selected().kind === 'subtitle';
  change(() => {
    state.captions = state.captions.filter(c => c.id !== state.selected);
    state.selected = state.captions.filter(c => (c.kind === 'subtitle') === subtitle).at(-1)?.id || null;
  });
}

function restore(direction) {
  flushProperties(); pause();
  regions.clear();
  const next = history[direction](snapshot());
  const structureChanged = state.aspect !== (next.aspect ?? 'source') || state.sequence !== next.sequence || JSON.stringify(state.clips) !== JSON.stringify(next.clips);
  Object.assign(state, {ducking: !!next.ducking, music:next.music ?? [], musicId:next.musicId ?? null, effects: next.effects ?? [], effectId: next.effectId ?? null, sequence:next.sequence, aspect:next.aspect ?? 'source', clips:structureChanged ? next.clips : state.clips, clipId:next.clipId, pictures:next.pictures, pictureId:next.pictureId});
  if (structureChanged) {
    workspace.rebuild(); state.frame = clamp(state.frame, 0, state.meta?.frameCount ?? 0);
  }
  state.captions = next.captions; state.selected = next.selected; state.trim = next.trim; state.speeds = next.speeds; state.speedRange = next.speedRange;
  if (selected()) state.panel = selected().kind === 'subtitle' ? 'subtitle' : 'text';
  if (selected() && !visible(selected(), state.frame)) seekFrame(selected().startFrame, true);
  if (structureChanged) { seekFrame(state.frame); fitStage(); }
  renderKey = '';
  render(); drafts.changed();
}

function processing(title, detail, determinate = false) {
  state.busy = true; updateButtons();
  $('processing-title').textContent = title; $('processing-detail').textContent = detail;
  $('processing-actions').hidden = true;
  $('progress-fill').parentElement.classList.toggle('indeterminate', !determinate);
  $('progress-fill').style.width = '0%'; $('progress-label').textContent = determinate ? '0%' : '处理中…';
  if (!$('processing-dialog').open) $('processing-dialog').showModal();
}

function closeProcessing() {
  state.busy = false; updateButtons(); renderProperties(); $('processing-dialog').close();
}

async function ensureReady() {
  let health;
  try { health = await fetch('/api/health').then(r => r.json()); }
  catch { throw new Error('无法连接视频处理服务，请用 python3 -m server.app 启动工作台。'); }
  if (!health.ready) throw new Error(health.reason);
  if (!state.fontsReady) {
    try { await loadFonts(); state.fontsReady = true; }
    catch { throw new Error('内置中文字体尚未安装，请运行 python3 scripts/setup.py 后重试。'); }
  }
}

async function requestFiles(files) {
  if (state.busy || !files.length) return;
  if (files.some(file => !/\.mp4$/i.test(file.name))) return toast('请选择 MP4 视频。', true);
  if (files.some(file => !file.size || file.size > 1024 ** 3)) return toast('请选择非空且不超过 1 GB 的 MP4 文件。', true);
  if (!drafts.saved() && (state.effects.length || state.captions.length || isTrimmed() || state.speeds.length || workspace.dirty())) {
    pendingFiles = files; $('replace-dialog').showModal(); return;
  }
  await openFile(files);
}

async function prepareVideo(file) {
  let candidateURL;
  if (!file.size || file.size > 1024 ** 3 || !/\.mp4$/i.test(file.name)) throw new Error('请选择非空且不超过 1 GB 的 MP4 文件。');
  try {
    const response = await fetch('/api/analyze', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
    let meta, preview = file;
    if (response.headers.get('Content-Type')?.includes('application/x-subtitle-stream')) {
      $('processing-detail').textContent = '正在准备可变帧率视频的逐帧预览…';
      $('progress-fill').parentElement.classList.remove('indeterminate');
      preview = await readExport(response, percent => {
        $('progress-fill').style.width = `${percent}%`; $('progress-label').textContent = `${percent}%`;
      }, value => meta = value);
      if (!meta) throw new Error('视频帧信息不完整，请重试。');
    } else {
      meta = await response.json();
      if (!response.ok) throw new Error(meta.error || '无法解析视频。');
    }
    candidateURL = URL.createObjectURL(preview);
    // Validate browser decoding before replacing the current editing session.
    const test = document.createElement('video'); test.preload = 'auto'; test.muted = true;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { test.removeAttribute('src'); test.load(); reject(new Error('浏览器读取视频超时。')); }, 30000);
      test.onloadeddata = () => { clearTimeout(timer); test.removeAttribute('src'); test.load(); resolve(); };
      test.onerror = () => { clearTimeout(timer); reject(new Error('当前浏览器无法解码此 MP4，请使用 H.264 编码的视频。')); };
      test.src = candidateURL;
    });
    meta.minFrameDuration = Infinity;
    for (let i = 1; i < meta.frames.length; i++) meta.minFrameDuration = Math.min(meta.minFrameDuration, meta.frames[i] - meta.frames[i-1]);
    return {meta, url: candidateURL};
  } catch (error) {
    if (candidateURL) URL.revokeObjectURL(candidateURL);
    throw error;
  }
}

async function openFile(files) {
  pause(); processing('正在打开视频', '正在读取真实帧时间、画面和缩略图…');
  try {
    await ensureReady();
    const {picked, fresh} = await workspace.prepareVideos(files);
    try { await drafts.flush(); } catch (error) {
      for (const asset of fresh) URL.revokeObjectURL(asset.url);
      throw error;
    }
    const {file, url: candidateURL} = picked[0];
    drafts.detached(); $('burn-subtitles').checked = true;
    regions.clear(); state.effects = []; state.effectId = null;
    workspace.reset(picked);
    const meta = state.meta;
    state.file = file;
    state.captions = []; state.selected = null; state.frame = 0; state.clipboard = null; state.zoom = 0; state.fitTimeline = false;
    state.trim = { startFrame: 0, endFrame: meta.frameCount };
    state.speeds = []; state.speedRange = { startFrame: 0, endFrame: meta.frameCount }; state.speedSelecting = false; state.panel = state.sequence ? 'media' : 'text';
    video.playbackRate = 1;
    history.reset(); propertyBefore = null; renderKey = ''; $('zoom').value = 0;
    canvas.width = meta.width; canvas.height = meta.height;
    video.src = candidateURL; video.load(); seekTarget = null; pendingSeek = null;
    $('welcome').hidden = true; $('stage').hidden = false;
    $('filename').title = $('filename').textContent;
    $('video-info').textContent = `${meta.width} × ${meta.height} · ${meta.fps.toFixed(2)} fps · MP4`;
    $('resolution').textContent = `${meta.width} × ${meta.height}`;
    $('total-time').textContent = timeLabel(meta.duration);
    $('timeline-scroll').scrollLeft = 0;
    if (state.sequence) workspace.show(0);
    closeProcessing(); fitStage(); render();
    if (!state.sequence && meta.frames[0] > 0) video.addEventListener('loadeddata', () => {
      // An early click may already be waiting for play() to load the video.
      // Initial frame positioning must not cancel that playback request.
      if (!state.playing && video.paused) seekFrame(0);
    }, { once: true });
    toast('视频已就绪，定位画面后即可添加文本。');
  } catch (error) {
    closeProcessing(); toast(error.message, true);
  }
}

async function restoreDraft(project, files) {
  pause(); flushProperties(); processing('正在恢复草稿', '正在核对素材和剪辑时间…');
  try {
    await ensureReady();
    const original = await workspace.restoreMedia(project, files);
    regions.clear();
    Object.assign(state, {ducking: false,music:[],musicId:null,effects: [], effectId: null}, project.edit, { aspect: project.edit.aspect ?? 'source', file: original.file, clipboard: null, speedSelecting: false });
    state.frame = project.view.frame; state.zoom = project.view.zoom; state.fitTimeline = project.view.fitTimeline;
    state.panel = project.view.panel; state.snapping = project.view.snapping; state.subtitleShared = project.view.subtitleShared;
    $('burn-subtitles').checked = project.view.burnSubtitles;
    $('subtitle-shared').checked = state.subtitleShared; $('snap-toggle').setAttribute('aria-pressed', String(state.snapping));
    $('zoom').value = state.zoom;
    seekTarget = null; pendingSeek = null; history.reset(); propertyBefore = null; renderKey = '';
    video.playbackRate = 1; video.src = original.url; video.load();
    workspace.rebuild(); $('filename').title = original.name;
    if (state.meta) { fitStage(); seekFrame(state.frame, true); }
    render();
  } finally { closeProcessing(); }
}
function renderTrim() {
  if (!state.meta) return;
  $('video-range').hidden = false;
  const start = editFrames()[state.trim.startFrame], end = editFrames()[state.trim.endFrame];
  const left = start * pixelsPerSecond, right = end * pixelsPerSecond;
  $('video-range').style.left = `${left}px`; $('video-range').style.width = `${right - left}px`;
  $('trim-shade-left').style.width = `${left}px`;
  $('trim-shade-right').style.left = `${right}px`; $('trim-shade-right').style.width = `${(timelineMeta().duration - end) * pixelsPerSecond}px`;
  if (document.activeElement !== $('trim-start')) $('trim-start').value = timeLabel(start);
  if (document.activeElement !== $('trim-end')) $('trim-end').value = timeLabel(end);
  $('trim-summary').textContent = `保留 ${(end - start).toFixed(3)} 秒`;
  $('trim-reset').disabled = state.busy || !isTrimmed();
  $('zoom-fit').setAttribute('aria-pressed', String(state.fitTimeline));
  renderSpeed();
}

function renderSpeed() {
  const range = state.speedRange, frames = editFrames();
  $('speed-select').setAttribute('aria-pressed', String(state.speedSelecting));
  $('speed-range').hidden = !state.speedSelecting;
  if (!range) return;
  $('speed-range').style.left = `${frames[range.startFrame] * pixelsPerSecond}px`;
  $('speed-range').style.width = `${(frames[range.endFrame] - frames[range.startFrame]) * pixelsPerSecond}px`;
  if (document.activeElement !== $('speed-start')) $('speed-start').value = timeLabel(frames[range.startFrame]);
  if (document.activeElement !== $('speed-end')) $('speed-end').value = timeLabel(frames[range.endFrame]);
  $('speed-hint').textContent = state.speedSelecting ? '拖动视频选择区间，或拖动紫色手柄' : `${state.speeds.length} 个倍速片段 · 字幕随画面同步`;
  const container = $('speed-segments'), key = JSON.stringify(state.speeds) + ':' + pixelsPerSecond;
  if (container.dataset.key === key) return;
  container.dataset.key = key; container.replaceChildren();
  for (const segment of state.speeds) {
    const button = document.createElement('button'); button.textContent = `${segment.rate}x`;
    button.style.left = `${frames[segment.startFrame] * pixelsPerSecond}px`;
    button.style.width = `${(frames[segment.endFrame] - frames[segment.startFrame]) * pixelsPerSecond}px`;
    button.title = `${timeLabel(frames[segment.startFrame])} → ${timeLabel(frames[segment.endFrame])} · ${segment.rate}x`;
    button.addEventListener('pointerdown', e => e.stopPropagation());
    button.addEventListener('click', () => {
      pause(); state.speedSelecting = true; state.speedRange = { startFrame: segment.startFrame, endFrame: segment.endFrame };
      $('speed-rate').value = segment.rate; seekFrame(segment.startFrame, true); renderTimeline();
    });
    container.append(button);
  }
}

function startSpeedSelection(event, edge) {
  pause();
  const original = { ...state.speedRange };
  const anchor = clamp(nearestFrame(editFrames(), timelineTime(event)), state.trim.startFrame, state.trim.endFrame - 1);
  const move = pointer => {
    const frame = clamp(nearestFrame(editFrames(), timelineTime(pointer)), state.trim.startFrame, state.trim.endFrame);
    state.speedRange = edge ? trimBoundary(state.speedRange, edge, frame, state.trim.endFrame)
      : { startFrame: Math.min(anchor, Math.min(frame, state.trim.endFrame - 1)), endFrame: Math.max(anchor + 1, frame) };
    state.speedRange.startFrame = Math.max(state.trim.startFrame, state.speedRange.startFrame);
    seekFrame(edge === 'start' ? state.speedRange.startFrame : edge === 'end' ? state.speedRange.endFrame : frame);
    renderSpeed();
  };
  if (!edge) move(event);
  timelineDrag(event, move, canceled => { if (canceled) state.speedRange = original; renderSpeed(); });
}

function renderTimeline() {
  if (!state.meta) return;
  const scroll = $('timeline-scroll'), meta = timelineMeta();
  pixelsPerSecond = timelineScale(meta, scroll.clientWidth, state.zoom, state.fitTimeline);
  const width = Math.max(scroll.clientWidth, meta.duration * pixelsPerSecond + 32);
  renderTrim();
  const { rows, count } = arrangeTracks(state.captions);
  const windowKey = Math.floor(scroll.scrollLeft / 100);
  const key = `${state.musicId}:${JSON.stringify(state.music)}:${state.effectId}:${JSON.stringify(state.effects)}:${state.sequence}:${state.panel}:${state.clipId}:${state.pictureId}:${state.speedSelecting}:${JSON.stringify(state.pictures)}:${width}:${pixelsPerSecond}:${state.speeds.map(s => `${s.startFrame},${s.endFrame},${s.rate}`).join('|')}:${windowKey}:${state.trim.startFrame}:${state.trim.endFrame}:${state.captions.map(c => `${c.id}:${c.startFrame}:${c.endFrame}:${c.text}`).join('|')}:${state.selected}`;
  if (key === renderKey) { updateTime(); return; }
  renderKey = key;
  $('timeline-content').style.width = `${width}px`;
  const ruler = $('ruler'); ruler.replaceChildren();
  const steps = [.01, .02, .05, .1, .2, .5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600];
  const step = steps.find(s => s * pixelsPerSecond >= 65) || 3600;
  const left = Math.max(0, scroll.scrollLeft - 250), right = scroll.scrollLeft + scroll.clientWidth + 250;
  const firstTick = Math.floor(left / pixelsPerSecond / (step / 5)) * (step / 5);
  for (let time = firstTick; time <= Math.min(meta.duration + 1e-6, right / pixelsPerSecond); time += step / 5) {
    const tick = document.createElement('div'); tick.className = 'ruler-tick'; tick.style.left = `${time * pixelsPerSecond}px`;
    if (Math.abs(time / step - Math.round(time / step)) < .001) {
      const label = document.createElement('span'); label.textContent = step < 1 ? `${time.toFixed(2)}s` : timeLabel(time, false); tick.append(label);
    } else tick.classList.add('minor');
    ruler.append(tick);
  }
  $('video-track').style.width = `${meta.duration * pixelsPerSecond}px`;
  const guides = $('cut-guides'); guides.replaceChildren();
  for (const row of workspace.clipRows().slice(1)) {
    const x = meta.frames[row.first] * pixelsPerSecond;
    if (x < left || x > right) continue;
    const line = document.createElement('i');
    line.className = 'cut-guide'; line.style.left = x + 'px';
    guides.append(line);
  }
  workspace.drawTracks(pixelsPerSecond, left, right);
  regions.tracks(pixelsPerSecond, startClipDrag);
  const tracks = $('caption-tracks'); tracks.replaceChildren(); tracks.style.height = `${count * 40 + 13}px`;
  if (!state.captions.length) { const hint = document.createElement('span'); hint.className = 'empty-track-label'; hint.textContent = '点击「新建文本」，在当前帧添加字幕'; tracks.append(hint); }
  for (const c of state.captions) {
    const clip = document.createElement('div'); clip.className = 'caption-clip' + (c.kind === 'subtitle' ? ' subtitle-clip' : '') + (c.id === state.selected ? ' selected' : '') + (!clipCaptionRange(c, state.trim) ? ' excluded' : '');
    clip.dataset.id = c.id; clip.tabIndex = 0; clip.setAttribute('role', 'button');
    clip.setAttribute('aria-label', `字幕：${c.text || '空文本'}`);
    clip.title = `${c.text}\n${timeLabel(meta.frames[c.startFrame])} → ${timeLabel(meta.frames[c.endFrame])}`;
    clip.style.left = `${meta.frames[c.startFrame] * pixelsPerSecond}px`;
    clip.style.width = `${(meta.frames[c.endFrame] - meta.frames[c.startFrame]) * pixelsPerSecond}px`;
    clip.style.top = `${rows.get(c.id) * 40}px`;
    clip.innerHTML = '<div class="clip-handle left" data-edge="left"></div>' + icon('text') + '<span></span><div class="clip-handle right" data-edge="right"></div>';
    clip.querySelector('span').textContent = c.text || '空文本';
    clip.addEventListener('pointerdown', event => startClipDrag(event, c.id));
    clip.addEventListener('keydown', event => { if (event.key === 'Enter') { event.stopPropagation(); selectCaption(c.id, true); } });
    tracks.append(clip);
  }
  updateTime();
}

function pointerDrag(startEvent, move, finish) {
  const pointer = startEvent.pointerId;
  const onMove = event => { if (event.pointerId === pointer) move(event); };
  const onUp = event => {
    if (event.pointerId !== pointer) return;
    document.removeEventListener('pointermove', onMove); document.removeEventListener('pointerup', onUp); document.removeEventListener('pointercancel', onUp);
    finish(event.type === 'pointercancel');
    drafts.changed();
  };
  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onUp); document.addEventListener('pointercancel', onUp);
}

// Compare distances on the edited timeline in screen pixels, including VFR and speed changes.
function snapTargets(excludeId, includePlayhead = false, preciseMusic = false) {
  const targets = workspace.clipRows().map((row, i) => ({ frame: row.first, label: `第 ${i + 1} 段起点` }));
  targets.push({ frame: state.meta.frameCount, label: '主轨结束' });
  if (includePlayhead) targets.push({ frame: state.frame, label: '播放头' });
  for (const c of state.captions) {
    if (c.id === excludeId) continue;
    targets.push({ frame: c.startFrame, label: '文本开始' }, { frame: c.endFrame, label: '文本结束' });
  }
  for (const e of state.effects) {
    if (e.id !== excludeId) targets.push({frame:e.startFrame,label:'效果开始'}, {frame:e.endFrame,label:'效果结束'});
  }
  const frames = editFrames();
  for (const cue of state.music) {
    if (cue.id === excludeId) continue;
    for (const [sample, label] of [[cue.start, '配乐开始'], [cue.start + cue.length, '配乐结束']]) {
      const time = sample / musicSampleRate;
      if (time <= frames.at(-1)) targets.push({frame: nearestFrame(frames, time), label, time: preciseMusic ? time : undefined});
    }
  }
  if (isTrimmed()) targets.push({ frame: state.trim.startFrame, label: '裁剪开始' }, { frame: state.trim.endFrame, label: '裁剪结束' });
  return targets;
}

function closestSnap(times, targets, event, accepts = () => true) {
  if (!state.snapping || event.altKey) return null;
  const frames = editFrames();
  let best = null, distance = Infinity;
  for (const target of targets) {
    const time = target.time ?? frames[target.frame];
    for (let i = 0; i < times.length; i++) {
      const gap = Math.abs(time - times[i]) * pixelsPerSecond;
      if (gap <= 8 && gap < distance && accepts(target.frame, i, time)) {
        best = { ...target, edgeIndex: i }; distance = gap;
      }
    }
  }
  return best;
}

function showSnap(target) {
  const guide = $('snap-guide');
  guide.hidden = !target;
  if (!target) return;
  const t = target.time ?? editFrames()[target.frame], x = t * pixelsPerSecond, scroll = $('timeline-scroll');
  guide.style.left = x + 'px';
  guide.firstElementChild.textContent = target.label + ' · ' + timeLabel(t);
  guide.classList.toggle('label-left', x - scroll.scrollLeft > scroll.clientWidth / 2);
}

function startClipDrag(event, id, effect = false) {
  if (state.busy || event.button !== 0) return;
  event.preventDefault(); event.stopPropagation();
  const edge = event.target.dataset.edge, startX = event.clientX;
  $('timeline-content').focus({ preventScroll: true });
  if (effect) regions.select(state.effects.find(e => e.id === id));
  else selectCaption(id);
  const before = snapshot(), initial = {...(effect ? regions.current() : selected())}, meta = timelineMeta(), frames = meta.frames;
  const start = frames[initial.startFrame], end = frames[initial.endFrame], duration = end - start;
  const scroll = $('timeline-scroll'), originalScroll = scroll.scrollLeft;
  const targets = snapTargets(id, true);
  let dragged = false;
  timelineDrag(event, move => {
    const dx = move.clientX - startX + scroll.scrollLeft - originalScroll;
    if (!dragged && Math.abs(dx) < 3) return;
    dragged = true;
    const delta = dx / pixelsPerSecond;
    let match, range;
    if (edge) {
      const left = edge === 'left' || edge === 'start', time = (left ? start : end) + delta;
      const min = left ? 0 : initial.startFrame + 1, max = left ? initial.endFrame - 1 : meta.frameCount;
      match = closestSnap([time], targets, move, f => f >= min && f <= max);
      range = { [left ? 'startFrame' : 'endFrame']: match?.frame ?? clamp(nearestFrame(frames, time), min, max) };
    } else {
      match = closestSnap([start + delta, end + delta], targets, move, (f, i) =>
        i === 0 ? f < meta.frameCount && frames[f] + duration <= meta.duration + 1e-7
                : f > 0 && frames[f] - duration >= frames[0] - 1e-7);
      if (match?.edgeIndex === 1) {
        range = { startFrame: Math.min(match.frame - 1, nearestFrame(frames, frames[match.frame] - duration)), endFrame: match.frame };
      } else {
        range = moveCaption(initial, meta, match?.frame ?? nearestFrame(frames, start + delta));
      }
    }
    if (effect) Object.assign(regions.current(), range); else patch(id, range);
    renderProperties(); renderTimeline(); paint(); showSnap(match);
  }, canceled => {
    showSnap(null);
    if (canceled) { if (effect) state.effects = before.effects; else { state.captions = before.captions; state.selected = before.selected; } }
    else if (dragged) record(before);
    else if (!visible(initial, state.frame)) seekFrame(initial.startFrame, true);
    render();
  });
}

function timelineTime(event) {
  const rect = $('timeline-content').getBoundingClientRect();
  return clamp((event.clientX - rect.left) / pixelsPerSecond, 0, timelineMeta().duration);
}
function timelineDrag(event, move, finish) {
  const content = $('timeline-content'), scroll = $('timeline-scroll');
  if (event.pointerId !== undefined) content.setPointerCapture(event.pointerId);
  let current = event, active = true, last;
  const tick = now => {
    if (!active) return;
    const seconds = last === undefined ? 0 : Math.min(.05, (now - last) / 1000); last = now;
    const rect = scroll.getBoundingClientRect(), margin = Math.min(48, rect.width / 4);
    let direction = 0;
    if (current.clientX < rect.left + margin) direction = -Math.min(1, (rect.left + margin - current.clientX) / margin);
    else if (current.clientX > rect.right - margin) direction = Math.min(1, (current.clientX - rect.right + margin) / margin);
    const previous = scroll.scrollLeft;
    scroll.scrollLeft += direction * 720 * seconds;
    if (scroll.scrollLeft !== previous) { renderTimeline(); move(current); }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  pointerDrag(event, next => { current = next; move(next); }, canceled => {
    active = false;
    if (event.pointerId !== undefined && content.hasPointerCapture(event.pointerId)) content.releasePointerCapture(event.pointerId);
    finish(canceled);
  });
}

function startVideoTrim(event, edge) {
  flushProperties(); pause();
  const before = snapshot();
  const move = pointer => {
    state.trim = trimBoundary(state.trim, edge, nearestFrame(editFrames(), timelineTime(pointer)), state.meta.frameCount);
    seekFrame(edge === 'start' ? state.trim.startFrame : state.trim.endFrame);
    renderTimeline(); renderTrim();
  };
  timelineDrag(event, move, canceled => {
    if (canceled) state.trim = before.trim;
    else record(before);
    render();
  });
}
$('timeline-content').addEventListener('pointerdown', event => {
  if (!state.meta || state.busy || event.button !== 0 || event.target.closest('.caption-clip')) return;
  event.preventDefault(); finishInline();
  $('timeline-content').focus({ preventScroll: true });
  const handle = event.target.closest('[data-trim-edge]');
  if (handle) { startVideoTrim(event, handle.dataset.trimEdge); return; }
  if (state.speedSelecting && event.target.closest('#video-track')) {
    startSpeedSelection(event, event.target.closest('[data-speed-edge]')?.dataset.speedEdge); return;
  }
  const targets = snapTargets();
  const scrub = pointer => {
    const t = timelineTime(pointer), match = closestSnap([t], targets, pointer);
    seekFrame(match?.frame ?? nearestFrame(editFrames(), t));
    showSnap(match);
  };
  scrub(event);
  timelineDrag(event, scrub, () => showSnap(null));
});

function stagePoint(event) {
  const rect = canvas.getBoundingClientRect();
  return { x: (event.clientX - rect.left) / rect.width * canvas.width, y: (event.clientY - rect.top) / rect.height * canvas.height };
}

function hitCaption(point) {
  for (const c of [...state.captions].reverse()) {
    if (!visible(c, state.frame)) continue;
    const p = localPoint(c, point.x, point.y), box = layoutText(ctx, c);
    if (Math.abs(p.x) <= box.width / 2 && Math.abs(p.y) <= box.height / 2) return c;
  }
  return null;
}

function hitControl(c, point) {
  const p = localPoint(c, point.x, point.y), box = layoutText(ctx, c), scale = canvas.clientWidth / canvas.width;
  const radius = 11 / scale, gap = 26 / scale;
  if (Math.hypot(p.x, p.y + box.height / 2 + gap) < radius) return 'rotate';
  for (const x of [-box.width / 2, box.width / 2]) {
    for (const y of [-box.height / 2, box.height / 2]) if (Math.hypot(p.x - x, p.y - y) < radius) return 'scale';
    if (Math.hypot(p.x - x, p.y) < radius) return 'width';
  }
  return null;
}

// The canvas handles one-finger gestures itself. Keep a quick drag from turning
// into a native fling that consumes the next tap on a toolbar button.
canvas.addEventListener('touchmove', event => {
  if (event.touches.length === 1 && event.cancelable) event.preventDefault();
}, {passive: false});
canvas.addEventListener('pointerdown', event => {
  if (!state.meta || state.busy || event.button !== 0) return;
  event.preventDefault(); finishInline(); pause();
  canvas.focus({ preventScroll: true });
  const point = stagePoint(event), c = selected();
  if (regions.gesture(event, point) || state.panel === 'effects' || workspace.gesture(event, point)) return;
  const control = c && visible(c, state.frame) ? hitControl(c, point) : null;
  const hit = control ? c : hitCaption(point);
  if (!hit && workspace.panClip(event, point)) return;
  if (!hit) { state.selected = null; render(); return; }
  selectCaption(hit.id);
  const before = snapshot(), initial = structuredClone(hit), mode = control || 'move';
  const first = localPoint(initial, point.x, point.y);
  const angle = Math.atan2(point.y - initial.y, point.x - initial.x);
  pointerDrag(event, move => {
    const next = stagePoint(move);
    if (mode === 'move') patch(initial.id, { x: clamp(initial.x + next.x - point.x, 0, state.meta.width), y: clamp(initial.y + next.y - point.y, 0, state.meta.height) });
    if (mode === 'width') {
      const p = localPoint(initial, next.x, next.y);
      patch(initial.id, { width: clamp(Math.abs(p.x) * 2, 20, state.meta.width * 2) });
    }
    if (mode === 'scale') {
      const p = localPoint(initial, next.x, next.y), factor = clamp(Math.hypot(p.x, p.y) / Math.max(1, Math.hypot(first.x, first.y)), .1, 8);
      patch(initial.id, { width: clamp(initial.width * factor, 20, state.meta.width * 2), fontSize: clamp(initial.fontSize * factor, 8, 500), strokeWidth: Math.min(30, initial.strokeWidth * factor), letterSpacing: Math.min(100, initial.letterSpacing * factor) });
    }
    if (mode === 'rotate') {
      let rotation = initial.rotation + (Math.atan2(next.y - initial.y, next.x - initial.x) - angle) * 180 / Math.PI;
      rotation = ((rotation + 540) % 360) - 180;
      if (move.shiftKey) rotation = Math.round(rotation / 15) * 15;
      patch(initial.id, { rotation });
    }
    renderProperties(); paint();
  }, canceled => { if (canceled) { state.captions = before.captions; state.selected = before.selected; } else record(before); render(); });
});
canvas.addEventListener('pointermove', event => {
  if (!state.meta || state.playing || state.busy) return;
  const point = stagePoint(event), c = selected(), control = c && visible(c, state.frame) && hitControl(c, point);
  canvas.style.cursor = control === 'rotate' ? 'crosshair' : control === 'width' ? 'ew-resize' : control === 'scale' ? 'nwse-resize' : hitCaption(point) ? 'move' : workspace.canPan() ? 'grab' : 'default';
});
canvas.addEventListener('dblclick', event => {
  if (state.panel === 'effects') return;
  const c = hitCaption(stagePoint(event));
  if (!c || state.busy) return;
  selectCaption(c.id); inlineBefore = snapshot();
  const box = layoutText(ctx, c), sx = canvas.clientWidth / canvas.width, sy = canvas.clientHeight / canvas.height;
  const input = $('inline-text'); input.hidden = false; input.value = c.text;
  input.style.left = `${(c.x - box.width/2) * sx}px`; input.style.top = `${(c.y - box.height/2) * sy}px`;
  input.style.width = `${Math.max(80, box.width * sx)}px`; input.style.height = `${Math.max(60, box.height * sy)}px`;
  input.style.fontSize = `${Math.max(12, c.fontSize * sy)}px`; input.style.fontFamily = FONTS[c.font].family;
  input.style.transform = `rotate(${c.rotation}deg)`; input.style.textAlign = c.align;
  input.focus(); input.select(); paint();
});
$('inline-text').addEventListener('input', event => { if (selected()) { patch(state.selected, { text: event.target.value.slice(0, 5000) }); renderProperties(); renderTimeline(); paint(); } });
function finishInline() {
  if ($('inline-text').hidden) return;
  $('inline-text').hidden = true;
  const before = inlineBefore; inlineBefore = null;
  if (before) record(before);
  paint();
}
$('inline-text').addEventListener('blur', finishInline);
$('inline-text').addEventListener('keydown', event => { if (event.key === 'Escape' || (event.key === 'Enter' && (event.ctrlKey || event.metaKey))) { event.preventDefault(); finishInline(); canvas.focus(); } });

document.querySelectorAll('[data-prop]').forEach(input => {
  input.addEventListener('focus', () => { if (selected()) propertyBefore = snapshot(); });
  input.addEventListener('input', () => {
    const c = selected(); if (!c || state.busy) return;
    const prop = input.dataset.prop;
    let value = input.value;
    if (input.type === 'number' || input.type === 'range' || input.hasAttribute('data-number')) {
      if (!value.trim() || !Number.isFinite(Number(value))) return;
      value = Number(value);
      if (input.min && value < Number(input.min) || input.max && value > Number(input.max)) return;
      if (prop === 'width') value = clamp(value, 20, state.meta.width * 2);
      if (prop === 'x') value = clamp(value, 0, state.meta.width);
      if (prop === 'y') value = clamp(value, 0, state.meta.height);
    }
    if (!propertyBefore) propertyBefore = snapshot();
    const values = { [prop]: prop === 'text' ? value.slice(0, 5000) : value };
    if (prop === 'font') {
      if (!FONTS[value].italic) values.italic = false;
      if (!FONTS[value].weights.includes(c.weight)) values.weight = 400;
    }
    patch(c.id, values); renderProperties(); renderTimeline(); paint();
  });
  input.addEventListener('change', () => { if (propertyBefore) { record(propertyBefore); propertyBefore = null; } });
  input.addEventListener('blur', () => { if (propertyBefore) { record(propertyBefore); propertyBefore = null; } renderProperties(); });
});
document.querySelectorAll('[data-toggle]').forEach(button => button.addEventListener('click', () => {
  const c = selected(); if (c) change(() => patch(c.id, { [button.dataset.toggle]: !c[button.dataset.toggle] }));
}));
document.querySelectorAll('[data-align]').forEach(button => button.addEventListener('click', () => { const c = selected(); if (c) change(() => patch(c.id, { align: button.dataset.align })); }));

for (const [id, prop] of [['start-time', 'startFrame'], ['end-time', 'endFrame']]) {
  $(id).addEventListener('change', () => {
    const c = selected(); if (!c) return;
    editCaptionTime(c.id, prop, $(id).value);
    $(id).value = timeLabel(editFrames()[selected()[prop]]);
  });
  $(id).addEventListener('keydown', event => { if (event.key === 'Enter') event.target.blur(); });
}

async function exportVideo() {
  if (!state.meta || state.busy) return;
  flushProperties(); pause(); regions.cancel();
  processing('正在导出你的作品', '正在准备画面和片段原声…', true);
  try {
    await ensureReady();
    const captions = state.captions.filter(c => c.kind !== 'subtitle' || $('burn-subtitles').checked).map(c => clipCaptionRange(c, state.trim)).filter(Boolean), overlays = [];
    for (let i = 0; i < captions.length; i++) {
      const result = await captionPNG(captions[i], state.meta);
      if (result) overlays.push(result);
      $('progress-label').textContent = `准备文本 ${i + 1} / ${captions.length}`;
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
    await workspace.music.ensureSpeech();
    const soundtrack = workspace.music.pack();
    let body;
    if (state.sequence) body = workspace.sequenceRequest(overlays, soundtrack);
    else {
      overlays.unshift(...await workspace.pictureLayers());
      const effects = state.effects.map(e => ({kind:e.kind, startFrame:e.startFrame, endFrame:e.endFrame, ...pixelRect(e,state.meta)}));
      const header = new TextEncoder().encode(JSON.stringify({ effects, music: soundtrack.spec, audio:state.clips[0]?.audio, videoSize: state.file.size, trim: state.trim, speeds: state.speeds, overlays: overlays.map(({ blob, ...rest }) => rest) }));
      const prefix = new ArrayBuffer(8); new DataView(prefix).setBigUint64(0, BigInt(header.length));
      body = new Blob([prefix, header, state.file, ...overlays.map(x => x.blob), ...soundtrack.files]);
    }
    $('processing-detail').textContent = '正在合成 MP4，字幕将直接写入画面…';
    const response = await fetch(state.sequence ? '/api/sequence' : '/api/export', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body });
    if (!response.ok) { const error = await response.json(); throw new Error(error.error || '导出失败。'); }
    if (state.clips.some(c => c.transition) && response.headers.get('X-Frame-Transitions') !== '1') {
      await response.body?.cancel();
      throw new Error('当前服务尚未支持转场，请更新导出服务。');
    }
    if (soundtrack.spec?.duck?.length && response.headers.get('X-Frame-Ducking') !== '1') {
      await response.body?.cancel();
      throw new Error('当前服务尚未支持人声避让，请更新导出服务。');
    }
    if (soundtrack.spec && response.headers.get('X-Frame-Music') !== '1') {
      await response.body?.cancel();
      throw new Error('当前导出服务尚未支持配乐，请更新服务后重试。');
    }
    if (state.effects.length && response.headers.get('X-Frame-Region-Effects') !== '1') {
      await response.body?.cancel();
      throw new Error('当前导出服务尚未支持画面效果，请更新服务后重试。');
    }
    if (state.clips.some(c => hasAudioEdit(c.audio)) && response.headers.get('X-Frame-Clip-Audio') !== '1') {
      await response.body?.cancel();
      throw new Error('当前导出服务尚未支持片段原声，请更新服务后重试。');
    }
    const blob = await readExport(response, percent => {
      $('progress-fill').style.width = `${percent}%`; $('progress-label').textContent = `${percent}%`;
      if (percent === 100) $('processing-detail').textContent = '合成完成，正在接收视频…';
    });
    const url = URL.createObjectURL(blob), link = document.createElement('a');
    link.href = url; link.download = state.file.name.replace(/\.mp4$/i, '') + (state.aspect === 'source' ? '' : '_' + state.aspect.replace(':','x')) + (state.sequence || state.music.length || hasAudioEdit(state.clips[0]?.audio) || state.effects.length || state.pictures.length ? '_剪辑.mp4' : '_字幕.mp4');
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    closeProcessing(); toast('视频已导出。');
  } catch (error) {
    state.busy = false; updateButtons();
    $('processing-title').textContent = '导出未完成'; $('processing-detail').textContent = error.message;
    $('processing-actions').hidden = false; $('progress-label').textContent = '编辑内容仍保留，可以重试';
    $('progress-fill').parentElement.classList.remove('indeterminate');
  }
}

for (const id of ['open', 'welcome-open']) $(id).addEventListener('click', () => $('file-input').click());
$('aside-open').addEventListener('click', () => state.meta ? addCaption() : $('file-input').click());
$('file-input').addEventListener('change', event => { const files = [...event.target.files]; event.target.value = ''; requestFiles(files); });
$('replace-confirm').addEventListener('click', () => { $('replace-dialog').close(); const files = pendingFiles; pendingFiles = null; if (files) openFile(files); });
$('replace-cancel').addEventListener('click', () => { pendingFiles = null; $('replace-dialog').close(); });
$('replace-dialog').addEventListener('cancel', () => pendingFiles = null);
for (const id of ['add', 'timeline-add']) $(id).addEventListener('click', () => addCaption());
$('subtitles').addEventListener('click', () => {
  flushProperties(); state.panel = 'subtitle';
  const cue = state.captions.find(c => c.kind === 'subtitle' && visible(c, state.frame)) || state.captions.find(c => c.kind === 'subtitle');
  state.selected = cue?.id || null; render();
});
for (const id of ['subtitle-manual', 'subtitle-add']) $(id).addEventListener('click', addSubtitle);
$('subtitle-download').addEventListener('click', () => {
  try {
    flushProperties();
    const format = $('subtitle-format').value, data = subtitleFile(state.captions, editFrames(), state.trim, format);
    const url = URL.createObjectURL(new Blob([data], { type: format === 'vtt' ? 'text/vtt;charset=utf-8' : 'application/x-subrip;charset=utf-8' }));
    const a = document.createElement('a'); a.href = url; a.download = state.file.name.replace(/\.mp4$/i, '') + '.' + format;
    a.click(); setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (error) { toast(error.message, true); }
});
$('burn-subtitles').addEventListener('change', () => drafts.changed());
$('subtitle-import').addEventListener('click', () => $('subtitle-file').click());
$('subtitle-file').addEventListener('change', event => { importSubtitles(event.target.files[0]); event.target.value = ''; });
$('subtitle-auto').addEventListener('click', () => { $('recognition-options').hidden = !$('recognition-options').hidden; });
$('transcribe').addEventListener('click', transcribe);
for (const tab of ['content', 'style']) $(`subtitle-${tab}-tab`).addEventListener('click', () => { flushProperties(); state.subtitleTab = tab; renderProperties(); });
$('subtitle-shared').addEventListener('change', event => { state.subtitleShared = event.target.checked; drafts.changed(); });
$('speed-select').addEventListener('click', () => {
  pause(); state.speedSelecting = !state.speedSelecting;
  if (state.speedSelecting) {
    const startFrame = clamp(state.frame, state.trim.startFrame, state.trim.endFrame - 1);
    state.speedRange = { startFrame, endFrame: clamp(nearestFrame(editFrames(), editFrames()[startFrame] + 3), startFrame + 1, state.trim.endFrame) };
    $('speed-rate').value = speedAt(state.speeds, startFrame);
  }
  renderTimeline();
});
for (const [id, key] of [['speed-start', 'startFrame'], ['speed-end', 'endFrame']]) $(id).addEventListener('change', () => {
  const time = parseTime($(id).value), frame = nearestFrame(editFrames(), time);
  if (!Number.isFinite(time) || time < editFrames()[state.trim.startFrame] || time > editFrames()[state.trim.endFrame] + .0005 ||
      key === 'startFrame' && frame >= state.speedRange.endFrame || key === 'endFrame' && frame <= state.speedRange.startFrame) {
    toast('倍速范围须在保留片段内，且至少包含一帧。', true);
  } else { state.speedRange = { ...state.speedRange, [key]: frame }; state.speedSelecting = true; seekFrame(frame, true); }
  $(id).blur(); renderSpeed();
});
$('speed-apply').addEventListener('click', () => {
  pause();
  const range = clipCaptionRange(state.speedRange, state.trim), rate = Number($('speed-rate').value);
  if (!range) return toast('请选择保留视频内的倍速区间。', true);
  const speeds = setSpeed(state.speeds, range, rate);
  if (speeds.length > 100) return toast('最多支持 100 个倍速片段。', true);
  change(() => { state.speeds = speeds; state.speedRange = range; });
  toast(`已应用 ${rate}x，时间轴和字幕时间已同步更新。`);
});
$('speed-reset').addEventListener('click', () => { pause(); change(() => state.speeds = []); });
$('delete').addEventListener('click', deleteCaption);
$('duplicate').addEventListener('click', () => { if (selected()) { state.clipboard = structuredClone(selected()); pasteCaption(); } });
$('undo').addEventListener('click', () => restore('undo'));
$('redo').addEventListener('click', () => restore('redo'));
$('play').addEventListener('click', togglePlayback);
function jumpCut(direction) {
  const bounds = [...workspace.clipRows().map(row => row.first), state.meta.frameCount];
  const next = direction > 0 ? bounds.find(f => f > state.frame) : bounds.reverse().find(f => f < state.frame);
  if (next !== undefined) seekFrame(next, true);
}
function toggleSnap() {
  state.snapping = !state.snapping;
  $('snap-toggle').setAttribute('aria-pressed', String(state.snapping)); drafts.changed();
  if (!state.snapping) showSnap(null);
}
$('prev-cut').addEventListener('click', () => jumpCut(-1));
$('next-cut').addEventListener('click', () => jumpCut(1));
$('snap-toggle').addEventListener('click', toggleSnap);
$('clip-add-text').addEventListener('click', () => {
  const row = workspace.clipRows().find(r => r.clip.id === state.clipId);
  if (!row || state.busy) return;
  seekFrame(Math.max(row.first, state.trim.startFrame), true);
  addCaption(Math.min(row.last, state.trim.endFrame));
});
const timeInput = $('playhead-time-input');
$('edit-playhead').addEventListener('click', () => {
  pause();
  timeInput.value = timeLabel(editFrames()[state.frame]);
  $('edit-playhead').hidden = true; timeInput.hidden = false;
  timeInput.focus(); timeInput.select();
});
function finishTimeInput(commit) {
  if (timeInput.hidden) return;
  const time = parseTime(timeInput.value);
  timeInput.hidden = true; $('edit-playhead').hidden = false;
  if (!commit || !state.meta || state.busy) return;
  if (!Number.isFinite(time) || time < 0 || time > timelineMeta().duration + .0005) {
    toast('请输入序列内的时间，例如 00:02.500 或 2.5。', true); return;
  }
  seekFrame(nearestFrame(editFrames(), time), true);
}
timeInput.addEventListener('blur', () => finishTimeInput(true));
timeInput.addEventListener('keydown', event => {
  if (event.key !== 'Enter' && event.key !== 'Escape') return;
  event.preventDefault(); event.stopPropagation();
  finishTimeInput(event.key === 'Enter');
  $('timeline-content').focus({ preventScroll: true });
});
$('prev-frame').addEventListener('click', () => seekFrame(state.frame - 1, true));
$('next-frame').addEventListener('click', () => seekFrame(state.frame + 1, true));
$('mute').addEventListener('click', () => { video.muted = !video.muted; $('mute').innerHTML = icon(video.muted ? 'muted' : 'volume'); $('mute').setAttribute('aria-label', video.muted ? '开启预览声音' : '预览静音'); $('mute').setAttribute('aria-pressed', String(video.muted)); workspace.syncAudio(); });
$('zoom').addEventListener('input', event => { const time = editFrames()[state.frame]; state.fitTimeline = false; state.zoom = Number(event.target.value); drafts.changed(); renderTimeline(); $('timeline-scroll').scrollLeft = Math.max(0, time * pixelsPerSecond - $('timeline-scroll').clientWidth / 2); });
$('zoom-fit').addEventListener('click', () => { state.fitTimeline = !state.fitTimeline; state.zoom = 0; $('zoom').value = 0; drafts.changed(); renderTimeline(); $('timeline-scroll').scrollLeft = 0; });
for (const [id, edge] of [['trim-start','start'],['trim-end','end']]) {
  $(id).addEventListener('change', () => {
    const time = parseTime($(id).value);
    if (!Number.isFinite(time) || time < 0 || time > timelineMeta().duration) { toast('裁剪时间无效，已保留原值。', true); $(id).blur(); renderTrim(); return; }
    const frame = nearestFrame(editFrames(), time);
    if (edge === 'start' ? frame >= state.trim.endFrame : frame <= state.trim.startFrame) { toast('至少需要保留一帧，已保留原值。', true); $(id).blur(); renderTrim(); return; }
    change(() => { state.trim = trimBoundary(state.trim, edge, frame, state.meta.frameCount); });
    seekFrame(edge === 'start' ? state.trim.startFrame : state.trim.endFrame, true);
    $(id).blur(); renderTrim();
  });
}
$('trim-reset').addEventListener('click', () => { pause(); change(() => { state.trim = { startFrame: 0, endFrame: state.meta.frameCount }; }); });
$('timeline-scroll').addEventListener('scroll', () => { document.querySelector('.track-labels').style.setProperty('--track-scroll', -$('timeline-scroll').scrollTop + 'px'); renderTimeline(); }, { passive: true });
const aspectLabels = { '16:9': '横屏版', '9:16': '竖屏版', '1:1': '方形版' };
let suggestedVersionName;
function aspectDetails() {
  const ratio = $('aspect-ratio').value, size = workspace.versionSize(ratio);
  $('aspect-size').textContent = `成片尺寸 ${size.width} × ${size.height}`;
  const name = $('aspect-name');
  if (!name.value || name.value === suggestedVersionName) {
    const base = drafts.settings()?.name || state.file.name.replace(/\.mp4$/i, '');
    suggestedVersionName = base.slice(0, 73) + ' · ' + aspectLabels[ratio];
    name.value = suggestedVersionName;
  }
}
$('aspect-open').addEventListener('click', () => {
  flushProperties(); pause();
  $('aspect-ratio').value = state.meta.width * state.meta.sar >= state.meta.height ? '9:16' : '16:9';
  $('aspect-name').value = ''; $('aspect-error').textContent = '';
  $('aspect-cache').checked = drafts.settings()?.cacheVideos ?? true;
  $('aspect-fill').checked = true;
  aspectDetails(); $('aspect-dialog').showModal();
});
$('aspect-ratio').addEventListener('change', aspectDetails);
$('aspect-cancel').addEventListener('click', () => $('aspect-dialog').close());
$('aspect-create').addEventListener('click', async () => {
  const name = $('aspect-name').value.trim(), ratio = $('aspect-ratio').value;
  if (!name) { $('aspect-error').textContent = '请输入版本名称。'; $('aspect-name').focus(); return; }
  if (state.busy) return;
  const fill = $('aspect-fill').checked;
  processing('正在另存画幅版本', '正在保存原剪辑和新版本…');
  try {
    const edit = await drafts.createVersion(name, $('aspect-cache').checked, edit => workspace.versionEdit(edit, ratio, fill));
    Object.assign(state, edit, {panel: 'media', speedSelecting: false, clipboard: null});
    history.reset(); propertyBefore = null; renderKey = '';
    workspace.rebuild(); fitStage(); seekFrame(state.frame, true); render();
    $('aspect-dialog').close();
    toast(`已创建「${name}」，选中主轨片段即可调整取景。`);
  } catch (error) { $('aspect-error').textContent = error.message; }
  finally { closeProcessing(); }
});
$('fit').addEventListener('click', fitStage);
$('export').addEventListener('click', exportVideo);
$('processing-retry').addEventListener('click', exportVideo);
$('processing-close').addEventListener('click', closeProcessing);
$('processing-dialog').addEventListener('cancel', event => { if (state.busy) event.preventDefault(); });
document.querySelector('.tool-rail').addEventListener('click', event => {
  if (window.matchMedia?.('(max-width:780px)').matches &&
      event.target.closest('#media-tool,#music-tool,#effects-tool,#add,#subtitles')) {
    document.querySelector('.inspector').scrollIntoView({block: 'start'});
  }
});
$('shortcuts').addEventListener('click', () => $('shortcut-dialog').showModal());
$('shortcut-close').addEventListener('click', () => $('shortcut-dialog').close());

document.addEventListener('keydown', event => {
  if (state.busy || document.querySelector('dialog[open]')) return;
  const modifier = event.ctrlKey || event.metaKey, key = event.key.toLowerCase();
  if (modifier && key === 's' && state.file) {
    event.preventDefault(); if (!event.repeat) drafts.quickSave(); return;
  }
  if (event.key === 'Escape' && regions.cancel()) { event.preventDefault(); return; }
  if (editing(event.target)) return;
  if (modifier && key === 'z') { event.preventDefault(); restore(event.shiftKey ? 'redo' : 'undo'); return; }
  if (modifier && key === 'c' && selected()) { event.preventDefault(); state.clipboard = structuredClone(selected()); toast('字幕片段已复制，移动播放指针后粘贴。'); return; }
  if (modifier && key === 'v' && state.clipboard) { event.preventDefault(); pasteCaption(); return; }
  if (state.panel === 'music' && state.meta && ['Delete','Backspace'].includes(event.key)) { event.preventDefault(); workspace.music.remove(); return; }
  if (state.panel === 'effects' && state.meta && ['Delete','Backspace'].includes(event.key)) { event.preventDefault(); regions.remove(); return; }
  if (state.panel === 'media' && state.meta && (event.key === 'Delete' || event.key === 'Backspace')) {
    event.preventDefault(); workspace.remove(); return;
  }
  if (state.panel === 'media' && modifier && key === 'b' && state.meta) { event.preventDefault(); workspace.split(); return; }
  if (event.key === 'Delete' && selected()) { event.preventDefault(); deleteCaption(); return; }
  if (!state.meta) return;
  if (!modifier && !event.altKey && !event.shiftKey) {
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault(); jumpCut(event.key === 'ArrowUp' ? -1 : 1); return;
    }
    if (key === 's') { event.preventDefault(); if (!event.repeat) toggleSnap(); return; }
  }
  if (event.code === 'Space') { event.preventDefault(); togglePlayback(); }
  if (event.key === 'ArrowLeft') { event.preventDefault(); seekFrame(state.frame - 1, true); }
  if (event.key === 'ArrowRight') { event.preventDefault(); seekFrame(state.frame + 1, true); }
});

let dragDepth = 0;
document.addEventListener('dragenter', event => { if (event.dataTransfer.types.includes('Files') && !state.busy) { event.preventDefault(); dragDepth++; $('drop-overlay').hidden = false; } });
document.addEventListener('dragover', event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.dataTransfer.dropEffect = state.busy ? 'none' : 'copy'; } });
document.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('drop-overlay').hidden = true; });
document.addEventListener('drop', event => { event.preventDefault(); dragDepth = 0; $('drop-overlay').hidden = true; if (!state.busy) {
  const files = [...event.dataTransfer.files];
  if (!files.length) return;
  const videos = files.filter(f => /\.mp4$/i.test(f.name));
  if (videos.length === files.length) requestFiles(videos);
  else (async () => {
    if (videos.length) await workspace.importVideos(videos);
    const songs = files.filter(f => /\.(mp3|m4a|wav)$/i.test(f.name));
    const images = files.filter(f => !videos.includes(f) && !songs.includes(f));
    if (images.length) await workspace.importImages(images);
    for (const file of songs) await workspace.music.importFile(file);
  })().catch(error=>toast(error.message,true));
} });
new ResizeObserver(() => { fitStage(); renderTimeline(); }).observe($('preview-area'));
new ResizeObserver(() => renderTimeline()).observe($('timeline-scroll'));
window.addEventListener('beforeunload', event => { if (state.busy || (!drafts.saved() && (state.effects.length || state.captions.length || isTrimmed() || state.speeds.length || workspace.dirty()))) { event.preventDefault(); event.returnValue = ''; } });

workspace.bind();
loadFonts().then(() => { state.fontsReady = true; paint(); }).catch(() => {});
updateButtons();
