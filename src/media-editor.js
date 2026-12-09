import {
  arrangeTracks,
  clamp,
  clipCaptionRange,
  nearestFrame,
  displayedFrame,
  speedAt,
  timeLabel,
  visible
} from './core.js';
import { paintCaption } from './render.js';
import { readEvents } from './api.js';
import {
  editId,
  positions,
  sequenceMeta,
  remapRanges,
  sliceClips,
  insertAt,
  frameParts,
  SequencePlayer,
  sourceTime
} from './sequence.js';

const $ = (id) => document.getElementById(id);
const canvasBlob = (canvas, type = 'image/png') =>
  new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('无法生成图片。'))), type, 0.94)
  );
const newCanvas = (width, height) => Object.assign(document.createElement('canvas'), { width, height });
const fullRange = (count) => ({ startFrame: 0, endFrame: count });
const short = (value) => +value.toFixed(4);
function packet(header, blobs) {
  const data = new TextEncoder().encode(JSON.stringify(header)),
    prefix = new ArrayBuffer(8);
  new DataView(prefix).setBigUint64(0, BigInt(data.length));
  return new Blob([prefix, data, ...blobs]);
}

export function mediaEditor(state, ui) {
  const assets = new Map();
  const player = new SequencePlayer($('sequence-stage'));
  let original,
    rows = [],
    cover,
    draft,
    coverLoading = false,
    libraryVersion = 0;
  let listVersion = -1;
  const currentClip = () => state.clips.find((c) => c.id === state.clipId);
  const currentPicture = () => state.pictures.find((p) => p.id === state.pictureId);
  const offsetOf = (id) => rows.find((r) => r.clip.id === id)?.first ?? 0;
  const range = () => fullRange(state.meta.frameCount);
  const at = (frame) => rows.find((r) => frame < r.last) || rows.at(-1);
  const clipFor = (asset) => ({
    id: editId(),
    asset: asset.id,
    start: 0,
    end: asset.meta?.frameCount ?? 90,
    fit: 'contain'
  });
  const invoke =
    (action) =>
    async (...args) => {
      try {
        await action(...args);
      } catch (error) {
        ui.toast(error.message, true);
      }
    };
  function addAsset(asset) {
    asset.id = editId();
    assets.set(asset.id, asset);
    libraryVersion++;
    return asset;
  }
  function reset(file, url, meta) {
    player.reset();
    for (const asset of assets.values()) URL.revokeObjectURL(asset.url);
    assets.clear();
    cover = null;
    draft = null;
    original = addAsset({ file, name: file.name, url, meta });
    state.sequence = false;
    state.clips = [clipFor(original)];
    state.clipId = state.clips[0].id;
    state.pictures = [];
    state.pictureId = null;
    rows = positions(state.clips);
    $('sequence-stage').hidden = true;
    $('video').hidden = false;
  }
  function rebuild() {
    rows = positions(state.clips);
    $('welcome').hidden = rows.length > 0;
    $('stage').hidden = !rows.length;
    if (!rows.length) {
      player.reset();
      state.meta = null;
      $('playhead').hidden = true;
      $('snap-guide').hidden = true;
      for (const id of [
        'cut-guides',
        'main-clips',
        'picture-track',
        'caption-tracks',
        'video-thumbnails',
        'ruler',
        'speed-segments'
      ])
        $(id).replaceChildren();
      for (const id of ['picture-track', 'picture-track-label', 'video-range', 'speed-range'])
        $(id).hidden = true;
      for (const id of ['current-time', 'total-time']) $(id).textContent = '00:00.000';
      $('video-track').style.width = '0px';
      $('timeline-content').style.width = '100%';
      $('filename').textContent = '空序列';
      $('frame-number').textContent = '主轨为空';
      $('trim-summary').textContent = '从素材库追加片段';
      ui.invalidate();
      return;
    }
    state.meta = state.sequence ? sequenceMeta(state.clips, assets, original.meta) : original.meta;
    $('sequence-stage').hidden = !state.sequence;
    $('video').hidden = state.sequence;
    if (!state.sequence) player.stop();
    for (const key of ['width', 'height']) $('overlay')[key] = state.meta[key];
    $('filename').textContent = state.sequence ? '剪辑序列' : original.name;
    $('video-info').textContent =
      `${state.meta.width} × ${state.meta.height} · ${state.meta.fps.toFixed(2)} fps`;
    $('resolution').textContent = `${state.meta.width} × ${state.meta.height}`;
    ui.invalidate();
  }
  function selectMedia() {
    ui.flush();
    ui.pause();
    state.selected = null;
    state.panel = 'media';
    ui.render();
  }
  function applyClips(next, id, frame, playheadTime) {
    if (next.length > 400) throw new Error('主轨最多支持 400 个片段。');
    if (next.reduce((n, c) => n + c.end - c.start, 0) > 1000000)
      throw new Error('序列过长，请减少片段后重试。');
    const previousMeta = state.meta;
    const captions = remapRanges(state.captions, state.clips, next);
    const pictures = remapRanges(state.pictures, state.clips, next);
    const speeds = remapRanges(state.speeds, state.clips, next);
    if (captions.length + pictures.length > 300 || speeds.length > 100)
      throw new Error('分割后的字幕、贴图或倍速区间超过上限。');
    ui.flush();
    ui.pause();
    ui.change(() => {
      state.captions = captions;
      state.pictures = pictures;
      state.speeds = speeds;
      state.sequence = true;
      state.clips = next.map(({ from, ...clip }) => clip);
      state.clipId = next.some((c) => c.id === id) ? id : (next[0]?.id ?? null);
      state.pictureId = null;
      state.selected = null;
      state.panel = 'media';
      rebuild();
      state.speedSelecting = false;
      if (!state.meta) {
        state.frame = 0;
        state.trim = null;
        state.speedRange = null;
        return;
      }
      if (
        previousMeta &&
        (previousMeta.width !== state.meta.width || previousMeta.height !== state.meta.height)
      ) {
        const sx = state.meta.width / previousMeta.width,
          sy = state.meta.height / previousMeta.height;
        for (const text of captions) {
          text.x *= sx;
          text.y *= sy;
          text.width *= sx;
          text.fontSize *= sy;
        }
        for (const p of pictures) {
          p.x = Math.round(p.x * sx);
          p.y = Math.round(p.y * sy);
          p.width = clamp(Math.round(p.width * sx), 1, state.meta.width - p.x);
          p.height = clamp(Math.round(p.height * sy), 1, state.meta.height - p.y);
        }
      }
      state.trim = range();
      state.speedRange = range();
      state.frame =
        playheadTime === undefined
          ? clamp(frame ?? offsetOf(state.clipId), 0, state.meta.frameCount)
          : nearestFrame(ui.frames(), playheadTime);
    });
    ui.seek(state.frame, true);
    ui.fit();
  }
  const retained = () =>
    state.trim ? sliceClips(state.clips, state.trim.startFrame, state.trim.endFrame) : [];
  function split() {
    const frame = state.frame - state.trim.startFrame,
      clips = retained();
    if (!positions(clips).some((r) => r.first < frame && frame < r.last))
      throw new Error('请将播放头移到片段内部。');
    const next = insertAt(clips, frame, []);
    applyClips(next, next.find((c) => c.from)?.id, frame);
  }
  function moveClip(id, delta) {
    const list = retained(),
      index = list.findIndex((c) => c.id === id);
    const dest = clamp(index + delta, 0, list.length - 1);
    if (index < 0 || index === dest) return;
    list.splice(dest, 0, list.splice(index, 1)[0]);
    applyClips(list, id);
  }
  function remove() {
    if (currentPicture()) {
      ui.change(() => {
        state.pictures = state.pictures.filter((p) => p.id !== state.pictureId);
        state.pictureId = null;
      });
    } else {
      const index = offsetOf(state.clipId) - state.trim.startFrame;
      applyClips(
        retained().filter((c) => c.id !== state.clipId),
        null,
        Math.max(0, index)
      );
    }
  }
  function editClip(key, value, playheadTime) {
    const clips = retained(),
      clip = clips.find((c) => c.id === state.clipId);
    if (!clip) throw new Error('请先在主轨选中保留的片段。');
    if (key === 'fit') clip.fit = value;
    else {
      const asset = assets.get(clip.asset);
      if (!Number.isFinite(value) || value < 0 || value > (asset.meta?.duration ?? 7200))
        throw new Error('素材时间超出范围。');
      clip[key] = asset.meta ? nearestFrame(asset.meta.frames, value) : Math.round(value * 30);
      if (clip.end <= clip.start) throw new Error('片段至少需要保留一帧。');
    }
    applyClips(clips, clip.id, undefined, playheadTime);
  }
  function budget(files) {
    const size = [...assets.values()].reduce((n, a) => n + a.file.size, 0);
    if (files.reduce((n, f) => n + f.size, size) > 1024 ** 3) throw new Error('当前素材库合计最多 1 GB。');
  }
  async function sameVideo(a, b) {
    if (a === b) return true;
    if (a.size !== b.size || a.name !== b.name) return false;
    const chunk = 1024 * 1024;
    for (let offset = 0; offset < a.size; offset += chunk) {
      const [left, right] = await Promise.all(
        [a, b].map((file) => file.slice(offset, offset + chunk).arrayBuffer())
      );
      const bytes = new Uint8Array(right);
      if (!new Uint8Array(left).every((v, i) => bytes[i] === v)) return false;
    }
    return true;
  }
  async function importVideos(files) {
    if (!files.length || state.busy) return;
    if (!original) {
      await ui.open(files[0]);
      if (!state.meta) return;
      files = files.slice(1);
      if (!files.length) {
        selectMedia();
        return;
      }
    }
    ui.pause();
    ui.processing('正在追加视频', '读取素材帧时间与缩略图…');
    const staged = [],
      additions = [];
    try {
      for (const file of files) {
        if (!/\.mp4$/i.test(file.name)) throw new Error('请选择 MP4 视频。');
        let asset;
        for (const candidate of assets.values()) {
          if (candidate.meta && (await sameVideo(candidate.file, file))) {
            asset = candidate;
            break;
          }
        }
        if (!asset) {
          budget([file]);
          const { meta, url } = await ui.prepare(file);
          asset = addAsset({ file, name: file.name, meta, url });
          staged.push(asset);
        }
        additions.push(clipFor(asset));
      }
      applyClips([...retained(), ...additions], additions[0].id);
    } catch (err) {
      for (const a of staged) {
        assets.delete(a.id);
        URL.revokeObjectURL(a.url);
      }
      libraryVersion++;
      throw err;
    } finally {
      ui.close();
      ui.render();
    }
  }
  async function loadImage(file) {
    if (!file || (!/image\/(png|jpeg)/.test(file.type) && !/\.(png|jpe?g)$/i.test(file.name)))
      throw new Error('请选择 PNG 或 JPG 图片。');
    if (file.size > 64 * 1024 ** 2) throw new Error('图片大小上限为 64 MB。');
    const image = new Image(),
      url = URL.createObjectURL(file);
    try {
      image.src = url;
      await image.decode();
      const scale = Math.min(1, 4096 / Math.max(image.naturalWidth, image.naturalHeight));
      const canvas = newCanvas(
        Math.max(1, Math.round(image.naturalWidth * scale)),
        Math.max(1, Math.round(image.naturalHeight * scale))
      );
      canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
      return canvas;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  async function saveImage(canvas, name) {
    const file = await canvasBlob(canvas);
    budget([file]);
    const url = URL.createObjectURL(file),
      image = new Image();
    try {
      image.src = url;
      await image.decode();
    } catch (error) {
      URL.revokeObjectURL(url);
      throw error;
    }
    return addAsset({ file, name, image, url });
  }
  async function importImages(files) {
    if (!original) throw new Error('请先打开视频，以确定成片画幅。');
    if (state.busy || !files.length) return;
    selectMedia();
    ui.processing('正在导入图片', '准备主轨图片和透明贴图…');
    try {
      for (const file of files) await saveImage(await loadImage(file), file.name);
    } finally {
      ui.close();
      ui.render();
    }
  }
  function addToTrack(asset, intro = false) {
    const clip = clipFor(asset);
    if (intro) clip.end = 60;
    const frame =
      intro || !state.meta
        ? 0
        : clamp(state.frame - state.trim.startFrame, 0, state.trim.endFrame - state.trim.startFrame);
    const clips = retained();
    applyClips(asset.meta ? [...clips, clip] : insertAt(clips, frame, [clip]), clip.id);
  }
  function addPicture(asset) {
    if (!state.meta) throw new Error('请先在主轨放入片段。');
    if (state.pictures.length + state.captions.length >= 300) throw new Error('最多支持 300 个叠加元素。');
    const { width, height } = state.meta;
    const ratio = asset.image.naturalWidth / asset.image.naturalHeight;
    const w = Math.max(1, Math.round(Math.min(width * 0.5, height * 0.5 * ratio)));
    const h = Math.max(1, Math.round(w / ratio));
    const start = clamp(state.frame, state.trim.startFrame, state.trim.endFrame - 1);
    const p = {
      id: editId(),
      asset: asset.id,
      x: Math.floor((width - w) / 2),
      y: Math.floor((height - h) / 2),
      width: w,
      height: h,
      startFrame: start,
      endFrame: clamp(nearestFrame(ui.frames(), ui.frames()[start] + 3), start + 1, state.trim.endFrame)
    };
    ui.change(() => {
      state.pictures.push(p);
      state.pictureId = p.id;
      state.panel = 'media';
      state.selected = null;
    });
    ui.seek(start);
  }
  function choosePicture(p) {
    selectMedia();
    state.pictureId = p.id;
    if (!visible(p, state.frame)) ui.seek(p.startFrame, true);
    ui.render();
  }
  function resize(p, width) {
    p.fill = false;
    const image = assets.get(p.asset).image,
      ratio = image.naturalWidth / image.naturalHeight;
    p.width = clamp(
      Math.round(width),
      1,
      Math.max(1, Math.min(state.meta.width, Math.floor(state.meta.height * ratio)))
    );
    p.height = Math.min(state.meta.height, Math.max(1, Math.round(p.width / ratio)));
    p.x = clamp(p.x, 0, state.meta.width - p.width);
    p.y = clamp(p.y, 0, state.meta.height - p.height);
  }
  function drawPicture(context, p, x, y) {
    const image = assets.get(p.asset).image;
    if (!p.fill) {
      context.drawImage(image, x, y, p.width, p.height);
      return;
    }
    const ratio = Math.max(p.width / image.naturalWidth, p.height / image.naturalHeight);
    const w = p.width / ratio,
      h = p.height / ratio;
    context.drawImage(
      image,
      (image.naturalWidth - w) / 2,
      (image.naturalHeight - h) / 2,
      w,
      h,
      x,
      y,
      p.width,
      p.height
    );
  }
  function paintPictures(context, frame, handles = false) {
    for (const p of state.pictures) {
      if (!visible(p, frame)) continue;
      drawPicture(context, p, p.x, p.y);
      if (handles && state.panel === 'media' && p.id === state.pictureId && !state.playing) {
        const size = (6 * state.meta.width) / Math.max(1, $('overlay').clientWidth);
        context.save();
        context.strokeStyle = '#b9f6d9';
        context.lineWidth = size / 4;
        context.strokeRect(p.x, p.y, p.width, p.height);
        context.fillStyle = '#b9f6d9';
        context.fillRect(p.x + p.width - size, p.y + p.height - size, size, size);
        context.restore();
      }
    }
  }
  function gesture(event, point) {
    if (state.panel !== 'media') return false;
    const p = [...state.pictures]
      .reverse()
      .find(
        (p) =>
          visible(p, state.frame) &&
          point.x >= p.x &&
          point.x <= p.x + p.width &&
          point.y >= p.y &&
          point.y <= p.y + p.height
      );
    if (!p) return false;
    choosePicture(p);
    const initial = { ...p },
      before = ui.snapshot();
    const handle = (14 * state.meta.width) / Math.max(1, $('overlay').clientWidth);
    const scale = point.x > p.x + p.width - handle && point.y > p.y + p.height - handle;
    ui.drag(
      event,
      (move) => {
        const pos = ui.point(move);
        if (scale) resize(p, initial.width + pos.x - point.x);
        else {
          p.x = clamp(Math.round(initial.x + pos.x - point.x), 0, state.meta.width - p.width);
          p.y = clamp(Math.round(initial.y + pos.y - point.y), 0, state.meta.height - p.height);
        }
        ui.paint();
        panel();
      },
      (canceled) => {
        if (canceled) Object.assign(p, initial);
        else ui.record(before);
        ui.render();
      }
    );
    return true;
  }
  function panel() {
    $('media-tool').classList.toggle('active', state.panel === 'media');
    $('cover-tool').disabled = !state.meta || state.busy;
    $('media-tool').disabled = state.busy;
    const active = state.panel === 'media';
    $('media-panel').hidden = !active;
    $('media-panel').parentElement.classList.toggle('media-mode', active);
    if (!active) return;
    $('panel-title').textContent = '素材与剪辑';
    $('caption-count').textContent = assets.size;
    $('import-image').disabled = !original || state.busy;
    const list = $('asset-list');
    if (listVersion !== libraryVersion) {
      list.replaceChildren();
      for (const asset of assets.values()) {
        const card = document.createElement('article'),
          label = document.createElement('strong');
        label.textContent = asset.name;
        card.append(label);
        const actions = asset.meta
          ? [['追加到末尾', () => addToTrack(asset)]]
          : [
              ['用作片头', () => addToTrack(asset, true)],
              ['插入全屏片段', () => addToTrack(asset)],
              ['叠加到画面', () => addPicture(asset)]
            ];
        for (const [title, action] of actions) {
          const button = document.createElement('button');
          button.textContent = title;
          button.onclick = invoke(action);
          card.append(button);
        }
        list.append(card);
      }
      listVersion = libraryVersion;
    }
    const c = currentClip(),
      p = currentPicture();
    $('clip-controls').hidden = !c || !!p;
    $('picture-controls').hidden = !p;
    const field = (id, value) => {
      if (document.activeElement !== $(id)) $(id).value = value;
    };
    if (c && !p) {
      const asset = assets.get(c.asset);
      $('clip-name').textContent = asset.name;
      const start = offsetOf(c.id), end = start + c.end - c.start;
      $('clip-sequence-time').textContent = `序列时间 ${timeLabel(ui.frames()[start])} → ${timeLabel(ui.frames()[end])}`;
      $('clip-add-text').disabled = state.busy || start >= state.trim.endFrame || end <= state.trim.startFrame;
      field('clip-in', short(sourceTime(asset, c.start)));
      field('clip-out', short(sourceTime(asset, c.end)));
      $('clip-fit').value = c.fit;
      $('remove-clip').disabled = state.busy;
      $('move-earlier').disabled = c === state.clips[0];
      $('move-later').disabled = c === state.clips.at(-1);
    }
    if (p) {
      field('picture-in', short(ui.frames()[p.startFrame]));
      field('picture-out', short(ui.frames()[p.endFrame]));
      field('picture-width', p.width);
    }
  }
  function trackBar(parent, title, selected, left, width, className, down) {
    const bar = document.createElement('button');
    bar.className = className;
    bar.title = title;
    if (className === 'picture-clip') bar.textContent = title;
    bar.setAttribute('aria-pressed', String(selected));
    bar.style.left = left + 'px';
    bar.style.width = (className === 'main-clip' ? width : Math.max(2, width)) + 'px';
    for (const edge of ['start', 'end']) {
      const h = document.createElement('i');
      h.dataset.edge = edge;
      bar.append(h);
    }
    bar.onpointerdown = invoke(down);
    parent.append(bar);
    return bar;
  }
  function clipSeconds(seconds) {
    const ms = Math.round(seconds * 1000);
    return ms % 100 === 0 ? (ms / 1000).toFixed(1) : String(ms / 1000);
  }

  // Align each filmstrip to its own edit boundaries, but only create thumbnails
  // for the visible time window (also at maximum timeline zoom).
  function drawFilmstrip(parent, row, frames, px, left, right) {
    const asset = assets.get(row.clip.asset);
    const start = frames[row.first] * px;
    const width = (frames[row.last] - frames[row.first]) * px;
    const strip = document.createElement('span');
    strip.className = 'clip-filmstrip';
    strip.setAttribute('aria-hidden', 'true');
    parent.prepend(strip);
    if (parent.id === 'video-thumbnails') {
      strip.style.left = start + 'px';
      strip.style.width = width + 'px';
    }
    if (right <= start || left >= start + width) return;
    if (!asset.meta) {
      strip.classList.add('still-filmstrip');
      strip.style.backgroundImage = `url(${asset.url})`;
      return;
    }
    const meta = asset.meta,
      height = 49;
    const tile = (height * meta.thumbnailWidth) / meta.thumbnailHeight;
    const cell = Math.max(24, tile);
    const end = Math.min(width, right - start);
    for (let x = Math.max(0, Math.floor((left - start) / cell)) * cell; x < end; x += cell) {
      const frame = clamp(displayedFrame(frames, (start + x) / px), row.first, row.last - 1);
      const time = sourceTime(asset, row.clip.start + frame - row.first);
      const index = Math.min(
        meta.thumbnailCount - 1,
        Math.floor((time / meta.duration) * meta.thumbnailCount)
      );
      const thumb = document.createElement('span');
      thumb.className = 'thumbnail';
      thumb.style.left = x + (cell - tile) / 2 + 'px';
      thumb.style.width = tile + 'px';
      thumb.style.backgroundImage = `url(data:image/png;base64,${meta.thumbnail})`;
      thumb.style.backgroundSize = `${tile * meta.thumbnailCount}px ${height}px`;
      thumb.style.backgroundPosition = `${-index * tile}px center`;
      strip.append(thumb);
    }
  }

  function startMainClipDrag(event, row, frames, px) {
    const c = row.clip,
      asset = assets.get(c.asset);
    if (state.busy || event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    ui.pause();
    ui.flush();
    state.panel = 'media';
    state.selected = null;
    state.pictureId = null;
    state.clipId = c.id;
    const edge = event.target.dataset.edge,
      x = event.clientX;
    const frame = nearestFrame(frames, ui.time(event));
    const playheadTime = frames[state.frame];
    if (!edge) ui.seek(clamp(frame, row.first, row.last - 1));
    ui.render();
    const boundary = edge === 'start' ? row.first : row.last;
    const scroll = $('timeline-scroll'),
      initialScroll = scroll.scrollLeft;
    let moved = false,
      newSourceFrame = c[edge],
      lastTime = frames[frame];
    ui.timelineDrag(
      event,
      (move) => {
        const delta = move.clientX - x + scroll.scrollLeft - initialScroll;
        moved = Math.abs(delta) >= 3;
        lastTime = ui.time(move);
        if (!edge) return;
        const targetTime = frames[boundary] + delta / px;
        // Existing frames follow the edited clock. Newly exposed source frames play at 1x.
        const inside = clamp(targetTime, frames[row.first], frames[row.last]);
        const sourceFrame = c.start + nearestFrame(frames, inside) - row.first;
        const time = sourceTime(asset, sourceFrame) + (targetTime - inside);
        const snappedSource = asset.meta ? nearestFrame(asset.meta.frames, time) : Math.round(time * 30);
        newSourceFrame =
          edge === 'start'
            ? clamp(snappedSource, 0, c.end - 1)
            : clamp(snappedSource, c.start + 1, asset.meta?.frameCount ?? 7200 * 30);
        const retainedFrame = clamp(newSourceFrame, c.start, c.end);
        const snapped =
          frames[row.first + retainedFrame - c.start] +
          (sourceTime(asset, newSourceFrame) - sourceTime(asset, retainedFrame));
        const begin = edge === 'start' ? snapped : frames[row.first];
        const end = edge === 'end' ? snapped : frames[row.last];
        const activeBar = $('main-clips').querySelector(`[data-clip="${c.id}"]`);
        if (!activeBar) return;
        activeBar.classList.add('trimming');
        activeBar.style.left = begin * px + 'px';
        activeBar.style.width = (end - begin) * px + 'px';
        activeBar.querySelector('.clip-duration').textContent = clipSeconds(end - begin) + ' 秒';
      },
      invoke((canceled) => {
        try {
          if (canceled || !moved) return;
          if (edge) {
            if (newSourceFrame !== c[edge]) editClip(edge, sourceTime(asset, newSourceFrame), playheadTime);
          } else {
            const dest = at(nearestFrame(frames, lastTime));
            moveClip(c.id, rows.indexOf(dest) - rows.indexOf(row));
          }
        } finally {
          if ($('main-clips').querySelector('.trimming')) {
            ui.invalidate();
            ui.render();
          }
        }
      })
    );
  }

  function drawTracks(px, left, right) {
    const show = state.sequence || state.panel === 'media';
    $('timeline-content').classList.toggle('sequence-controls', show && !state.speedSelecting);
    const main = $('main-clips'),
      pictures = $('picture-track'),
      frames = ui.frames();
    main.replaceChildren();
    pictures.replaceChildren();
    const backdrop = $('video-thumbnails');
    backdrop.replaceChildren();
    for (const row of rows) {
      if (!show || state.speedSelecting) {
        drawFilmstrip(backdrop, row, frames, px, left, right);
        continue;
      }
      const c = row.clip,
        asset = assets.get(c.asset);
      const name = asset.meta ? asset.name : row.first === 0 ? '片头' : '图片';
      const duration = frames[row.last] - frames[row.first];
      const bar = trackBar(
        main,
        asset.name,
        c.id === state.clipId && !state.pictureId,
        frames[row.first] * px,
        duration * px,
        'main-clip',
        (event) => startMainClipDrag(event, row, frames, px)
      );
      const surface = document.createElement('span');
      surface.className = 'clip-surface';
      bar.prepend(surface);
      drawFilmstrip(surface, row, frames, px, left, right);
      const label = document.createElement('span');
      label.className = 'clip-label';
      const title = document.createElement('span');
      title.className = 'clip-name';
      title.textContent = name;
      const length = document.createElement('span');
      length.className = 'clip-duration';
      length.textContent = clipSeconds(duration) + ' 秒';
      label.append(title, length);
      surface.append(label);
      bar.setAttribute('aria-label', `${name}，${length.textContent}，${asset.name}`);
      bar.dataset.clip = c.id;
      bar.onclick = (e) => {
        if (e.detail === 0) {
          state.clipId = c.id;
          state.pictureId = null;
          selectMedia();
          ui.seek(row.first, true);
        }
      };
    }
    pictures.hidden = !state.pictures.length;
    $('picture-track-label').hidden = pictures.hidden;
    const layout = arrangeTracks(state.pictures);
    pictures.style.height = layout.count * 30 + 'px';
    for (const p of state.pictures) {
      const bar = trackBar(
        pictures,
        assets.get(p.asset).name,
        p.id === state.pictureId,
        frames[p.startFrame] * px,
        (frames[p.endFrame] - frames[p.startFrame]) * px,
        'picture-clip',
        (event) => {
          if (state.busy || event.button !== 0) return;
          event.stopPropagation();
          event.preventDefault();
          choosePicture(p);
          const before = ui.snapshot(),
            base = { ...p },
            edge = event.target.dataset.edge,
            start = ui.time(event);
          ui.drag(
            event,
            (move) => {
              const delta = ui.time(move) - start;
              if (edge === 'start')
                p.startFrame = clamp(
                  nearestFrame(frames, frames[base.startFrame] + delta),
                  0,
                  p.endFrame - 1
                );
              else if (edge === 'end')
                p.endFrame = clamp(
                  nearestFrame(frames, frames[base.endFrame] + delta),
                  p.startFrame + 1,
                  state.meta.frameCount
                );
              else {
                const duration = frames[base.endFrame] - frames[base.startFrame];
                p.startFrame = nearestFrame(
                  frames,
                  clamp(frames[base.startFrame] + delta, 0, frames.at(-1) - duration)
                );
                p.endFrame = clamp(
                  nearestFrame(frames, frames[p.startFrame] + duration),
                  p.startFrame + 1,
                  state.meta.frameCount
                );
              }
              ui.invalidate();
              ui.render();
            },
            (cancel) => {
              if (cancel) Object.assign(p, base);
              else ui.record(before);
              ui.render();
            }
          );
        }
      );
      bar.style.top = layout.rows.get(p.id) * 30 + 2 + 'px';
      bar.onclick = (e) => {
        if (e.detail === 0) choosePicture(p);
      };
    }
  }
  function drawCover() {
    if (!draft) return;
    const view = $('cover-preview'),
      ctx = view.getContext('2d'),
      src = draft.source;
    view.width = state.meta.width;
    view.height = state.meta.height;
    const factor = Math.max(view.width / src.width, view.height / src.height) * Number($('cover-zoom').value);
    const w = src.width * factor,
      h = src.height * factor;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, view.width, view.height);
    ctx.drawImage(
      src,
      (view.width - w) * Number($('cover-x').value),
      (view.height - h) * Number($('cover-y').value),
      w,
      h
    );
    const title = $('cover-title').value.trim();
    if (title) {
      ctx.font = '700 ' + Math.max(12, Math.round(view.height * 0.085)) + 'px WorkbenchSans, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineWidth = Math.max(2, view.height * 0.006);
      ctx.strokeStyle = '#111';
      ctx.fillStyle = '#fff';
      const y = view.height * 0.8;
      ctx.strokeText(title, view.width / 2, y, view.width * 0.9);
      ctx.fillText(title, view.width / 2, y, view.width * 0.9);
    }
    Object.assign(draft, {
      title: $('cover-title').value,
      zoom: $('cover-zoom').value,
      x: $('cover-x').value,
      y: $('cover-y').value
    });
  }
  async function capture() {
    const frame = Math.min(
      state.frame === state.trim.endFrame ? state.frame - 1 : state.frame,
      state.meta.frameCount - 1
    );
    const src = state.sequence ? player.show(rows, frame, assets, $('video').muted) : $('video');
    const canvas = newCanvas(state.meta.width, state.meta.height),
      ctx = canvas.getContext('2d');
    if (src.tagName === 'VIDEO') {
      const deadline = performance.now() + 5000;
      do {
        await new Promise(requestAnimationFrame);
        if (performance.now() > deadline) throw new Error('当前画面尚未解码，请稍后重试。');
      } while (src.seeking || src.readyState < 2 || (!state.sequence && ui.seeking()));
    } else await src.decode();
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    if (state.sequence) {
      const row = at(frame),
        asset = assets.get(row.clip.asset);
      const w = asset.meta ? asset.meta.width * asset.meta.sar : asset.image.naturalWidth;
      const h = asset.meta?.height ?? asset.image.naturalHeight;
      const scale = (row.clip.fit === 'cover' ? Math.max : Math.min)(canvas.width / w, canvas.height / h);
      ctx.drawImage(
        src,
        (canvas.width - w * scale) / 2,
        (canvas.height - h * scale) / 2,
        w * scale,
        h * scale
      );
    } else ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
    paintPictures(ctx, frame);
    for (const c of state.captions) if (visible(c, frame)) paintCaption(ctx, c);
    return canvas;
  }
  async function updateCoverSource(getImage) {
    const ticket = draft;
    if (coverLoading) return;
    coverLoading = true;
    const controls = [...$('cover-dialog').querySelectorAll('button')];
    controls.forEach((button) => (button.disabled = true));
    try {
      const source = await getImage();
      if (draft === ticket && $('cover-dialog').open) {
        draft.source = source;
        drawCover();
      }
    } finally {
      coverLoading = false;
      controls.forEach((button) => (button.disabled = false));
    }
  }
  function setDraft(value) {
    draft = value;
    for (const key of ['title', 'zoom', 'x', 'y']) $('cover-' + key).value = value[key];
    drawCover();
  }
  async function openCover() {
    if (state.busy || coverLoading || !state.meta) return;
    coverLoading = true;
    ui.flush();
    ui.pause();
    try {
      const value = cover ?? { source: await capture(), title: '', zoom: 1, x: 0.5, y: 0.5 };
      setDraft({ ...value });
      $('cover-dialog').showModal();
    } finally {
      coverLoading = false;
    }
  }
  async function pictureLayers() {
    const layers = [];
    for (const p of state.pictures) {
      const bound = clipCaptionRange(p, state.trim);
      if (!bound) continue;
      const canvas = newCanvas(p.width, p.height);
      drawPicture(canvas.getContext('2d'), p, 0, 0);
      const blob = await canvasBlob(canvas);
      layers.push({ ...bound, blob, size: blob.size });
    }
    return layers;
  }
  function sequenceRequest(captions) {
    const files = [],
      specs = [],
      ids = new Map();
    function add(key, file, kind) {
      if (!ids.has(key)) {
        ids.set(key, files.length);
        files.push(file);
        specs.push({ kind, size: file.size });
      }
      return ids.get(key);
    }
    const parts = frameParts(state.clips, state.trim, state.speeds).map((p) => {
      const a = assets.get(p.asset);
      return { ...p, asset: add(a.id, a.file, a.meta ? 'video' : 'image') };
    });
    const frames = ui.frames(),
      offset = frames[state.trim.startFrame];
    const count = Math.round((frames[state.trim.endFrame] - offset) * 30);
    const layers = [];
    for (const item of [...state.pictures, ...captions]) {
      const cut = clipCaptionRange(item, state.trim);
      if (!cut) continue;
      const first = clamp(Math.ceil((frames[cut.startFrame] - offset) * 30 - 1e-7), 0, count);
      const last = clamp(Math.ceil((frames[cut.endFrame] - offset) * 30 - 1e-7), 0, count);
      if (first >= last) continue;
      const asset = item.blob
        ? add(item.blob, item.blob, 'image')
        : add(item.asset, assets.get(item.asset).file, 'image');
      layers.push({
        asset,
        first,
        last,
        fill: !!item.fill,
        x: item.x,
        y: item.y,
        width: item.width,
        height: item.height
      });
    }
    return packet(
      { width: state.meta.width, height: state.meta.height, parts, layers, assets: specs },
      files
    );
  }
  async function recognize(language, progress) {
    const cues = [];
    let length = 0;
    const clips = sliceClips(state.clips, state.trim.startFrame, state.trim.endFrame);
    for (const c of clips) {
      const a = assets.get(c.asset);
      if (a.meta) length += sourceTime(a, c.end) - sourceTime(a, c.start);
    }
    if (length > 3600) throw new Error('单次识别最多支持 60 分钟原始视频。');
    for (const [i, c] of clips.entries()) {
      const a = assets.get(c.asset);
      if (!a.meta) continue;
      const offset =
        state.meta.frames[offsetOf(c.id)] - sourceTime(a, state.clips.find((row) => row.id === c.id).start);
      const body = packet(
        { videoSize: a.file.size, trim: { startFrame: c.start, endFrame: c.end }, language },
        [a.file]
      );
      const response = await fetch('/api/transcribe', { method: 'POST', body });
      try {
        const result = await readEvents(response, (e) =>
          progress({ ...e, detail: `片段 ${i + 1}/${clips.length} · ${e.detail || a.name}` })
        );
        for (const cue of result.cues)
          cues.push({
            ...cue,
            start: Math.max(sourceTime(a, c.start), cue.start) + offset,
            end: Math.min(sourceTime(a, c.end), cue.end) + offset
          });
      } catch (error) {
        if (!error.message.includes('没有音轨')) throw error;
      }
    }
    return { cues };
  }
  function bind() {
    $('media-tool').onclick = selectMedia;
    $('append-video').onclick = () => $('append-input').click();
    $('import-image').onclick = () => $('image-input').click();
    for (const [id, fn] of [
      ['append-input', importVideos],
      ['image-input', importImages]
    ]) {
      $(id).onchange = invoke((event) => {
        const files = [...event.target.files];
        event.target.value = '';
        return fn(files);
      });
    }
    $('split-clip').onclick = invoke(split);
    $('remove-clip').onclick = invoke(remove);
    $('move-earlier').onclick = invoke(() => moveClip(state.clipId, -1));
    $('move-later').onclick = invoke(() => moveClip(state.clipId, 1));
    $('clip-fit').onchange = invoke((e) => editClip('fit', e.target.value));
    for (const [id, key] of [
      ['clip-in', 'start'],
      ['clip-out', 'end']
    ])
      $(id).onchange = invoke((e) => {
        const value = e.target.valueAsNumber;
        e.target.blur();
        try {
          editClip(key, value);
        } finally {
          panel();
        }
      });
    for (const [id, key] of [
      ['picture-in', 'startFrame'],
      ['picture-out', 'endFrame']
    ])
      $(id).onchange = invoke((e) => {
        const p = currentPicture(),
          t = e.target.valueAsNumber;
        e.target.blur();
        if (!Number.isFinite(t) || t < 0 || t > ui.frames().at(-1)) {
          panel();
          throw new Error('图片时间超出范围。');
        }
        const f = nearestFrame(ui.frames(), t);
        if (key === 'startFrame' ? f >= p.endFrame : f <= p.startFrame) {
          panel();
          throw new Error('图片至少显示一帧。');
        }
        ui.change(() => (p[key] = f));
      });
    $('picture-width').onchange = invoke((e) => {
      const w = e.target.valueAsNumber;
      e.target.blur();
      if (Number.isFinite(w) && w > 0) ui.change(() => resize(currentPicture(), w));
      else panel();
    });
    $('picture-fit').onclick = () =>
      ui.change(() => {
        const p = currentPicture();
        Object.assign(p, { x: 0, y: 0, width: state.meta.width, height: state.meta.height, fill: true });
      });
    $('remove-picture').onclick = invoke(remove);
    $('cover-tool').onclick = invoke(openCover);
    $('cover-frame').onclick = invoke(() => updateCoverSource(capture));
    $('cover-upload').onclick = () => $('cover-file').click();
    $('cover-file').onchange = invoke(async (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (file) await updateCoverSource(() => loadImage(file));
    });
    for (const key of ['title', 'zoom', 'x', 'y']) $('cover-' + key).oninput = drawCover;
    $('cover-close').onclick = () => $('cover-dialog').close();
    $('cover-dialog').onclose = () => {
      cover = draft;
    };
    $('cover-save').onclick = invoke(async () => {
      cover = { ...draft };
      const blob = await canvasBlob($('cover-preview'), 'image/jpeg'),
        url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = original.name.replace(/\.mp4$/i, '') + '_封面.jpg';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    });
    $('cover-intro').onclick = invoke(async () => {
      const button = $('cover-intro');
      button.disabled = true;
      try {
        const a = await saveImage($('cover-preview'), '封面片头');
        addToTrack(a, true);
        $('cover-dialog').close();
      } finally {
        button.disabled = false;
      }
    });
  }
  return {
    bind,
    reset,
    rebuild,
    panel,
    gesture,
    drawTracks,
    clipRows: () => rows,
    paintPictures,
    sequenceRequest,
    pictureLayers,
    recognize,
    split: invoke(split),
    remove: invoke(remove),
    importVideos: invoke(importVideos),
    importImages: invoke(importImages),
    stop: () => player.stop(),
    show: (frame) => player.show(rows, frame, assets, $('video').muted),
    play: (frame, end, meta, tick, finish, fail) =>
      player.play(
        rows,
        frame,
        end,
        assets,
        meta,
        (f) => speedAt(state.speeds, f),
        () => $('video').muted,
        tick,
        finish,
        fail
      ),
    dirty: () => !!cover || assets.size > 1 || state.pictures.length || state.sequence
  };
}
