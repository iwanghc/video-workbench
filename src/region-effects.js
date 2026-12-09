import { arrangeTracks, clamp, nearestFrame, parseTime, timeLabel, visible } from './core.js';
import { editId } from './sequence.js';

const $ = (id) => document.getElementById(id);
const names = { zoom: '局部放大', mask: '区域遮挡' };

// Store normalized edges so a draft can be opened in any project aspect.
export function pixelRect(region, size) {
  const x = clamp(Math.round(region.x * size.width), 0, size.width - 1);
  const y = clamp(Math.round(region.y * size.height), 0, size.height - 1);
  return {
    x,
    y,
    width: clamp(Math.round((region.x + region.w) * size.width) - x, 1, size.width - x),
    height: clamp(Math.round((region.y + region.h) * size.height) - y, 1, size.height - y)
  };
}

export function activeZoom(effects, frame) {
  return effects.findLast((e) => e.kind === 'zoom' && visible(e, frame));
}

export function paintMasks(ctx, effects, frame, size, skipId) {
  for (const e of effects) {
    if (e.kind !== 'mask' || e.id === skipId || !visible(e, frame)) continue;
    const r = pixelRect(e, size);
    ctx.fillStyle = '#000';
    ctx.fillRect(r.x, r.y, r.width, r.height);
  }
}

function boxBetween(a, b, kind) {
  let w = Math.abs(b.x - a.x),
    h = Math.abs(b.y - a.y);
  if (kind === 'zoom') {
    w = h = Math.min(Math.max(w, h), b.x < a.x ? a.x : 1 - a.x, b.y < a.y ? a.y : 1 - a.y);
  }
  return { x: b.x < a.x ? a.x - w : a.x, y: b.y < a.y ? a.y - h : a.y, w, h };
}

export function regionEditor(state, ui) {
  let draft = null;
  const current = () => state.effects.find((e) => e.id === state.effectId);
  const overlay = $('overlay');
  const norm = (point) => ({
    x: clamp(point.x / overlay.width, 0, 1),
    y: clamp(point.y / overlay.height, 0, 1)
  });
  const clear = () => {
    draft = null;
    overlay.classList.remove('region-drawing');
  };
  function cancel() {
    if (!draft) return false;
    clear();
    ui.render();
    return true;
  }
  function select(effect, jump = false) {
    clear();
    ui.flush();
    ui.pause();
    state.selected = null;
    state.pictureId = null;
    state.effectId = effect.id;
    state.panel = 'effects';
    if (jump && !visible(effect, ui.previewFrame())) ui.seek(effect.startFrame, true);
    ui.render();
  }
  function begin(kind, edit) {
    ui.pause();
    if (edit && !visible(edit, ui.previewFrame())) ui.seek(edit.startFrame, true);
    const startFrame = ui.previewFrame();
    if (!edit && (startFrame < state.trim.startFrame || startFrame >= state.trim.endFrame))
      return ui.toast('请先将播放头移到保留区间内。', true);
    if (!edit && state.effects.length >= 100) return ui.toast('画面效果最多支持 100 段。', true);
    const endFrame = clamp(
      nearestFrame(ui.frames(), ui.frames()[startFrame] + 3),
      startFrame + 1,
      state.trim.endFrame
    );
    draft = {
      kind,
      startFrame,
      endFrame,
      id: edit?.id,
      rect: edit ? { x: edit.x, y: edit.y, w: edit.w, h: edit.h } : null
    };
    overlay.focus({ preventScroll: true });
    ui.render();
    if (window.matchMedia?.('(max-width:780px)').matches) overlay.scrollIntoView({ block: 'center' });
  }
  function remove() {
    const e = current();
    if (!e) return;
    clear();
    ui.change(() => {
      state.effects = state.effects.filter((item) => item.id !== e.id);
      state.effectId = null;
    });
  }
  function gesture(event, point) {
    if (!draft) return false;
    const session = draft,
      a = norm(point),
      original = session.rect;
    const resize =
      original &&
      Math.abs(a.x - original.x - original.w) * overlay.clientWidth < 12 &&
      Math.abs(a.y - original.y - original.h) * overlay.clientHeight < 12;
    const move =
      original &&
      !resize &&
      a.x >= original.x &&
      a.x <= original.x + original.w &&
      a.y >= original.y &&
      a.y <= original.y + original.h;
    let dragged = false;
    const apply = (ev) => {
      if (draft !== session) return;
      if (!dragged && Math.hypot(ev.clientX - event.clientX, ev.clientY - event.clientY) < 4) return;
      dragged = true;
      const b = norm(ui.point(ev));
      session.rect = move
        ? {
            ...original,
            x: clamp(original.x + b.x - a.x, 0, 1 - original.w),
            y: clamp(original.y + b.y - a.y, 0, 1 - original.h)
          }
        : boxBetween(resize ? { x: original.x, y: original.y } : a, b, session.kind);
      ui.paint();
    };
    ui.drag(event, apply, (canceled) => {
      if (draft !== session) return;
      const rect = session.rect;
      if (
        canceled ||
        !dragged ||
        !rect ||
        rect.w * overlay.clientWidth < 3 ||
        rect.h * overlay.clientHeight < 3
      ) {
        session.rect = original;
        ui.paint();
        return;
      }
      clear();
      ui.change(() => {
        if (session.id) Object.assign(current(), rect);
        else {
          const e = {
            id: editId(),
            kind: session.kind,
            startFrame: session.startFrame,
            endFrame: session.endFrame,
            ...rect
          };
          state.effects.push(e);
          state.effectId = e.id;
        }
      });
    });
    return true;
  }

  function preview(ctx, frame) {
    const zoom = draft?.kind === 'zoom' ? null : activeZoom(state.effects, frame);
    let transform = '';
    if (zoom) {
      const r = pixelRect(zoom, state.meta),
        sx = state.meta.width / r.width,
        sy = state.meta.height / r.height;
      transform = `scale(${sx},${sy}) translate(${(-100 * r.x) / state.meta.width}%,${(-100 * r.y) / state.meta.height}%)`;
    }
    if ($('main-picture').style.transform !== transform) $('main-picture').style.transform = transform;
    paintMasks(ctx, state.effects, frame, state.meta, draft?.id);
    if (!draft?.rect) return;
    const r = pixelRect(draft.rect, state.meta),
      unit = overlay.width / Math.max(1, overlay.clientWidth);
    ctx.save();
    ctx.lineWidth = 2 * unit;
    ctx.strokeStyle = '#b5ffe3';
    ctx.fillStyle = '#b5ffe3';
    ctx.strokeRect(r.x, r.y, r.width, r.height);
    ctx.fillRect(r.x + r.width - 6 * unit, r.y + r.height - 6 * unit, 6 * unit, 6 * unit);
    ctx.restore();
  }

  function panel() {
    const active = state.panel === 'effects',
      effect = current();
    if (!active || !state.meta) clear();
    $('effects-tool').disabled = !state.meta || state.busy;
    $('effects-tool').classList.toggle('active', active);
    $('effects-panel').hidden = !active;
    $('effects-panel').parentElement.classList.toggle('effects-mode', active);
    overlay.classList.toggle('region-drawing', !!draft);
    if (!active) return;
    $('panel-title').textContent = '画面效果';
    $('caption-count').textContent = state.effects.length;
    $('effect-hint').textContent = draft
      ? draft.id
        ? '拖动框内移动，拖右下角缩放，或在框外重新框选。'
        : draft.kind === 'zoom'
          ? '在主轨画面上拖出要放大的区域，松开后预览。'
          : '在预览中拖出需要遮挡的区域，松开后应用黑色遮挡。'
      : '将播放头移到效果开始处，选择效果后在预览中框选。';
    $('cancel-region').hidden = !draft;
    $('effect-properties').hidden = !effect || !!draft;
    if (effect) {
      $('effect-name').textContent = names[effect.kind];
      for (const [id, key] of [
        ['effect-start', 'startFrame'],
        ['effect-end', 'endFrame']
      ])
        if (document.activeElement !== $(id)) $(id).value = timeLabel(ui.frames()[effect[key]]);
    }
    const list = $('effect-list');
    list.replaceChildren();
    for (const e of state.effects) {
      const b = document.createElement('button'),
        time = document.createElement('time');
      b.classList.toggle('selected', e.id === state.effectId);
      b.textContent = names[e.kind];
      time.textContent = timeLabel(ui.frames()[e.startFrame]);
      b.append(time);
      b.onclick = () => select(e, true);
      list.append(b);
    }
  }
  function tracks(px, startDrag) {
    const track = $('effect-track'),
      label = $('effect-track-label');
    track.hidden = label.hidden = !state.effects.length;
    track.replaceChildren();
    if (track.hidden) return;
    const layout = arrangeTracks(state.effects),
      frames = ui.frames();
    track.style.height = label.style.height = layout.count * 30 + 'px';
    for (const e of state.effects) {
      const bar = document.createElement('button');
      bar.className = 'effect-clip';
      bar.dataset.id = e.id;
      bar.setAttribute('aria-pressed', String(state.panel === 'effects' && state.effectId === e.id));
      bar.title =
        names[e.kind] + ' · ' + timeLabel(frames[e.startFrame]) + ' → ' + timeLabel(frames[e.endFrame]);
      bar.textContent = names[e.kind];
      bar.style.left = frames[e.startFrame] * px + 'px';
      bar.style.width = Math.max(2, (frames[e.endFrame] - frames[e.startFrame]) * px) + 'px';
      bar.style.top = layout.rows.get(e.id) * 30 + 2 + 'px';
      for (const edge of ['start', 'end']) {
        const h = document.createElement('i');
        h.dataset.edge = edge;
        bar.append(h);
      }
      bar.onpointerdown = (ev) => startDrag(ev, e.id, true);
      bar.onclick = (ev) => {
        if (!ev.detail) select(e, true);
      };
      track.append(bar);
    }
  }
  $('effects-tool').onclick = () => {
    ui.flush();
    ui.pause();
    state.panel = 'effects';
    state.selected = null;
    state.pictureId = null;
    ui.render();
  };
  $('add-zoom').onclick = () => begin('zoom');
  $('add-mask').onclick = () => begin('mask');
  $('cancel-region').onclick = cancel;
  $('redraw-effect').onclick = () => {
    const e = current();
    if (e) begin(e.kind, e);
  };
  $('remove-effect').onclick = remove;
  for (const [id, key] of [
    ['effect-start', 'startFrame'],
    ['effect-end', 'endFrame']
  ]) {
    const input = $(id);
    input.onkeydown = (ev) => {
      if (ev.key === 'Enter') input.blur();
    };
    input.onchange = () => {
      const e = current();
      if (!e) return;
      const frames = ui.frames(),
        time = parseTime(input.value),
        frame = nearestFrame(frames, time);
      if (
        Number.isFinite(time) &&
        time >= 0 &&
        time <= frames.at(-1) + 0.0005 &&
        (key === 'startFrame' ? frame < e.endFrame : frame > e.startFrame)
      ) {
        ui.change(() => {
          e[key] = frame;
        });
        ui.seek(key === 'startFrame' ? frame : frame - 1, true);
      } else ui.toast('请输入有效的时间，效果至少保留一帧。', true);
      input.value = timeLabel(frames[e[key]]);
    };
  }
  return { clear, cancel, select, current, gesture, preview, panel, tracks, remove };
}
