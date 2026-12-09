import { clamp, displayedFrame } from './core.js';
import { positions } from './sequence.js';

// VAD times belong to the source asset. Map them after every structural edit.
export function speechTimeline(clips, assets, times, sequence) {
  const spans = [];
  for (const row of positions(clips)) {
    const clip = row.clip,
      asset = assets.get(clip.asset);
    if (!asset.speech?.length || clip.audio?.muted || clip.audio?.volume === 0) continue;
    const frames = asset.meta.frames;
    const begin = !sequence && clip.start === 0 ? 0 : frames[clip.start];
    const end = frames[clip.end];
    function editedTime(time) {
      if (time < frames[0]) return time;
      if (time >= end) return times[row.last];
      const f = clamp(displayedFrame(frames, time), clip.start, clip.end - 1);
      const i = row.first + f - clip.start;
      return times[i] + ((time - frames[f]) / (frames[f + 1] - frames[f])) * (times[i + 1] - times[i]);
    }
    for (const [a, b] of asset.speech) {
      if (a >= end) break;
      if (b <= begin) continue;
      const lo = editedTime(Math.max(begin, a)),
        hi = editedTime(Math.min(end, b));
      if (hi <= lo) continue;
      if (spans.length && spans.at(-1)[1] + 1e-6 >= lo) spans.at(-1)[1] = hi;
      else spans.push([lo, hi]);
    }
  }
  return spans;
}

export function duckGain(spans, time) {
  let lo = 0,
    hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (spans[mid][1] <= time) lo = mid + 1;
    else hi = mid;
  }
  if (lo === spans.length || time <= spans[lo][0]) return 1;
  const [a, b] = spans[lo];
  return 1 - 0.75 * Math.min(1, (time - a) / 0.12, (b - time) / 0.22);
}
