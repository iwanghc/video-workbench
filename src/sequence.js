import { sliceAudio } from './clip-audio.js';
import { clamp, displayedFrame } from './core.js';

export const editId = () =>
  'media-' +
  Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(16).padStart(8, '0')).join('');
export const sourceTime = (asset, frame) => (asset.meta ? asset.meta.frames[frame] : frame / 30);

export function positions(clips) {
  let offset = 0;
  return clips.map((clip) => {
    const first = offset;
    offset += clip.end - clip.start;
    return { clip, first, last: offset };
  });
}

// Keep pixel dimensions even for H.264 and preserve the exact requested ratio.
export function canvasSize(original, aspect = 'source') {
  const displayWidth = original.width * original.sar,
    displayHeight = original.height;
  if (aspect === 'source') {
    const ratio = displayWidth / displayHeight;
    const height = Math.max(2, 2 * Math.round(Math.min(displayHeight, 4096 / ratio) / 2));
    return { width: clamp(2 * Math.round((height * ratio) / 2), 2, 4096), height };
  }
  const presets = { '16:9': [16, 9], '9:16': [9, 16], '1:1': [1, 1] };
  const [w, h] = presets[aspect];
  const edge = w === h ? Math.min(displayWidth, displayHeight) : Math.max(displayWidth, displayHeight);
  const step = 2 * Math.max(w, h);
  const units = clamp(Math.round(edge / step), 1, Math.floor(4096 / step)) * 2;
  return { width: w * units, height: h * units };
}

export function fitRect(width, height, sourceWidth, sourceHeight, clip) {
  const fill = clip.fit === 'cover';
  const scale = (fill ? Math.max : Math.min)(width / sourceWidth, height / sourceHeight);
  const w = sourceWidth * scale,
    h = sourceHeight * scale;
  return {
    w,
    h,
    x: (width - w) * (fill ? (clip.focusX ?? 0.5) : 0.5),
    y: (height - h) * (fill ? (clip.focusY ?? 0.5) : 0.5)
  };
}

function styleClip(el, clip) {
  el.style.objectFit = clip.fit;
  el.style.objectPosition =
    clip.fit === 'cover' ? `${(clip.focusX ?? 0.5) * 100}% ${(clip.focusY ?? 0.5) * 100}%` : '50% 50%';
}

export function sequenceMeta(clips, assets, original, aspect = 'source') {
  const frames = [0];
  let minFrameDuration = Infinity;
  for (const clip of clips) {
    const asset = assets.get(clip.asset);
    const base = frames.at(-1) - sourceTime(asset, clip.start);
    for (let i = clip.start + 1; i <= clip.end; i++) {
      const t = base + sourceTime(asset, i);
      minFrameDuration = Math.min(minFrameDuration, t - frames.at(-1));
      frames.push(t);
    }
  }
  return {
    ...original,
    ...canvasSize(original, aspect),
    sar: 1,
    frames,
    fps: 30,
    frameCount: frames.length - 1,
    minFrameDuration,
    duration: frames.at(-1)
  };
}

// Match by use of the source, so repeated copies of one asset stay independent.
// A plain split leaves a continuous caption/effect intact. An inserted gap,
// removed source interval or reorder creates independently editable fragments.
export function remapRanges(items, oldClips, newClips) {
  const old = new Map(positions(oldClips).map((row) => [row.clip.id, row]));
  const spans = positions(newClips).flatMap(({ clip, first, last }) => {
    const origin = old.get(clip.from ?? clip.id);
    if (!origin) return [];
    const shift = origin.first + clip.start - origin.clip.start - first;
    return [{ first, last, shift, oldFirst: origin.first, oldLast: origin.last }];
  });
  return items.flatMap((item) => {
    const parts = [];
    let previousEnd;
    for (const span of spans) {
      const lo = Math.max(item.startFrame, span.oldFirst, span.first + span.shift);
      const hi = Math.min(item.endFrame, span.oldLast, span.last + span.shift);
      if (lo >= hi) continue;
      const startFrame = lo - span.shift,
        endFrame = hi - span.shift;
      const previous = parts.at(-1);
      if (previous && previous.endFrame === startFrame && previousEnd === lo) {
        previous.endFrame = endFrame;
      } else {
        const part = { ...item, startFrame, endFrame };
        if (previous && item.id) part.id = editId();
        parts.push(part);
      }
      previousEnd = hi;
    }
    return parts;
  });
}

export function sliceClips(clips, start, end) {
  return positions(clips).flatMap(({ clip, first, last }) => {
    const lo = Math.max(first, start),
      hi = Math.min(last, end);
    return lo < hi ? [{ ...clip, start: clip.start + lo - first, end: clip.start + hi - first }] : [];
  });
}

export function insertAt(clips, frame, additions, timeAt) {
  const before = sliceClips(clips, 0, frame),
    after = sliceClips(clips, frame, Infinity);
  if (before.length && after[0]?.id === before.at(-1).id) {
    const left = before.at(-1),
      right = after[0];
    after[0] = { ...right, from: right.id, id: editId() };
    if (left.audio) {
      const cut = timeAt(frame);
      left.audio = sliceAudio(left.audio, 0, timeAt(frame + right.end - right.start) - cut);
      after[0].audio = sliceAudio(right.audio, cut - timeAt(frame - left.end + left.start), 0);
    }
  }
  return [...before, ...additions, ...after];
}

// Retain both sides of a transcript cut as source-frame slices. Preserve the
// old id on the first use so captions, speeds and visual edits can be remapped.
export function cutOutRange(clips, trim, from, to, times) {
  const used = new Set();
  return positions(clips).flatMap(({ clip, first, last }) => {
    const lo = Math.max(first, trim.startFrame),
      hi = Math.min(last, trim.endFrame);
    return [
      [lo, Math.min(from, hi)],
      [Math.max(to, lo), hi]
    ].flatMap(([a, b]) => {
      if (a >= b) return [];
      const part = { ...clip, start: clip.start + a - first, end: clip.start + b - first };
      if (clip.audio) part.audio = sliceAudio(clip.audio, times[a] - times[lo], times[hi] - times[b]);
      if (used.has(clip.id)) {
        part.from = clip.id;
        part.id = editId();
      }
      used.add(clip.id);
      return [part];
    });
  });
}

export function frameParts(clips, trim, speeds, frames) {
  const parts = [];
  for (const { clip, first, last } of positions(clips)) {
    const lo = Math.max(first, trim.startFrame),
      hi = Math.min(last, trim.endFrame);
    if (lo >= hi) continue;
    const edges = [
      ...new Set([
        lo,
        hi,
        ...speeds.flatMap((s) => [s.startFrame, s.endFrame]).filter((f) => lo < f && f < hi)
      ])
    ].sort((a, b) => a - b);
    for (let i = 1; i < edges.length; i++) {
      const start = edges[i - 1];
      const speed = speeds.find((s) => s.startFrame <= start && start < s.endFrame);
      const audio =
        clip.audio && sliceAudio(clip.audio, frames[start] - frames[lo], frames[hi] - frames[edges[i]]);
      parts.push({
        ...(audio && { audio }),
        asset: clip.asset,
        fit: clip.fit,
        focusX: clip.focusX ?? 0.5,
        focusY: clip.focusY ?? 0.5,
        startFrame: clip.start + start - first,
        endFrame: clip.start + edges[i] - first,
        rate: speed?.rate ?? 1
      });
    }
  }
  return parts;
}

// Match sequence.py: each part starts on the nearest cumulative output frame,
// then fps=30:round=up samples timestamps relative to the start of that part.
export function sequenceOutputFrame(parts, frames, firstFrame) {
  const offset = frames[firstFrame];
  const boundary = (frame) => Math.floor((frames[frame] - offset) * 30 + 0.500000001);
  let start = firstFrame;
  const spans = parts.map((part) => {
    const end = start + part.endFrame - part.startFrame;
    const span = { start, end, first: boundary(start), last: boundary(end) };
    start = end;
    return span;
  });
  return (frame) => {
    const span = spans.find((part) => frame < part.end);
    if (!span) return spans.at(-1)?.last ?? 0;
    const local = Math.ceil((frames[frame] - frames[span.start]) * 30 - 1e-7);
    return clamp(span.first + local, span.first, span.last);
  };
}

// A second media element seeks the following clip while the first is playing.
export class SequencePlayer {
  constructor(container, applyVolume) {
    this.applyVolume = applyVolume;
    this.container = container;
    this.videos = [...container.querySelectorAll('video')];
    this.image = container.querySelector('img');
    this.active = 0;
    this.ticket = 0;
  }
  stop() {
    this.ticket++;
    this.videos.forEach((el) => {
      if (!el.paused) el.pause();
    });
  }
  reset() {
    this.stop();
    for (const el of this.videos) {
      if (el.hasAttribute('src')) {
        el.removeAttribute('src');
        el.load();
      }
      delete el.dataset.clip;
    }
    this.image.removeAttribute('src');
    this.image.hidden = true;
  }
  load(el, row, asset, frame) {
    const time =
      sourceTime(asset, frame) +
      Math.min(0.0005, (sourceTime(asset, frame + 1) - sourceTime(asset, frame)) / 4);
    if (el.dataset.url !== asset.url || !el.hasAttribute('src')) {
      el.dataset.url = asset.url;
      el.src = asset.url;
    }
    el.dataset.clip = row.clip.id;
    styleClip(el, row.clip);
    if (Math.abs(el.currentTime - time) > 0.0001) el.currentTime = time;
  }
  show(rows, frame, assets, muted) {
    const index = rows.findIndex((row) => frame < row.last);
    const row = rows[index],
      asset = assets.get(row.clip.asset);
    let el;
    if (asset.meta) {
      if (this.videos[1 - this.active].dataset.clip === row.clip.id) this.active = 1 - this.active;
      el = this.videos[this.active];
      this.load(el, row, asset, row.clip.start + frame - row.first);
      el.muted = muted;
      this.applyVolume(el, row, frame);
    }
    this.videos.forEach((v) => {
      v.hidden = v !== el;
    });
    this.image.hidden = !!el;
    if (!el) {
      this.image.src = asset.url;
      styleClip(this.image, row.clip);
    }
    const next = rows[index + 1];
    if (next && assets.get(next.clip.asset).meta) {
      const standby = this.videos[1 - this.active];
      standby.muted = true;
      this.load(standby, next, assets.get(next.clip.asset), next.clip.start);
    }
    return el || this.image;
  }
  async play(rows, initial, end, assets, edited, rateAt, muted, tick, finish, fail) {
    this.stop();
    const ticket = this.ticket;
    let frame = initial;
    try {
      while (ticket === this.ticket && frame < end) {
        const row = rows.find((r) => frame < r.last),
          asset = assets.get(row.clip.asset);
        const el = this.show(rows, frame, assets, muted());
        const limit = Math.min(end, row.last),
          origin = frame;
        if (asset.meta) {
          el.playbackRate = rateAt(frame);
          if (el.readyState < 3 || el.seeking) tick(frame, null);
          await el.play();
          if (ticket !== this.ticket) return;
        }
        const started = performance.now();
        while (frame < limit && ticket === this.ticket) {
          await new Promise(requestAnimationFrame);
          if (ticket !== this.ticket) return;
          if (asset.meta) {
            const t = el.currentTime;
            frame =
              el.ended || t >= sourceTime(asset, row.clip.start + limit - row.first) - 0.00001
                ? limit
                : clamp(row.first + displayedFrame(asset.meta.frames, t) - row.clip.start, origin, limit);
            this.applyVolume(el, row, Math.min(frame, limit - 1));
            el.muted = muted();
            el.playbackRate = rateAt(frame);
          } else {
            frame = clamp(
              displayedFrame(edited.frames, edited.frames[origin] + (performance.now() - started) / 1000),
              origin,
              limit
            );
          }
          if (frame < limit) {
            const clock = asset.meta
              ? el.readyState < 3 || el.seeking
                ? null
                : edited.frames[frame] +
                  (el.currentTime - sourceTime(asset, row.clip.start + frame - row.first)) / rateAt(frame)
              : edited.frames[origin] + (performance.now() - started) / 1000;
            tick(frame, clock);
          }
        }
        if (asset.meta) el.pause();
      }
      if (ticket === this.ticket) finish();
    } catch (error) {
      if (ticket === this.ticket) fail(error);
    }
  }
}
