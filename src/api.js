// Export responses are JSON progress lines followed by an exact-length MP4.
// No server-side jobs, retained exports or polling history are needed.
export async function readExport(response, progress, onMetadata = () => {}) {
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let pending = new Uint8Array(), fileSize = null, received = 0;
  const parts = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (fileSize !== null) { parts.push(value); received += value.length; continue; }
      const merged = new Uint8Array(pending.length + value.length); merged.set(pending); merged.set(value, pending.length); pending = merged;
      let end;
      while ((end = pending.indexOf(10)) !== -1 && fileSize === null) {
        const event = JSON.parse(decoder.decode(pending.subarray(0, end))); pending = pending.slice(end + 1);
        if (event.type === 'error') throw new Error(event.error);
        if (event.type === 'metadata') onMetadata(event.metadata);
        if (event.type === 'progress') progress(event.percent);
        if (event.type === 'file') {
          if (!Number.isSafeInteger(event.size) || event.size <= 0) throw new Error('导出视频大小不正确。');
          fileSize = event.size; progress(100);
          if (pending.length) { parts.push(pending); received += pending.length; pending = new Uint8Array(); }
        }
      }
      // Real frame timestamp tables for long VFR videos can exceed 1 MB.
      if (pending.length > 64 * 1024 * 1024) throw new Error('导出响应格式不正确。');
    }
    if (fileSize === null || received !== fileSize) throw new Error('视频下载中断，请重试导出。');
    return new Blob(parts, { type: 'video/mp4' });
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export async function readEvents(response, onEvent) {
  if (!response.ok) throw new Error((await response.json()).error || '识别失败。');
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let pending = '', result;
  const consume = line => {
    if (!line.trim()) return;
    const event = JSON.parse(line);
    if (event.type === 'error') throw new Error(event.error);
    if (event.type === 'subtitles') result = event;
    onEvent(event);
  };
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let end;
      while ((end = pending.indexOf('\n')) !== -1) { consume(pending.slice(0, end)); pending = pending.slice(end + 1); }
      if (pending.length > 4 * 1024 * 1024) throw new Error('识别响应过大。');
    }
    pending += decoder.decode(); consume(pending);
    if (!result) throw new Error('识别连接中断，请重试。');
    return result;
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
