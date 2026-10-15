export const FONTS = {
  sans: { name: '思源黑体 · 中英', family: 'WorkbenchSans', italic: true, weights: [400, 500, 700, 900] },
  serif: { name: '思源宋体 · 中英', family: 'WorkbenchSerif', italic: false, weights: [400, 500, 700, 900] },
};

export async function loadFonts() {
  const sources = [
    ['WorkbenchSans', '/public/fonts/NotoSansSC.ttf'],
    ['WorkbenchSerif', '/public/fonts/NotoSerifSC.ttf'],
  ];
  await Promise.all(sources.map(async ([name, url]) => {
    const face = new FontFace(name, `url(${url})`, { weight: '100 900' });
    await face.load();
    document.fonts.add(face);
  }));
}

const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' });
const characters = text => [...graphemes.segment(text)].map(x => x.segment);
const layoutCache = new WeakMap();
const layerCache = new WeakMap();

function setFont(ctx, caption) {
  ctx.font = `${caption.weight} ${caption.fontSize}px ${FONTS[caption.font].family}`;
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.lineJoin = 'round';
}

function measure(ctx, text, spacing) {
  const chars = characters(text);
  return chars.reduce((sum, ch) => sum + ctx.measureText(ch).width, 0) + Math.max(0, chars.length - 1) * spacing;
}

export function layoutText(ctx, caption) {
  setFont(ctx, caption);
  if (layoutCache.has(caption)) return layoutCache.get(caption);
  const padding = Math.max(6, caption.fontSize * .2) + caption.strokeWidth;
  const maxWidth = Math.max(1, caption.width - padding * 2);
  const lines = [];
  for (const paragraph of caption.text.split('\n')) {
    let line = '';
    for (const char of characters(paragraph)) {
      if (line && measure(ctx, line + char, caption.letterSpacing) > maxWidth) {
        lines.push(line); line = char;
      } else line += char;
    }
    lines.push(line);
  }
  const lineStep = caption.fontSize * caption.lineHeight;
  const result = { lines, padding, lineStep, width: caption.width,
    height: Math.max(caption.fontSize * 1.2, (lines.length - 1) * lineStep + caption.fontSize * 1.2) + padding * 2 };
  layoutCache.set(caption, result);
  return result;
}

function drawLine(ctx, text, x, baseline, caption) {
  const chars = characters(text);
  ctx.save();
  // An explicit shear provides the same oblique style in preview and export,
  // including Chinese glyphs; it doesn't rely on a missing italic font face.
  if (caption.italic) {
    ctx.translate(x, baseline);
    ctx.transform(1, 0, -.2, 1, 0, 0);
    x = 0; baseline = 0;
  }
  for (const char of chars) {
    if (caption.strokeWidth > 0) {
      ctx.lineWidth = caption.strokeWidth * 2;
      ctx.strokeStyle = caption.strokeColor;
      ctx.strokeText(char, x, baseline);
    }
    ctx.fillStyle = caption.color;
    ctx.fillText(char, x, baseline);
    x += ctx.measureText(char).width + caption.letterSpacing;
  }
  ctx.restore();
}

function paintContent(ctx, caption, box) {
  setFont(ctx, caption);
  if (caption.background) {
    ctx.fillStyle = caption.backgroundColor;
    ctx.fillRect(-box.width / 2, -box.height / 2, box.width, box.height);
  }
  box.lines.forEach((line, index) => {
    const w = measure(ctx, line, caption.letterSpacing);
    const x = caption.align === 'left' ? -box.width / 2 + box.padding
      : caption.align === 'right' ? box.width / 2 - box.padding - w : -w / 2;
    const baseline = -box.height / 2 + box.padding + caption.fontSize + index * box.lineStep;
    drawLine(ctx, line, x, baseline, caption);
    if (caption.underline && w) {
      ctx.strokeStyle = caption.color;
      ctx.lineWidth = Math.max(1, caption.fontSize / 18);
      ctx.beginPath(); ctx.moveTo(x, baseline + caption.fontSize * .13);
      ctx.lineTo(x + w, baseline + caption.fontSize * .13); ctx.stroke();
    }
  });
}

export function paintCaption(ctx, caption) {
  const box = layoutText(ctx, caption);
  let layer = layerCache.get(caption);
  if (!layer) {
    layer = document.createElement('canvas');
    const margin = Math.ceil(caption.fontSize * .35 + caption.strokeWidth * 2 + 3);
    // Only local pixels within the video diagonal can ever reach the frame.
    // This bounds layers even for many manual line breaks or a very wide box.
    const limit = Math.ceil(Math.hypot(ctx.canvas.width, ctx.canvas.height) * 2 + margin * 2);
    layer.width = Math.min(limit, Math.ceil(box.width + margin * 2));
    layer.height = Math.min(limit, Math.ceil(box.height + margin * 2));
    const content = layer.getContext('2d');
    content.translate(layer.width / 2, layer.height / 2);
    paintContent(content, caption, box);
    layerCache.set(caption, layer);
  }
  // Opacity applies once to the complete element, including its background
  // and stroke; overlapping drawing operations don't increase its alpha.
  ctx.save();
  ctx.translate(caption.x, caption.y);
  ctx.rotate(caption.rotation * Math.PI / 180);
  ctx.globalAlpha = caption.opacity / 100;
  ctx.drawImage(layer, -layer.width / 2, -layer.height / 2);
  ctx.restore();
  return box;
}

export function localPoint(caption, x, y) {
  const a = -caption.rotation * Math.PI / 180;
  const dx = x - caption.x, dy = y - caption.y;
  return { x: dx * Math.cos(a) - dy * Math.sin(a), y: dx * Math.sin(a) + dy * Math.cos(a) };
}

export async function captionPNG(caption, meta) {
  const canvas = document.createElement('canvas');
  canvas.width = meta.width; canvas.height = meta.height;
  const ctx = canvas.getContext('2d');
  paintCaption(ctx, caption);
  // Cropping actual alpha pixels retains strokes, oblique overhang, rotation,
  // underlines and off-canvas clipping without changing the drawing algorithm.
  const data = ctx.getImageData(0, 0, meta.width, meta.height).data;
  let left = meta.width, top = meta.height, right = -1, bottom = -1;
  for (let y = 0; y < meta.height; y++) for (let x = 0; x < meta.width; x++) {
    if (data[(y * meta.width + x) * 4 + 3]) {
      left = Math.min(left, x); top = Math.min(top, y);
      right = Math.max(right, x); bottom = Math.max(bottom, y);
    }
  }
  if (right < left) return null;
  const crop = document.createElement('canvas');
  crop.width = right - left + 1; crop.height = bottom - top + 1;
  crop.getContext('2d').drawImage(canvas, left, top, crop.width, crop.height, 0, 0, crop.width, crop.height);
  const blob = await new Promise(resolve => crop.toBlob(resolve, 'image/png'));
  return { blob, x: left, y: top, width: crop.width, height: crop.height,
    startFrame: caption.startFrame, endFrame: caption.endFrame, size: blob.size };
}
