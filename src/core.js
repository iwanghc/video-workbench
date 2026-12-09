export const clamp = (x, min, max) => Math.max(min, Math.min(max, x));

// Every edit uses a real presentation-timestamp boundary, including VFR videos.
export function nearestFrame(frames, time) {
  let lo = 0, hi = frames.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (frames[mid] < time) lo = mid + 1;
    else hi = mid;
  }
  if (lo && Math.abs(frames[lo - 1] - time) <= Math.abs(frames[lo] - time) + 1e-10) return lo - 1;
  return lo;
}

export function displayedFrame(frames, time) {
  let lo = 0, hi = frames.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (frames[mid] <= time + 1e-7) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export function timeLabel(value, precise = true) {
  const ms = Math.round(Math.max(0, value) * 1000);
  return `${String(Math.floor(ms / 60000)).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}${precise ? '.' + String(ms % 1000).padStart(3, '0') : ''}`;
}

export function parseTime(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return NaN;
  const s = raw.trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const match = s.match(/^(\d+):(\d{1,2})(?:\.(\d{1,6}))?$/);
  if (!match || Number(match[2]) >= 60) return NaN;
  return Number(match[1]) * 60 + Number(match[2]) + Number('0.' + (match[3] || '0'));
}

export const visible = (caption, frame) => caption.startFrame <= frame && frame < caption.endFrame;

export const SPEEDS = [.5, 1, 2, 4, 8];

// Rates attach to source frames. Text and subtitle cues therefore stay attached
// to their picture, even when an earlier segment changes the edited clock.
export function setSpeed(segments, range, rate) {
  if (!SPEEDS.includes(rate) || range.startFrame >= range.endFrame) throw new Error('倍速区间无效');
  const next = [];
  for (const s of segments) {
    if (s.endFrame <= range.startFrame || s.startFrame >= range.endFrame) next.push({ ...s });
    else {
      if (s.startFrame < range.startFrame) next.push({ ...s, endFrame: range.startFrame });
      if (s.endFrame > range.endFrame) next.push({ ...s, startFrame: range.endFrame });
    }
  }
  if (rate !== 1) next.push({ ...range, rate });
  const result = [];
  for (const s of next.sort((a, b) => a.startFrame - b.startFrame)) {
    const last = result.at(-1);
    if (last?.endFrame === s.startFrame && last.rate === s.rate) last.endFrame = s.endFrame;
    else result.push(s);
  }
  return result;
}

export function speedAt(segments, frame) {
  return segments.find(s => s.startFrame <= frame && frame < s.endFrame)?.rate || 1;
}

export function retimeMeta(meta, segments) {
  if (!segments.length) return meta;
  const frames = [meta.frames[0]];
  let index = 0, minFrameDuration = Infinity;
  for (let i = 0; i < meta.frameCount; i++) {
    while (index < segments.length && segments[index].endFrame <= i) index++;
    const s = segments[index], rate = s && s.startFrame <= i ? s.rate : 1;
    const duration = (meta.frames[i + 1] - meta.frames[i]) / rate;
    frames.push(frames.at(-1) + duration);
    minFrameDuration = Math.min(minFrameDuration, duration);
  }
  return { ...meta, frames, duration: frames.at(-1), minFrameDuration };
}

// SRT and WebVTT are parsed in the browser; no subtitle file is retained.
export function parseSubtitles(raw) {
  const input = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  const clock = value => {
    const match = value.match(/^(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{3})$/);
    if (!match || +match[2] >= 60 || +match[3] >= 60) return NaN;
    return +(match[1] || 0) * 3600 + +match[2] * 60 + +match[3] + +match[4] / 1000;
  };
  const cues = [];
  for (const block of input.split(/\n[ \t]*\n/)) {
    const lines = block.split('\n');
    if (/^(WEBVTT|NOTE(?:\s|$)|STYLE$|REGION$)/.test(lines[0])) continue;
    const i = lines.findIndex(line => line.includes('-->'));
    if (i < 0) throw new Error('字幕格式无效，请上传有效的 SRT 或 VTT 文件。');
    const match = lines[i].match(/^(\S+)\s+-->\s+(\S+)(?:\s+.*)?$/);
    const start = match ? clock(match[1]) : NaN, end = match ? clock(match[2]) : NaN;
    const text = lines.slice(i + 1).join('\n').replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    if (!Number.isFinite(start + end) || start >= end || !text.trim() || text.length > 5000) throw new Error('字幕时间或内容无效，请检查文件。');
    cues.push({ start, end, text });
    if (cues.length > 300) throw new Error('当前最多支持 300 条文字和字幕，请拆分字幕文件。');
  }
  if (!cues.length) throw new Error('文件中没有可用的字幕。');
  return cues.sort((a, b) => a.start - b.start || a.end - b.end);
}

export function trimBoundary(trim, edge, frame, frameCount) {
  return edge === 'start'
    ? { startFrame: clamp(frame, 0, trim.endFrame - 1), endFrame: trim.endFrame }
    : { startFrame: trim.startFrame, endFrame: clamp(frame, trim.startFrame + 1, frameCount) };
}

export function clipCaptionRange(caption, trim) {
  const startFrame = Math.max(caption.startFrame, trim.startFrame);
  const endFrame = Math.min(caption.endFrame, trim.endFrame);
  return startFrame < endFrame ? { ...caption, startFrame, endFrame } : null;
}

export function timelineScale(meta, viewportWidth, zoom, fit = false) {
  if (fit) return Math.max(.001, (viewportWidth - 32) / meta.duration);
  const max = Math.max(2160, 6 / meta.minFrameDuration);
  return 72 * Math.pow(max / 72, zoom / 100);
}

export function timelineScrollTarget(x, left, width, contentWidth) {
  const margin = Math.min(120, Math.max(24, width * .15));
  const target = x > left + width - margin ? x - width * .65 : x < left + margin ? x - margin : left;
  return clamp(target, 0, Math.max(0, contentWidth - width));
}

function captionId() {
  // getRandomValues also works when the workstation is opened over HTTP by IP.
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function newCaption(meta, frame, id = captionId()) {
  if (frame >= meta.frameCount) return null;
  const fontSize = Math.max(16, Math.round(meta.height * .052));
  const endFrame = clamp(nearestFrame(meta.frames, meta.frames[frame] + 3), frame + 1, meta.frameCount);
  return {
    id, text: '请输入文本', startFrame: frame, endFrame,
    x: meta.width / 2, y: meta.height * .86, width: meta.width * .8,
    font: 'sans', fontSize, weight: 700, italic: false, underline: false,
    align: 'center', lineHeight: 1.35, letterSpacing: 0,
    color: '#ffffff', strokeColor: '#000000', strokeWidth: Math.max(1, fontSize * .065),
    background: false, backgroundColor: '#17191e', opacity: 100, rotation: 0,
  };
}

export function copyCaption(original, meta, frame, id = captionId()) {
  if (frame >= meta.frameCount) return null;
  const duration = meta.frames[original.endFrame] - meta.frames[original.startFrame];
  const target = meta.frames[frame] + duration;
  return {
    caption: { ...structuredClone(original), id, startFrame: frame,
      endFrame: clamp(nearestFrame(meta.frames, target), frame + 1, meta.frameCount) },
    shortened: target > meta.duration + 1e-7,
  };
}

export function moveCaption(caption, meta, targetFrame) {
  const duration = meta.frames[caption.endFrame] - meta.frames[caption.startFrame];
  const startFrame = clamp(targetFrame, 0, Math.max(0, nearestFrame(meta.frames, meta.duration - duration)));
  const endFrame = clamp(nearestFrame(meta.frames, meta.frames[startFrame] + duration), startFrame + 1, meta.frameCount);
  return { startFrame, endFrame };
}

export function arrangeTracks(captions) {
  const ends = [], rows = new Map();
  for (const c of [...captions].sort((a, b) => a.startFrame - b.startFrame || a.endFrame - b.endFrame)) {
    let row = ends.findIndex(end => end <= c.startFrame);
    if (row < 0) row = ends.length;
    ends[row] = c.endFrame;
    rows.set(c.id, row);
  }
  return { rows, count: Math.max(1, ends.length) };
}

export class History {
  constructor() { this.reset(); }
  reset() { this.past = []; this.future = []; }
  push(before, after) {
    if (JSON.stringify(before) === JSON.stringify(after)) return false;
    this.past.push(structuredClone(before));
    if (this.past.length > 100) this.past.shift();
    this.future = [];
    return true;
  }
  undo(current) {
    if (!this.past.length) return current;
    this.future.push(structuredClone(current));
    return this.past.pop();
  }
  redo(current) {
    if (!this.future.length) return current;
    this.past.push(structuredClone(current));
    return this.future.pop();
  }
}

export function subtitleFile(captions, frames, trim, format) {
  const cues = captions.filter(c => c.kind === 'subtitle' && c.text.trim())
    .map(c => clipCaptionRange(c, trim)).filter(Boolean)
    .sort((a, b) => a.startFrame - b.startFrame || a.endFrame - b.endFrame);
  if (!cues.length) throw new Error('保留区间内没有可导出的字幕。');
  const clock = ms => {
    const pad = n => String(n).padStart(2, '0');
    return pad(Math.floor(ms / 3600000)) + ':' + pad(Math.floor(ms / 60000) % 60) + ':' +
      pad(Math.floor(ms / 1000) % 60) + (format === 'vtt' ? '.' : ',') + String(ms % 1000).padStart(3, '0');
  };
  const ms = frame => Math.round((frames[frame] - frames[trim.startFrame]) * 1000);
  const blocks = cues.map((c, index) => {
    const text = c.text.trim().replace(/\r\n?/g, '\n').replace(/\n[ \t]*\n+/g, '\n')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return (format === 'srt' ? (index + 1) + '\n' : '') + clock(ms(c.startFrame)) + ' --> ' +
      clock(Math.max(ms(c.startFrame) + 1, ms(c.endFrame))) + '\n' + text;
  });
  return (format === 'vtt' ? 'WEBVTT\n\n' : '') + blocks.join('\n\n') + '\n';
}
