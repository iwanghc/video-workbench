import { clamp, displayedFrame, speedAt } from './core.js';
import { sourceTime } from './sequence.js';

export const transitionNames = { black: '淡入黑场', dissolve: '交叉溶解' };

// A junction belongs to these two uses of the assets, including after a split.
export function preserveTransitions(previous, next) {
  const old = new Map(previous.map((c) => [c.id, c.transition]));
  return next.map(({ from, ...clip }, index) => {
    const left = next[index - 1],
      setting = old.get(from ?? clip.id);
    delete clip.transition;
    if (left && setting && setting.left === (left.from ?? left.id))
      clip.transition = { ...setting, left: left.id };
    return clip;
  });
}

export function cutWindow(left, right, frames, duration) {
  const cut = frames[right.first];
  // Reserve half of either clip for its other junction, including after retiming.
  const half = Math.min(duration, cut - frames[left.first], frames[right.last] - cut) / 2;
  return { cut, half };
}

export function transitionAt(rows, index, frames, time) {
  for (const i of [index, index + 1]) {
    const right = rows[i],
      left = rows[i - 1],
      setting = right?.clip.transition;
    if (!left || !setting || setting.left !== left.clip.id) continue;
    const { cut, half } = cutWindow(left, right, frames, setting.duration);
    const phase = 1 - Math.abs(time - cut) / half;
    if (phase <= 0) continue;
    return {
      kind: setting.kind,
      cut,
      half,
      before: time < cut,
      left,
      right,
      opacity: clamp(phase, 0, 1) * (setting.kind === 'black' ? 1 : 0.5)
    };
  }
  return null;
}

export function handleAt(window, assets, speeds, time) {
  const row = window.before ? window.right : window.left;
  const clip = row.clip,
    asset = assets.get(clip.asset);
  const edge = window.before ? clip.start : clip.end;
  const rate = speedAt(speeds, window.before ? row.first : row.last - 1);
  return { clip, asset, edge, rate, time: sourceTime(asset, edge) + (time - window.cut) * rate };
}

export function transitionPreview(layer) {
  const video = layer.querySelector('video'),
    image = layer.querySelector('img');
  let target = null;
  function hide() {
    if (!video.paused) video.pause();
    target = null;
    layer.hidden = true;
  }
  function reset() {
    hide();
    image.removeAttribute('src');
    if (video.hasAttribute('src')) {
      video.removeAttribute('src');
      video.load();
    }
  }
  function position() {
    if (!target || video.readyState === 0) return;
    const { asset, time, rate, playing } = target;
    const frames = asset.meta.frames;
    const frame = clamp(displayedFrame(frames, time), 0, frames.length - 2);
    const move = playing && time >= frames[0] && time < frames.at(-2);
    const t = move ? time : frames[frame] + Math.min(0.0005, (frames[frame + 1] - frames[frame]) / 4);
    if (!move && !video.paused) video.pause();
    if ((!move || !video.seeking) && Math.abs(t - video.currentTime) > (move ? 0.07 : 0.0001))
      video.currentTime = t;
    video.playbackRate = rate;
    if (move && video.paused) video.play().catch(() => {});
  }
  video.addEventListener('loadedmetadata', position);
  function show(window, handle, playing) {
    if (!window) {
      hide();
      return;
    }
    layer.hidden = false;
    layer.style.opacity = window.opacity;
    video.hidden = !handle?.asset.meta;
    image.hidden = !handle || !!handle.asset.meta;
    if (!handle || !handle.asset.meta) {
      target = null;
      if (!video.paused) video.pause();
    }
    if (!handle) return;
    const { clip, asset } = handle;
    const el = asset.meta ? video : image;
    el.style.objectFit = clip.fit;
    el.style.objectPosition =
      clip.fit === 'cover' ? `${(clip.focusX ?? 0.5) * 100}% ${(clip.focusY ?? 0.5) * 100}%` : 'center';
    if (el.getAttribute('src') !== asset.url) el.src = asset.url;
    if (asset.meta) {
      target = { ...handle, playing };
      position();
    }
  }
  async function capture(ctx, window, handle, rect) {
    if (!window) return;
    const width = ctx.canvas.width,
      height = ctx.canvas.height;
    // Composite the transparent image and letterbox at full strength before fading.
    const plate = document.createElement('canvas');
    plate.width = width;
    plate.height = height;
    const g = plate.getContext('2d');
    g.fillStyle = '#000';
    g.fillRect(0, 0, width, height);
    if (handle) {
      show(window, handle, false);
      const el = handle.asset.meta ? video : image;
      if (!handle.asset.meta) await image.decode();
      else {
        const deadline = performance.now() + 5000;
        while (video.readyState < 2 || video.seeking) {
          if (performance.now() > deadline) throw new Error('转场画面尚未解码，请稍后重试。');
          await new Promise(requestAnimationFrame);
        }
      }
      g.drawImage(el, rect.x, rect.y, rect.w, rect.h);
    }
    ctx.save();
    ctx.globalAlpha = window.opacity;
    ctx.drawImage(plate, 0, 0);
    ctx.restore();
  }
  return { reset, show, capture };
}
