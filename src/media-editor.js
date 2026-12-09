import {
  transitionNames,
  preserveTransitions,
  cutWindow,
  handleAt,
  transitionAt,
  transitionPreview
} from './transitions.js';
import { musicEditor } from './music.js';
import { clipGain, hasAudioEdit } from './clip-audio.js';
import { activeZoom, paintMasks, pixelRect } from './region-effects.js';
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
import { layoutText, paintCaption } from './render.js';
import { readEvents } from './api.js';
import { listLocal, storeTemplate, deleteTemplate, fingerprint } from './local-projects.js';
import {
  editId,
  positions,
  sequenceMeta,
  sequenceOutputFrame,
  remapRanges,
  sliceClips,
  cutOutRange,
  insertAt,
  frameParts,
  canvasSize,
  fitRect,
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
  const music = musicEditor(state, ui, assets, addAsset, budget);
  const transition = transitionPreview($('transition-layer'));
  const player = new SequencePlayer($('sequence-stage'), applyVolume);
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
  // Map the decoder clock between real frames so a long VFR frame can still fade smoothly.
  function applyVolume(el, row, frame) {
    let gain = 1;
    if (row?.clip.audio && state.trim) {
      const clip = row.clip,
        frames = ui.frames(),
        asset = assets.get(clip.asset);
      const lo = Math.max(row.first, state.trim.startFrame),
        hi = Math.min(row.last, state.trim.endFrame);
      const start = !state.sequence && lo === 0 && hi === state.meta.frameCount ? 0 : frames[lo];
      const base = sourceTime(asset, clip.start + frame - row.first);
      const delta = el.currentTime - base;
      const clock = frames[frame] + delta / (delta < 0 && frame === 0 ? 1 : speedAt(state.speeds, frame));
      gain = clipGain(clip.audio, clock - start, frames[hi] - clock);
    }
    if (el.volume !== gain) el.volume = gain;
  }
  function syncAudio() {
    if (!state.meta || !state.trim) return;
    const single = $('video'),
      el = state.sequence ? player.videos[player.active] : single;
    if (state.sequence && el.hidden) return;
    const row = state.sequence ? rows.find((r) => r.clip.id === el.dataset.clip) : rows[0];
    if (!row) return;
    const asset = assets.get(row.clip.asset);
    const frame = clamp(
      row.first + displayedFrame(asset.meta.frames, el.currentTime) - row.clip.start,
      row.first,
      row.last - 1
    );
    applyVolume(el, row, frame);
    if (state.sequence) el.muted = single.muted;
  }

  function addAsset(asset) {
    asset.id = editId();
    assets.set(asset.id, asset);
    libraryVersion++;
    return asset;
  }
  function reset(picked) {
    transition.reset();
    music.reset();
    state.ducking = false;
    state.music = [];
    state.musicId = null;
    player.reset();
    for (const asset of assets.values()) URL.revokeObjectURL(asset.url);
    assets.clear();
    cover = null;
    draft = null;
    for (const asset of new Set(picked)) addAsset(asset);
    original = picked[0];
    state.sequence = picked.length > 1;
    state.aspect = 'source';
    state.clips = picked.map(clipFor);
    state.clipId = state.clips[0].id;
    state.pictures = [];
    state.pictureId = null;
    rebuild();
  }
  const coverImages = new WeakMap();
  function packCover(value) {
    if (!value) return null;
    let encoded = coverImages.get(value.source);
    if (!encoded) {
      encoded = canvasBlob(value.source).catch((error) => {
        coverImages.delete(value.source);
        throw error;
      });
      coverImages.set(value.source, encoded);
    }
    const { source, ...fields } = value;
    return encoded.then((image) => ({ ...fields, image }));
  }
  async function projectMedia(cacheVideos) {
    const files = new Map(),
      entries = [];
    for (const a of assets.values()) {
      files.set(a.id, a.file);
      entries.push({
        id: a.id,
        name: a.name,
        video: !!a.meta,
        ...(a.speech && { speech: a.speech }),
        ...(a.kind === 'music' && { kind: 'music', samples: a.samples }),
        size: a.file.size,
        modified: a.file.lastModified,
        count: a.meta?.frameCount,
        duration: a.meta?.duration
      });
    }
    const originalId = original.id,
      savedCover = packCover(cover);
    if (!cacheVideos)
      await Promise.all(
        entries
          .filter((a) => a.video)
          .map(async (a) => {
            a.signature = await fingerprint(files.get(a.id));
          })
      );
    return { files, assets: entries, original: originalId, cover: await savedCover };
  }
  async function restoreMedia(project, files) {
    const prepared = new Map();
    let savedCover;
    try {
      for (const entry of project.assets) {
        let file = files.get(entry.id);
        if (!file) throw new Error('缺少素材：' + entry.name);
        if (entry.video && file.name !== entry.name)
          file = new File([file], entry.name, { type: 'video/mp4', lastModified: entry.modified });
        const asset = { id: entry.id, name: entry.name, file };
        if (entry.video) {
          Object.assign(asset, await ui.prepare(file));
          if (entry.speech) asset.speech = entry.speech;
          prepared.set(asset.id, asset);
          if (
            asset.meta.frameCount !== entry.count ||
            Math.abs(asset.meta.duration - entry.duration) > 0.0005
          )
            throw new Error('视频与原素材不匹配：' + entry.name);
        } else {
          asset.url = URL.createObjectURL(file);
          prepared.set(asset.id, asset);
          if (entry.kind === 'music') {
            if (!Number.isSafeInteger(entry.samples) || entry.samples < 1)
              throw new Error('配乐素材的时长无效。');
            asset.kind = 'music';
            asset.samples = entry.samples;
          } else {
            asset.image = new Image();
            asset.image.src = asset.url;
            await asset.image.decode();
          }
        }
      }
      if (project.cover) {
        const { image, ...rest } = project.cover;
        savedCover = { ...rest, source: await loadImage(image) };
      }
    } catch (error) {
      for (const a of prepared.values()) URL.revokeObjectURL(a.url);
      throw error;
    }
    transition.reset();
    music.reset();
    player.reset();
    for (const a of assets.values()) URL.revokeObjectURL(a.url);
    assets.clear();
    for (const [id, a] of prepared) assets.set(id, a);
    original = assets.get(project.original);
    cover = savedCover;
    draft = null;
    libraryVersion++;
    return original;
  }
  function rebuild() {
    rows = positions(state.clips);
    $('welcome').hidden = rows.length > 0;
    $('stage').hidden = !rows.length;
    if (!rows.length) {
      transition.reset();
      player.reset();
      state.meta = null;
      $('playhead').hidden = true;
      $('snap-guide').hidden = true;
      for (const id of [
        'music-track',
        'cut-guides',
        'effect-track',
        'main-clips',
        'picture-track',
        'caption-tracks',
        'video-thumbnails',
        'ruler',
        'speed-segments'
      ])
        $(id).replaceChildren();
      for (const id of [
        'effect-track',
        'effect-track-label',
        'transition-track',
        'transition-track-label',
        'music-track',
        'music-track-label',
        'picture-track',
        'picture-track-label',
        'video-range',
        'speed-range'
      ])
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
    state.meta = state.sequence
      ? sequenceMeta(state.clips, assets, original.meta, state.aspect)
      : original.meta;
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
  function versionEdit(edit, aspect, fillVideo) {
    const size = canvasSize(original.meta, aspect);
    const sx = size.width / state.meta.width,
      sy = size.height / state.meta.height;
    const scale = Math.min(size.width, size.height) / Math.min(state.meta.width, state.meta.height);
    edit.aspect = aspect;
    edit.sequence = true;
    if (fillVideo) for (const clip of edit.clips) if (assets.get(clip.asset).meta) clip.fit = 'cover';
    const ctx = $('overlay').getContext('2d');
    for (const c of edit.captions) {
      c.width = Math.min(size.width, c.width * sx);
      c.fontSize *= scale;
      c.strokeWidth *= scale;
      c.letterSpacing *= scale;
      const box = layoutText(ctx, c),
        angle = (c.rotation * Math.PI) / 180;
      const halfW = Math.min(
        size.width / 2,
        (Math.abs(Math.cos(angle)) * box.width + Math.abs(Math.sin(angle)) * box.height) / 2
      );
      const halfH = Math.min(
        size.height / 2,
        (Math.abs(Math.sin(angle)) * box.width + Math.abs(Math.cos(angle)) * box.height) / 2
      );
      c.x = clamp(c.x * sx, halfW, size.width - halfW);
      c.y = clamp(c.y * sy, halfH, size.height - halfH);
    }
    for (const p of edit.pictures) {
      if (p.fill) {
        Object.assign(p, { x: 0, y: 0, ...size });
        continue;
      }
      const factor = Math.min(scale, size.width / p.width, size.height / p.height);
      const cx = (p.x + p.width / 2) * sx,
        cy = (p.y + p.height / 2) * sy;
      p.width = Math.max(1, Math.round(p.width * factor));
      p.height = Math.max(1, Math.round(p.height * factor));
      p.x = clamp(Math.round(cx - p.width / 2), 0, size.width - p.width);
      p.y = clamp(Math.round(cy - p.height / 2), 0, size.height - p.height);
    }
    edit.clipId = at(Math.min(ui.previewFrame(), state.meta.frameCount - 1)).clip.id;
    edit.selected = null;
    edit.pictureId = null;
    edit.effectId = null;
    return edit;
  }

  function clipRect(clip) {
    const asset = assets.get(clip.asset);
    return fitRect(
      state.meta.width,
      state.meta.height,
      asset.meta ? asset.meta.width * asset.meta.sar : asset.image.naturalWidth,
      asset.meta?.height ?? asset.image.naturalHeight,
      clip
    );
  }
  function framingAxis(clip) {
    if (!clip || clip.fit !== 'cover') return null;
    const { w, h } = clipRect(clip);
    if (w - state.meta.width > 0.001) return 'focusX';
    return h - state.meta.height > 0.001 ? 'focusY' : null;
  }
  function transitionFrame(frame, clock) {
    if (!state.sequence) return {};
    const frames = ui.frames(),
      time = clock ?? frames[frame];
    const index = rows.findIndex((row) => frame < row.last);
    const window = transitionAt(rows, index, frames, time);
    const handle = window?.kind === 'dissolve' ? handleAt(window, assets, state.speeds, time) : null;
    return { window, handle };
  }
  function paintTransition(frame, clock) {
    const { window, handle } = transitionFrame(frame, clock);
    transition.show(window, handle, state.playing && clock != null);
  }
  function setTransition() {
    const row = rows.findIndex((r) => r.clip.id === state.clipId);
    if (row < 1) return;
    ui.pause();
    const kind = $('cut-kind').value,
      input = $('cut-duration'),
      duration = input.valueAsNumber;
    if (kind && (!Number.isFinite(duration) || duration < 0.1 || duration > 4)) {
      input.value = rows[row].clip.transition?.duration ?? 0.6;
      throw new Error('转场时长须在 0.1 至 4 秒之间。');
    }
    ui.change(() => {
      if (kind) rows[row].clip.transition = { left: rows[row - 1].clip.id, kind, duration };
      else delete rows[row].clip.transition;
      ui.invalidate();
    });
    ui.seek(rows[row].first, true);
  }
  function showClip(clip) {
    const start = offsetOf(clip.id);
    const frame = clamp(state.frame, start, start + clip.end - clip.start - 1);
    ui.seek(frame, frame !== state.frame);
  }
  function canPan() {
    if (!state.meta || !state.sequence || state.panel !== 'media' || state.pictureId || state.playing)
      return false;
    const clip = currentClip();
    return (
      clip &&
      at(Math.min(ui.previewFrame(), state.meta.frameCount - 1)).clip.id === clip.id &&
      !!framingAxis(clip)
    );
  }
  function panClip(event, point) {
    if (!canPan()) return false;
    const clip = currentClip(),
      before = ui.snapshot(),
      rect = clipRect(clip);
    const x = clip.focusX ?? 0.5,
      y = clip.focusY ?? 0.5;
    const axis = framingAxis(clip);
    ui.drag(
      event,
      (move) => {
        const pos = ui.point(move);
        clip[axis] =
          axis === 'focusX'
            ? clamp(x - (pos.x - point.x) / (rect.w - state.meta.width), 0, 1)
            : clamp(y - (pos.y - point.y) / (rect.h - state.meta.height), 0, 1);
        player.show(rows, Math.min(ui.previewFrame(), state.meta.frameCount - 1), assets, $('video').muted);
        panel();
      },
      (canceled) => {
        if (canceled) clip[axis] = axis === 'focusX' ? x : y;
        else ui.record(before);
        showClip(clip);
        ui.render();
      }
    );
    return true;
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
    const effects = remapRanges(state.effects, state.clips, next);
    if (effects.length > 100) throw new Error('分割后的画面效果超过 100 段。');
    const pictures = remapRanges(state.pictures, state.clips, next);
    const speeds = remapRanges(state.speeds, state.clips, next).sort((a, b) => a.startFrame - b.startFrame);
    if (captions.length + pictures.length > 300 || speeds.length > 100)
      throw new Error('分割后的字幕、贴图或倍速区间超过上限。');
    ui.flush();
    ui.pause();
    ui.change(() => {
      if (
        state.music.length &&
        state.trim &&
        (state.trim.startFrame !== 0 || state.trim.endFrame !== state.meta.frameCount)
      )
        music.bakeTrim();
      state.captions = captions;
      state.effects = effects;
      state.effectId = null;
      state.pictures = pictures;
      state.speeds = speeds;
      state.sequence = true;
      state.clips = preserveTransitions(state.clips, next);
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
  const retainedTime = (frame) => ui.frames()[state.trim.startFrame + frame];
  const retained = () =>
    state.trim ? sliceClips(state.clips, state.trim.startFrame, state.trim.endFrame) : [];
  function split() {
    const frame = state.frame - state.trim.startFrame,
      clips = retained();
    if (!positions(clips).some((r) => r.first < frame && frame < r.last))
      throw new Error('请将播放头移到片段内部。');
    const next = insertAt(clips, frame, [], retainedTime);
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
      if (clip.audio) {
        clip.audio = { ...clip.audio };
        delete clip.audio[key === 'start' ? 'inOffset' : 'outOffset'];
      }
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
  async function prepareVideos(files, reuse = []) {
    const fresh = [],
      picked = [],
      pool = [...reuse];
    let bytes = pool.reduce((n, a) => n + a.file.size, 0);
    try {
      for (const file of files) {
        if (!/\.mp4$/i.test(file.name)) throw new Error('请选择 MP4 视频。');
        let asset;
        for (const candidate of pool) {
          if (candidate.meta && (await sameVideo(candidate.file, file))) {
            asset = candidate;
            break;
          }
        }
        if (!asset) {
          bytes += file.size;
          if (bytes > 1024 ** 3) throw new Error('当前素材库合计最多 1 GB。');
          const { meta, url } = await ui.prepare(file);
          asset = { file, name: file.name, meta, url };
          fresh.push(asset);
          pool.push(asset);
        }
        picked.push(asset);
      }
      if (
        picked.length > 400 ||
        (picked.length > 1 && picked.reduce((n, a) => n + a.meta.frameCount, 0) > 1000000)
      )
        throw new Error('序列过长，请减少片段后重试。');
      return { fresh, picked };
    } catch (error) {
      for (const a of fresh) URL.revokeObjectURL(a.url);
      throw error;
    }
  }
  async function importVideos(files, insert = false) {
    if (!files.length || state.busy) return;
    if (!original) return ui.open(files);
    ui.pause();
    ui.processing(insert ? '正在插入视频' : '正在追加视频', '读取素材帧时间与缩略图…');
    let staged = [];
    try {
      const { fresh, picked } = await prepareVideos(files, assets.values());
      staged = fresh;
      for (const asset of fresh) addAsset(asset);
      placeClips(picked.map(clipFor), insert ? 'playhead' : 'end');
    } catch (error) {
      for (const a of staged) {
        assets.delete(a.id);
        URL.revokeObjectURL(a.url);
      }
      libraryVersion++;
      throw error;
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
      ui.edited();
    }
  }
  function placeClips(additions, where) {
    const clips = retained();
    const frame =
      where === 'start' || !state.trim
        ? 0
        : clamp(state.frame - state.trim.startFrame, 0, state.trim.endFrame - state.trim.startFrame);
    applyClips(
      where === 'end' ? [...clips, ...additions] : insertAt(clips, frame, additions, retainedTime),
      additions[0].id
    );
  }
  function addToTrack(asset, where = 'playhead', seconds = 2) {
    const clip = clipFor(asset);
    if (where === 'start') clip.end = Math.max(1, Math.round(seconds * 30));
    placeClips([clip], where);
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
    music.panel();
    $('media-tool').classList.toggle('active', state.panel === 'media');
    $('cover-tool').disabled = !state.meta || state.busy;
    $('media-tool').disabled = state.busy;
    const active = state.panel === 'media';
    $('media-panel').hidden = !active;
    $('media-panel').parentElement.classList.toggle('media-mode', active);
    if (!active) return;
    $('panel-title').textContent = '素材与剪辑';
    $('caption-count').textContent = [...assets.values()].filter((a) => a.kind !== 'music').length;
    $('import-image').disabled = !original || state.busy;
    const list = $('asset-list');
    if (listVersion !== libraryVersion) {
      list.replaceChildren();
      for (const asset of assets.values()) {
        if (asset.kind === 'music') continue;
        const card = document.createElement('article'),
          label = document.createElement('strong');
        label.textContent = asset.name;
        card.append(label);
        const actions = asset.meta
          ? [
              ['插入到播放头', () => addToTrack(asset)],
              ['追加到末尾', () => addToTrack(asset, 'end')]
            ]
          : [
              ['用作片头', () => addToTrack(asset, 'start')],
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
      const index = rows.findIndex((r) => r.clip.id === c.id);
      $('cut-settings').hidden = index < 1;
      if (index > 0) {
        $('cut-kind').value = c.transition?.kind ?? '';
        field('cut-duration', c.transition?.duration ?? 0.6);
        $('cut-duration').disabled = !c.transition;
        const hint = $('cut-hint');
        hint.hidden = !c.transition;
        if (c.transition) {
          const { half } = cutWindow(rows[index - 1], rows[index], ui.frames(), c.transition.duration);
          hint.textContent =
            '实际 ' +
            short(half * 2) +
            ' 秒，切点前后各半。' +
            (c.transition.kind === 'dissolve' ? '溶解使用相邻素材的余量，到素材边缘时延续该帧。' : '');
        }
      }
      const audible = !!asset.meta && asset.meta.hasAudio !== false;
      $('clip-audio').hidden = !asset.meta;
      $('audio-unavailable').hidden = audible;
      $('audio-controls').hidden = !audible;
      $('audio-reset').hidden = !audible;
      $('audio-reset').disabled = !hasAudioEdit(c.audio);
      $('clip-mute').setAttribute('aria-pressed', String(!!c.audio?.muted));
      $('clip-mute').textContent = c.audio?.muted ? '取消片段静音' : '片段静音';
      $('clip-volume').value = c.audio?.volume ?? 100;
      $('clip-volume').disabled = !!c.audio?.muted;
      $('volume-value').textContent = $('clip-volume').value + '%';
      field('fade-in', c.audio?.fadeIn ?? 0);
      field('fade-out', c.audio?.fadeOut ?? 0);
      const start = offsetOf(c.id),
        end = start + c.end - c.start;
      const duration = ui.frames()[end] - ui.frames()[start];
      $('audio-carry').hidden = !(
        c.audio?.inOffset ||
        c.audio?.outOffset ||
        c.audio?.fadeIn > duration ||
        c.audio?.fadeOut > duration
      );
      $('clip-sequence-time').textContent =
        `序列时间 ${timeLabel(ui.frames()[start])} → ${timeLabel(ui.frames()[end])}`;
      $('clip-add-text').disabled =
        state.busy || start >= state.trim.endFrame || end <= state.trim.startFrame;
      field('clip-in', short(sourceTime(asset, c.start)));
      field('clip-out', short(sourceTime(asset, c.end)));
      $('clip-fit').value = c.fit;
      const axis = framingAxis(c);
      $('clip-framing').hidden = !axis;
      if (axis) {
        $('framing-axis').textContent = axis === 'focusX' ? '水平取景' : '垂直取景';
        $('framing-position').value = (c[axis] ?? 0.5) * 100;
        $('framing-center').disabled = (c[axis] ?? 0.5) === 0.5;
      }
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
    music.tracks(px);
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
      if (hasAudioEdit(c.audio)) {
        const badge = document.createElement('span');
        badge.className = 'clip-audio-state';
        const audio = c.audio;
        const status =
          audio.muted || audio.volume === 0
            ? ['静音']
            : [
                audio.volume < 100 && `音量 ${audio.volume}%`,
                audio.fadeIn && '淡入',
                audio.fadeOut && '淡出'
              ].filter(Boolean);
        badge.textContent = status.join(' · ');
        surface.append(badge);
        bar.setAttribute('aria-label', bar.getAttribute('aria-label') + '，' + badge.textContent);
      }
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
    const junctions = $('transition-track');
    junctions.replaceChildren();
    junctions.hidden = $('transition-track-label').hidden = rows.length < 2;
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i],
        x = frames[row.first] * px;
      if (x < left - 60 || x > right + 60) continue;
      const b = document.createElement('button'),
        kind = row.clip.transition?.kind;
      b.className = 'junction-button' + (kind ? ' applied' : '');
      b.textContent = kind ? transitionNames[kind] : '＋';
      b.onpointerdown = (e) => e.stopPropagation();
      b.title = b.ariaLabel = '第 ' + i + '、' + (i + 1) + ' 段之间的转场';
      b.style.left = x + 'px';
      b.onclick = () => {
        state.clipId = row.clip.id;
        state.pictureId = null;
        selectMedia();
        ui.seek(row.first, true);
        $('cut-kind').focus({ preventScroll: true });
        $('cut-settings').scrollIntoView({ block: 'nearest' });
      };
      junctions.append(b);
    }
    pictures.hidden = !state.pictures.length;
    $('picture-track-label').hidden = pictures.hidden;
    const layout = arrangeTracks(state.pictures);
    pictures.style.height = $('picture-track-label').style.height = Math.max(32, layout.count * 30) + 'px';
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
    const badge = $('cover-badge').value.trim();
    if (badge) {
      const size = Math.max(12, Math.round(view.height * 0.04)),
        pad = size * 0.45;
      ctx.font = '700 ' + size + 'px WorkbenchSans, sans-serif';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      const w = Math.min(ctx.measureText(badge).width, view.width * 0.65);
      const x = view.width * 0.96,
        y = view.height * 0.06;
      ctx.fillStyle = '#152623db';
      ctx.fillRect(x - w - 2 * pad, y, w + 2 * pad, size + 2 * pad);
      ctx.fillStyle = '#fff';
      ctx.fillText(badge, x - pad, y + pad + size / 2, view.width * 0.65);
    }
    Object.assign(draft, {
      title: $('cover-title').value,
      badge,
      seconds: $('cover-seconds').value,
      zoom: $('cover-zoom').value,
      x: $('cover-x').value,
      y: $('cover-y').value
    });
    if ($('cover-dialog').open) {
      cover = { ...draft };
      ui.edited();
    }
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
    ctx.save();
    const zoom = activeZoom(state.effects, frame);
    if (zoom) {
      const r = pixelRect(zoom, state.meta);
      ctx.scale(canvas.width / r.width, canvas.height / r.height);
      ctx.translate(-r.x, -r.y);
      // The zoom source is the fitted project canvas, including any letterboxing.
      ctx.beginPath();
      ctx.rect(0, 0, canvas.width, canvas.height);
      ctx.clip();
    }
    if (state.sequence) {
      const rect = clipRect(at(frame).clip);
      ctx.drawImage(src, rect.x, rect.y, rect.w, rect.h);
      const { window, handle } = transitionFrame(frame);
      await transition.capture(ctx, window, handle, handle && clipRect(handle.clip));
    } else ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
    ctx.restore();
    paintPictures(ctx, frame);
    for (const c of state.captions) if (visible(c, frame)) paintCaption(ctx, c);
    paintMasks(ctx, state.effects, frame, state.meta);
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
    for (const key of ['title', 'zoom', 'x', 'y', 'seconds', 'badge'])
      $('cover-' + key).value = value[key] ?? (key === 'seconds' ? 2 : '');
    drawCover();
  }
  function introSeconds() {
    const seconds = Number($('cover-seconds').value);
    if (!(seconds >= 1 / 30 && seconds <= 7200)) {
      $('cover-seconds').focus();
      $('cover-seconds').reportValidity();
      throw new Error('片头时长须在一帧到 7200 秒之间。');
    }
    return seconds;
  }
  async function listTemplates() {
    const list = $('template-list');
    const items = await listLocal('templates');
    list.replaceChildren();
    for (const item of items) {
      const row = document.createElement('div'),
        name = document.createElement('span');
      row.className = 'saved-item';
      name.textContent = item.name;
      const apply = document.createElement('button');
      apply.textContent = '套用';
      apply.onclick = invoke(async () => {
        const current = draft;
        const source = await loadImage(item.image);
        if (current !== draft || !$('cover-dialog').open) return;
        setDraft({ source, ...item.settings });
        $('intro-templates').open = false;
      });
      const remove = document.createElement('button');
      remove.textContent = '删除';
      remove.onclick = invoke(async () => {
        if (!window.confirm('删除模板「' + item.name + '」？')) return;
        await deleteTemplate(item.name);
        await listTemplates();
      });
      row.append(name, apply, remove);
      list.append(row);
    }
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
  function sequenceRequest(captions, soundtrack) {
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
    const parts = frameParts(state.clips, state.trim, state.speeds, ui.frames()).map((p) => {
      const a = assets.get(p.asset);
      return { ...p, asset: add(a.id, a.file, a.meta ? 'video' : 'image') };
    });
    const transitions = [];
    const frames = ui.frames(),
      base = frames[state.trim.startFrame];
    const limit = frames[state.trim.endFrame];
    for (let i = 1; i < rows.length; i++) {
      const left = rows[i - 1],
        right = rows[i],
        setting = right.clip.transition;
      if (!setting || setting.left !== left.clip.id) continue;
      const { cut, half } = cutWindow(left, right, frames, setting.duration);
      if (cut + half <= base || cut - half >= limit) continue;
      const spec = { kind: setting.kind, cut: Math.floor((cut - base) * 30 + 0.500000001), half: half * 30 };
      if (setting.kind === 'dissolve') {
        for (const before of [true, false]) {
          if ((before && cut <= base) || (!before && cut >= limit)) continue;
          const { clip, asset, edge, rate } = handleAt(
            { left, right, cut, before },
            assets,
            state.speeds,
            cut
          );
          spec[before ? 'incoming' : 'outgoing'] = {
            asset: add(asset.id, asset.file, asset.meta ? 'video' : 'image'),
            edge,
            rate,
            fit: clip.fit,
            focusX: clip.focusX ?? 0.5,
            focusY: clip.focusY ?? 0.5
          };
        }
      }
      transitions.push(spec);
    }
    const outputFrame = sequenceOutputFrame(parts, ui.frames(), state.trim.startFrame);
    function outputRange(item) {
      const cut = clipCaptionRange(item, state.trim);
      if (!cut) return null;
      const first = outputFrame(cut.startFrame);
      const last = outputFrame(cut.endFrame);
      return first < last ? { first, last } : null;
    }
    const effects = state.effects.flatMap((e) => {
      const range = outputRange(e);
      return range
        ? [{ kind: e.kind, startFrame: range.first, endFrame: range.last, ...pixelRect(e, state.meta) }]
        : [];
    });
    const layers = [];
    for (const item of [...state.pictures, ...captions]) {
      const range = outputRange(item);
      if (!range) continue;
      const asset = item.blob
        ? add(item.blob, item.blob, 'image')
        : add(item.asset, assets.get(item.asset).file, 'image');
      layers.push({
        asset,
        ...range,
        fill: !!item.fill,
        x: item.x,
        y: item.y,
        width: item.width,
        height: item.height
      });
    }
    return packet(
      {
        width: state.meta.width,
        height: state.meta.height,
        parts,
        layers,
        effects,
        transitions,
        assets: specs,
        music: soundtrack.spec
      },
      [...files, ...soundtrack.files]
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
    music.bind();
    $('cut-kind').onchange = $('cut-duration').onchange = invoke(setTransition);
    $('cut-duration').onkeydown = (e) => {
      if (e.key === 'Enter') e.target.blur();
    };
    function setAudio(clip, patch) {
      const audio = { ...clip.audio, ...patch };
      if (hasAudioEdit(audio)) clip.audio = audio;
      else delete clip.audio;
      syncAudio();
      music.prepare();
      ui.audioChanged();
      ui.invalidate();
    }
    let volumeBefore;
    $('clip-volume').oninput = () => {
      const clip = currentClip();
      if (!clip) return;
      volumeBefore ??= ui.snapshot();
      setAudio(clip, { volume: Number($('clip-volume').value) });
      $('volume-value').textContent = $('clip-volume').value + '%';
    };
    const commitVolume = () => {
      if (!volumeBefore) return;
      ui.record(volumeBefore);
      volumeBefore = null;
      ui.render();
    };
    $('clip-volume').onchange = commitVolume;
    $('clip-volume').onblur = commitVolume;
    $('clip-mute').onclick = () => {
      const clip = currentClip();
      if (clip) ui.change(() => setAudio(clip, { muted: !clip.audio?.muted }));
    };
    $('audio-reset').onclick = () =>
      ui.change(() => {
        const clip = currentClip();
        if (clip) delete clip.audio;
        music.prepare();
        syncAudio();
        ui.invalidate();
      });
    for (const [id, key, offset] of [
      ['fade-in', 'fadeIn', 'inOffset'],
      ['fade-out', 'fadeOut', 'outOffset']
    ]) {
      const input = $(id);
      input.onkeydown = (event) => {
        if (event.key === 'Enter') input.blur();
      };
      input.onchange = invoke(() => {
        const clip = currentClip();
        if (!clip) return;
        const value = input.valueAsNumber,
          frames = ui.frames(),
          first = offsetOf(clip.id);
        const length =
          frames[Math.min(state.trim.endFrame, first + clip.end - clip.start)] -
          frames[Math.max(state.trim.startFrame, first)];
        input.blur();
        if (!Number.isFinite(value) || value < 0 || value > Math.max(0, length) + 0.0005) {
          input.value = clip.audio?.[key] ?? 0;
          throw new Error('淡变时长须在 0 秒和片段保留时长之间。');
        }
        ui.change(() => setAudio(clip, { [key]: value, [offset]: 0 }));
      });
    }
    $('media-tool').onclick = selectMedia;
    $('insert-video').onclick = () => {
      ui.pause();
      $('insert-input').click();
    };
    $('append-video').onclick = () => $('append-input').click();
    $('import-image').onclick = () => $('image-input').click();
    for (const [id, fn] of [
      ['insert-input', (files) => importVideos(files, true)],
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
    $('clip-fit').onchange = invoke((event) => {
      if (!state.sequence) return editClip('fit', event.target.value);
      const clip = currentClip();
      ui.change(() => {
        clip.fit = event.target.value;
      });
      showClip(clip);
    });
    let framingBefore;
    $('framing-position').oninput = () => {
      const clip = currentClip(),
        axis = framingAxis(clip);
      if (!axis) return;
      framingBefore ??= ui.snapshot();
      clip[axis] = Number($('framing-position').value) / 100;
      showClip(clip);
      panel();
    };
    const commitFraming = () => {
      if (framingBefore) {
        ui.record(framingBefore);
        framingBefore = null;
      }
    };
    $('framing-position').onchange = commitFraming;
    $('framing-position').onblur = commitFraming;
    $('framing-center').onclick = () => {
      const clip = currentClip(),
        axis = framingAxis(clip);
      if (!axis) return;
      ui.change(() => {
        clip[axis] = 0.5;
      });
      showClip(clip);
    };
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
    $('intro-templates').ontoggle = invoke(async () => {
      if ($('intro-templates').open) await listTemplates();
    });
    $('template-save').onclick = async () => {
      const feedback = $('template-feedback');
      try {
        const name = $('template-name').value.trim();
        if (!name) {
          $('template-name').focus();
          throw new Error('请输入模板名称。');
        }
        introSeconds();
        const { image, ...settings } = await packCover(draft);
        await storeTemplate({ name, image, settings });
        await listTemplates();
        $('template-name').value = '';
        feedback.textContent = '模板已保存到本机。';
      } catch (error) {
        feedback.textContent = error.message;
      }
    };
    $('cover-tool').onclick = invoke(openCover);
    $('cover-frame').onclick = invoke(() => updateCoverSource(capture));
    $('cover-upload').onclick = () => $('cover-file').click();
    $('cover-file').onchange = invoke(async (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (file) await updateCoverSource(() => loadImage(file));
    });
    for (const key of ['title', 'zoom', 'x', 'y', 'badge', 'seconds']) $('cover-' + key).oninput = drawCover;
    $('cover-close').onclick = () => $('cover-dialog').close();
    $('cover-dialog').onclose = () => {
      cover = draft;
      ui.edited();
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
        const seconds = introSeconds();
        const a = await saveImage($('cover-preview'), '封面片头');
        addToTrack(a, 'start', seconds);
        $('cover-dialog').close();
      } finally {
        button.disabled = false;
      }
    });
  }
  return {
    bind,
    music,
    syncAudio,
    reset,
    projectMedia,
    prepareVideos,
    versionEdit,
    versionSize: (aspect) => canvasSize(original.meta, aspect),
    canPan,
    panClip,
    restoreMedia,
    rebuild,
    panel,
    gesture,
    drawTracks,
    clipRows: () => rows,
    paintPictures,
    paintTransition,
    sequenceRequest,
    pictureLayers,
    recognize,
    cutSubtitle(range) {
      const next = cutOutRange(state.clips, state.trim, range.startFrame, range.endFrame, ui.frames());
      const cut = range.startFrame - state.trim.startFrame;
      applyClips(next, null, cut);
      state.panel = 'subtitle';
      ui.render();
    },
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
    dirty: () =>
      !!cover ||
      assets.size > 1 ||
      state.pictures.length ||
      state.sequence ||
      hasAudioEdit(state.clips[0]?.audio)
  };
}
