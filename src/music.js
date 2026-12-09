import { clamp, nearestFrame, timeLabel } from './core.js';
import { clipGain, sliceAudio } from './clip-audio.js';
import { speechTimeline, duckGain } from './ducking.js';
import { editId } from './sequence.js';

const $ = (id) => document.getElementById(id);
export const musicSampleRate = 48000;
const sample = (seconds) => Math.round(seconds * musicSampleRate);
const seconds = (n) => n / musicSampleRate;
const end = (cue) => cue.start + cue.length;
const sorted = (cues) => [...cues].sort((a, b) => a.start - b.start);

// Music uses the edited clock in samples, independent of the source video's frame rate.
export function cropMusic(cues, from, to) {
  return sorted(cues).flatMap((c) => {
    const lo = Math.max(c.start, from),
      hi = Math.min(end(c), to);
    if (lo >= hi) return [];
    return [
      {
        ...c,
        start: lo - from,
        sourceIn: c.sourceIn + lo - c.start,
        length: hi - lo,
        audio: sliceAudio(c.audio, seconds(lo - c.start), seconds(end(c) - hi))
      }
    ];
  });
}

async function musicDuration(url) {
  const el = document.createElement('audio');
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('读取音乐超时，请重试。')), 20000);
      el.onloadedmetadata = () => {
        clearTimeout(timer);
        resolve();
      };
      el.onerror = () => {
        clearTimeout(timer);
        reject(new Error('浏览器无法读取这首音乐，请选择 MP3、WAV 或 M4A 文件。'));
      };
      el.preload = 'metadata';
      el.src = url;
    });
    if (!Number.isFinite(el.duration) || sample(el.duration) < 1) throw new Error('无法读取音乐时长。');
    return sample(el.duration);
  } finally {
    el.onerror = el.onloadedmetadata = null;
    el.removeAttribute('src');
    el.load();
  }
}

export function musicEditor(state, ui, assets, addAsset, budget) {
  const audio = $('music-player');
  const current = () => state.music.find((c) => c.id === state.musicId);
  let speech = [];
  function prepare() {
    speech =
      state.ducking && state.meta ? speechTimeline(state.clips, assets, ui.frames(), state.sequence) : [];
  }
  function missingSpeech() {
    return [...new Set(state.clips.map((c) => assets.get(c.asset)))].filter(
      (a) => a.meta && a.meta.hasAudio !== false && !a.speech
    );
  }
  async function analyze(missing) {
    for (const asset of missing) {
      $('processing-detail').textContent = '正在分析人声 · ' + asset.name;
      const response = await fetch('/api/speech-activity', { method: 'POST', body: asset.file });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.error || '人声检测服务不可用。');
      }
      const { intervals } = await response.json();
      if (!Array.isArray(intervals)) throw new Error('人声检测结果无效。');
      asset.speech = intervals;
    }
  }
  async function ensureSpeech() {
    if (state.ducking && state.music.length) await analyze(missingSpeech());
    prepare();
  }
  function bounds() {
    const f = ui.frames(),
      trim = state.trim;
    const full = trim.startFrame === 0 && trim.endFrame === state.meta.frameCount;
    return [full ? 0 : sample(f[trim.startFrame]), sample(f[trim.endFrame])];
  }
  let activeId = null,
    pending = false,
    failed = false,
    ticket = 0,
    stopTimer;
  function stop() {
    clearTimeout(stopTimer);
    if (!audio.paused || pending) audio.pause();
    activeId = null;
    pending = false;
    failed = false;
    ticket++;
  }
  function reset() {
    stop();
    if (audio.hasAttribute('src')) {
      audio.removeAttribute('src');
      audio.load();
    }
  }
  function sync(time) {
    if (!state.playing || !state.trim || !state.music.length) return stop();
    const t = sample(time),
      [lo, hi] = bounds();
    const cue = t >= lo && t < hi && state.music.find((c) => c.start <= t && t < end(c));
    if (!cue) {
      if (activeId) stop();
      return;
    }
    const asset = assets.get(cue.asset),
      changed = cue.id !== activeId;
    if (changed) {
      stop();
      activeId = cue.id;
      if (audio.getAttribute('src') !== asset.url) audio.src = asset.url;
    }
    const target = seconds(cue.sourceIn + t - cue.start);
    if (changed || (!audio.seeking && Math.abs(audio.currentTime - target) > 0.09))
      audio.currentTime = target;
    audio.muted = $('video').muted;
    audio.volume =
      clipGain(cue.audio, seconds(t - cue.start), seconds(end(cue) - t)) * duckGain(speech, time);
    if (changed) stopTimer = setTimeout(stop, Math.max(1, seconds(Math.min(end(cue), hi) - t) * 1000));
    if (!audio.paused || pending || failed) return;
    const token = ticket;
    pending = true;
    audio
      .play()
      .catch((error) => {
        if (token !== ticket || error.name === 'AbortError') return;
        failed = true;
        ui.toast('配乐试听未能启动，请暂停后重新播放。', true);
      })
      .finally(() => {
        if (token === ticket) pending = false;
      });
  }
  function select(c, jump = false) {
    ui.flush();
    ui.pause();
    state.panel = 'music';
    state.selected = state.pictureId = null;
    state.musicId = c.id;
    if (jump && state.meta) ui.seek(nearestFrame(ui.frames(), seconds(c.start)), true);
    ui.render();
  }
  function place(asset) {
    if (!state.trim) throw new Error('请先在主轨添加视频。');
    if (state.music.length >= 64) throw new Error('配乐轨最多支持 64 段音乐。');
    const [lo, hi] = bounds(),
      f = ui.frames();
    let start = clamp(sample(f[state.frame]), lo, hi),
      stopAt = hi;
    for (const c of sorted(state.music)) {
      if (end(c) <= start) continue;
      if (c.start > start) {
        stopAt = Math.min(hi, c.start);
        break;
      }
      start = end(c);
    }
    const length = Math.min(stopAt - start, asset.samples);
    if (length <= 0) throw new Error('播放头后没有空位。请缩短已有配乐，或将播放头移到空白处。');
    ui.pause();
    const c = { id: editId(), asset: asset.id, start, sourceIn: 0, length, audio: { volume: 25 } };
    ui.change(() => {
      state.music.push(c);
      state.musicId = c.id;
      state.panel = 'music';
      state.selected = state.pictureId = null;
    });
    ui.seek(nearestFrame(f, seconds(start)), true);
  }
  async function importFile(file) {
    if (!file || state.busy) return;
    if (!state.meta) throw new Error('请先在主轨添加视频。');
    if (!/\.(mp3|wav|m4a)$/i.test(file.name) || !file.size) throw new Error('请选择 MP3、WAV 或 M4A 音频。');
    budget([file]);
    ui.pause();
    ui.processing('正在导入配乐', '正在读取音乐时长…');
    let url = URL.createObjectURL(file);
    try {
      const samples = await musicDuration(url);
      const asset = addAsset({ name: file.name, file, url, kind: 'music', samples });
      url = null;
      ui.edited();
      place(asset);
    } finally {
      if (url) URL.revokeObjectURL(url);
      ui.close();
      ui.render();
    }
  }
  function remove() {
    const c = current();
    if (!c) return;
    ui.pause();
    ui.change(() => {
      state.music = state.music.filter((item) => item.id !== c.id);
      state.musicId = null;
    });
  }
  function validate(c) {
    if (c.start < 0 || c.length <= 0 || c.sourceIn < 0 || c.sourceIn + c.length > assets.get(c.asset).samples)
      throw new Error('使用范围须在音乐素材内，且时长须大于零。');
    if (state.music.some((other) => c.id !== other.id && c.start < end(other) && other.start < end(c)))
      throw new Error('这段时间已有配乐，请选择空白区间。');
  }
  function updateField(id) {
    const c = current();
    if (!c || !state.meta) return;
    const input = $(id),
      value = input.valueAsNumber;
    try {
      if (!Number.isFinite(value) || value < 0) throw new Error('请输入有效的秒数。');
      const n = sample(value),
        next = { ...c };
      const limit = sample(ui.frames().at(-1));
      if (id === 'music-start') {
        if (n >= limit) throw new Error('配乐起点须在成片结束之前。');
        next.start = n;
        next.length = Math.min(c.length, limit - n);
      }
      if (id === 'music-length') next.length = n;
      if (id === 'music-in') {
        next.sourceIn = n;
        next.length = Math.min(next.length, assets.get(c.asset).samples - n);
      }
      if (id === 'music-fade-in' || id === 'music-fade-out') {
        if (n > c.length) throw new Error('淡变时长不能超过音乐片段。');
        const isIn = id === 'music-fade-in';
        next.audio = {
          ...c.audio,
          [isIn ? 'fadeIn' : 'fadeOut']: value,
          [isIn ? 'inOffset' : 'outOffset']: 0
        };
      }
      validate(next);
      if (id === 'music-length' && end(next) > limit) throw new Error('配乐超出了成片范围，请缩短使用时长。');
      ui.change(() => Object.assign(c, next));
    } catch (error) {
      ui.toast(error.message, true);
    }
    input.blur();
    panel();
  }
  function run(action) {
    return (...args) =>
      Promise.resolve()
        .then(() => action(...args))
        .catch((e) => ui.toast(e.message, true));
  }
  function bind() {
    $('music-duck').onchange = run(async () => {
      const enabled = $('music-duck').checked;
      ui.pause();
      if (enabled) {
        ui.processing('正在检测主轨人声', '正在读取原声…');
        try {
          await analyze(missingSpeech());
        } finally {
          ui.close();
          ui.render();
        }
      }
      ui.change(() => {
        state.ducking = enabled;
        prepare();
      });
    });
    $('music-tool').onclick = () => {
      ui.flush();
      ui.pause();
      state.panel = 'music';
      state.selected = state.pictureId = null;
      ui.render();
    };
    $('music-import').onclick = () => $('music-file').click();
    $('music-file').onchange = run((e) => {
      const file = e.target.files[0];
      e.target.value = '';
      return importFile(file);
    });
    $('music-remove').onclick = remove;
    $('music-mute').onclick = () => {
      const c = current();
      if (c)
        ui.change(() => {
          c.audio = { ...c.audio, muted: !c.audio?.muted };
        });
    };
    let before;
    $('music-volume').oninput = () => {
      const c = current();
      if (!c) return;
      before ??= ui.snapshot();
      c.audio = { ...c.audio, volume: Number($('music-volume').value) };
      $('music-level').textContent = c.audio.volume + '%';
    };
    const commit = () => {
      if (before) {
        ui.record(before);
        before = null;
        ui.render();
      }
    };
    $('music-volume').onchange = commit;
    $('music-volume').onblur = commit;
    for (const id of ['music-start', 'music-length', 'music-in', 'music-fade-in', 'music-fade-out']) {
      $(id).onchange = () => updateField(id);
      $(id).onkeydown = (e) => {
        if (e.key === 'Enter') e.target.blur();
      };
    }
  }
  function panel() {
    const active = state.panel === 'music';
    $('music-tool').disabled = !state.meta || state.busy;
    $('music-tool').classList.toggle('active', active);
    $('music-panel').hidden = !active;
    $('music-panel').parentElement.classList.toggle('music-mode', active);
    if (!active) return;
    $('panel-title').textContent = '配乐';
    $('caption-count').textContent = state.music.length;
    $('duck-control').hidden = !state.music.length;
    $('music-duck').checked = !!state.ducking;
    $('duck-status').hidden = !state.ducking || !state.music.length;
    if (state.ducking) {
      prepare();
      $('duck-status').textContent = missingSpeech().length
        ? '播放或导出时将分析新加入的视频。'
        : speech.length
          ? '检测到人声时，配乐降至当前音量的 25%，停顿后恢复。'
          : '当前主轨没有检测到可听人声。';
    }
    const library = $('music-library');
    library.replaceChildren();
    for (const asset of assets.values())
      if (asset.kind === 'music') {
        const card = document.createElement('article'),
          title = document.createElement('strong'),
          add = document.createElement('button');
        title.textContent = asset.name;
        add.textContent = '加入配乐轨';
        add.onclick = run(() => place(asset));
        card.append(title, add);
        library.append(card);
      }
    const c = current();
    $('music-settings').hidden = !c;
    if (c) {
      $('music-name').textContent = assets.get(c.asset).name;
      for (const [id, value] of [
        ['music-start', seconds(c.start)],
        ['music-length', seconds(c.length)],
        ['music-in', seconds(c.sourceIn)],
        ['music-fade-in', c.audio?.fadeIn ?? 0],
        ['music-fade-out', c.audio?.fadeOut ?? 0]
      ])
        if (document.activeElement !== $(id)) $(id).value = +value.toFixed(6);
      $('music-volume').value = c.audio?.volume ?? 100;
      $('music-level').textContent = $('music-volume').value + '%';
      $('music-volume').disabled = !!c.audio?.muted;
      $('music-mute').setAttribute('aria-pressed', String(!!c.audio?.muted));
      $('music-mute').textContent = c.audio?.muted ? '取消配乐静音' : '配乐静音';
    }
    const list = $('music-list');
    list.replaceChildren();
    for (const item of sorted(state.music)) {
      const b = document.createElement('button');
      b.classList.toggle('selected', item.id === state.musicId);
      b.textContent = assets.get(item.asset).name + ' · ' + timeLabel(seconds(item.start));
      if (state.meta && item.start >= sample(ui.frames().at(-1))) b.textContent += ' · 超出成片';
      b.onclick = () => select(item, true);
      list.append(b);
    }
  }
  function drag(e, c, px) {
    if (e.button !== 0 || state.busy) return;
    e.preventDefault();
    e.stopPropagation();
    const edge = e.target.dataset.edge,
      x = e.clientX,
      scroll = $('timeline-scroll'),
      left = scroll.scrollLeft;
    select(c);
    const before = ui.snapshot(),
      base = { ...c, length: Math.min(c.length, sample(ui.frames().at(-1)) - c.start) },
      originalLength = c.length,
      ordered = sorted(state.music),
      i = ordered.findIndex((v) => v.id === c.id);
    const prev = i ? end(ordered[i - 1]) : 0,
      next = Math.min(ordered[i + 1]?.start ?? Infinity, sample(ui.frames().at(-1)));
    const available = assets.get(c.asset).samples,
      targets = ui.snapTargets(c.id, true, true);
    let moved = false;
    ui.timelineDrag(
      e,
      (ev) => {
        const dx = ev.clientX - x + scroll.scrollLeft - left;
        if (!moved && Math.abs(dx) < 3) return;
        moved = true;
        const isLeft = edge === 'start',
          isRight = edge === 'end';
        const min = isLeft
          ? Math.max(prev - base.start, -base.sourceIn)
          : isRight
            ? 1 - base.length
            : prev - base.start;
        const max = isLeft
          ? base.length - 1
          : isRight
            ? Math.min(next - end(base), available - base.sourceIn - base.length)
            : next - end(base);
        if (max < min) return;
        const edges = isLeft ? [base.start] : isRight ? [end(base)] : [base.start, end(base)];
        const delta = sample(dx / px);
        const f = ui.frames();
        const match = ui.closestSnap(
          edges.map((v) => seconds(v + delta)),
          targets,
          ev,
          (frame, index, time) => {
            const d = sample(time) - edges[index];
            return d >= min && d <= max;
          }
        );
        const d = match
          ? sample(match.time ?? f[match.frame]) - edges[match.edgeIndex]
          : clamp(delta, min, max);
        if (!isRight) c.start = base.start + d;
        if (isLeft) {
          c.sourceIn = base.sourceIn + d;
          c.length = base.length - d;
        }
        if (!isLeft) c.length = base.length + (isRight ? d : 0);
        ui.render();
        ui.showSnap(match);
      },
      (cancel) => {
        ui.showSnap(null);
        if (cancel) Object.assign(c, base, { length: originalLength });
        else if (moved) ui.record(before);
        else select(c, true);
        ui.render();
      }
    );
  }
  function tracks(px) {
    const parent = $('music-track');
    parent.hidden = $('music-track-label').hidden = !state.music.length;
    parent.replaceChildren();
    const limit = sample(ui.frames().at(-1));
    for (const c of state.music) {
      if (c.start >= limit) continue;
      const b = document.createElement('button');
      b.className = 'music-clip';
      b.textContent = assets.get(c.asset).name;
      b.title = b.textContent + ' · ' + timeLabel(seconds(c.start)) + ' → ' + timeLabel(seconds(end(c)));
      b.style.left = seconds(c.start) * px + 'px';
      b.style.width = Math.max(2, seconds(Math.min(limit, end(c)) - c.start) * px) + 'px';
      b.setAttribute('aria-pressed', String(state.panel === 'music' && state.musicId === c.id));
      for (const edge of ['start', 'end']) {
        const h = document.createElement('i');
        h.dataset.edge = edge;
        b.append(h);
      }
      b.onpointerdown = (e) => drag(e, c, px);
      b.onclick = (e) => {
        if (e.detail === 0) select(c, true);
      };
      parent.append(b);
    }
  }
  function pack() {
    const [lo, hi] = bounds(),
      cues = [],
      files = [],
      ids = new Map();
    for (const c of cropMusic(state.music, lo, hi)) {
      if (c.audio?.muted || c.audio?.volume === 0) continue;
      if (!ids.has(c.asset)) {
        ids.set(c.asset, files.length);
        files.push(assets.get(c.asset).file);
      }
      cues.push({
        asset: ids.get(c.asset),
        start: c.start,
        sourceIn: c.sourceIn,
        length: c.length,
        audio: c.audio
      });
    }
    const from = seconds(lo),
      to = seconds(hi);
    const duck = speech.filter(([a, b]) => a < to && b > from).map(([a, b]) => [a - from, b - from]);
    return {
      files,
      spec: cues.length ? { sizes: files.map((f) => f.size), cues, ...(duck.length && { duck }) } : undefined
    };
  }
  return {
    bind,
    panel,
    tracks,
    remove,
    pack,
    reset,
    stop,
    sync,
    importFile,
    prepare,
    ensureSpeech,
    missingSpeech,
    bakeTrim: () => {
      const [lo, hi] = bounds();
      state.music = cropMusic(state.music, lo, hi);
      if (!current()) state.musicId = null;
    }
  };
}
