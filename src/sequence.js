import { clamp, displayedFrame } from './core.js';

let serial = 0;
export const editId = () => 'media-' + ++serial;
export const sourceTime = (asset, frame) => (asset.meta ? asset.meta.frames[frame] : frame / 30);

export function positions(clips) {
  let offset = 0;
  return clips.map((clip) => {
    const first = offset;
    offset += clip.end - clip.start;
    return { clip, first, last: offset };
  });
}

export function sequenceMeta(clips, assets, original) {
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
  const ratio = (original.width * original.sar) / original.height;
  const height = Math.max(2, 2 * Math.round(Math.min(original.height, 4096 / ratio) / 2));
  const width = clamp(2 * Math.round((height * ratio) / 2), 2, 4096);
  return {
    ...original,
    width,
    height,
    sar: 1,
    frames,
    fps: 30,
    frameCount: frames.length - 1,
    minFrameDuration,
    duration: frames.at(-1)
  };
}

// Intersect edits in the old clip's source-frame coordinates. A split can
// produce two independent cues, while repeated uses of one file stay distinct.
export function remapRanges(items, oldClips, newClips) {
  const old = new Map(positions(oldClips).map((row) => [row.clip.id, row]));
  const used = new Set();
  const result = [];
  for (const { clip, first } of positions(newClips)) {
    const origin = old.get(clip.from ?? clip.id);
    if (!origin) continue;
    for (const item of items) {
      const lo = Math.max(origin.clip.start, clip.start, origin.clip.start + item.startFrame - origin.first);
      const hi = Math.min(origin.clip.end, clip.end, origin.clip.start + item.endFrame - origin.first);
      if (lo >= hi) continue;
      const value = { ...item, startFrame: first + lo - clip.start, endFrame: first + hi - clip.start };
      if (item.id && used.has(item.id)) value.id = editId();
      used.add(item.id);
      result.push(value);
    }
  }
  return result;
}

export function sliceClips(clips, start, end) {
  return positions(clips).flatMap(({ clip, first, last }) => {
    const lo = Math.max(first, start),
      hi = Math.min(last, end);
    return lo < hi ? [{ ...clip, start: clip.start + lo - first, end: clip.start + hi - first }] : [];
  });
}

export function insertAt(clips, frame, additions) {
  const before = sliceClips(clips, 0, frame),
    after = sliceClips(clips, frame, Infinity);
  if (before.length && after[0]?.id === before.at(-1).id) {
    after[0] = { ...after[0], from: after[0].id, id: editId() };
  }
  return [...before, ...additions, ...after];
}

export function frameParts(clips, trim, speeds) {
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
      parts.push({
        asset: clip.asset,
        fit: clip.fit,
        startFrame: clip.start + start - first,
        endFrame: clip.start + edges[i] - first,
        rate: speed?.rate ?? 1
      });
    }
  }
  return parts;
}

// A second media element seeks the following clip while the first is playing.
export class SequencePlayer {
  constructor(container) {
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
    el.style.objectFit = row.clip.fit;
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
    }
    this.videos.forEach((v) => {
      v.hidden = v !== el;
    });
    this.image.hidden = !!el;
    if (!el) {
      this.image.src = asset.url;
      this.image.style.objectFit = row.clip.fit;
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
            el.muted = muted();
            el.playbackRate = rateAt(frame);
          } else {
            frame = clamp(
              displayedFrame(edited.frames, edited.frames[origin] + (performance.now() - started) / 1000),
              origin,
              limit
            );
          }
          if (frame < limit) tick(frame);
        }
        if (asset.meta) el.pause();
      }
      if (ticket === this.ticket) finish();
    } catch (error) {
      if (ticket === this.ticket) fail(error);
    }
  }
}
