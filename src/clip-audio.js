// Offsets retain the part of a linear fade already consumed by a cut.
export function hasAudioEdit(audio) {
  return (
    !!audio &&
    (audio.muted ||
      (audio.volume !== undefined && audio.volume !== 100) ||
      audio.fadeIn > 0 ||
      audio.fadeOut > 0)
  );
}

export function sliceAudio(audio, before, after) {
  if (!audio) return undefined;
  const mix = { ...audio };
  for (const [fade, offset, skipped] of [
    ['fadeIn', 'inOffset', before],
    ['fadeOut', 'outOffset', after]
  ]) {
    if (!mix[fade]) continue;
    const elapsed = (mix[offset] ?? 0) + skipped;
    if (elapsed >= mix[fade]) {
      delete mix[fade];
      delete mix[offset];
    } else if (elapsed > 0) mix[offset] = elapsed;
  }
  return hasAudioEdit(mix) ? mix : undefined;
}

export function clipGain(audio, elapsed, remaining) {
  if (!audio) return 1;
  if (audio.muted) return 0;
  const attack = audio.fadeIn ? (elapsed + (audio.inOffset ?? 0)) / audio.fadeIn : 1;
  const release = audio.fadeOut ? (remaining + (audio.outOffset ?? 0)) / audio.fadeOut : 1;
  return ((audio.volume ?? 100) / 100) * Math.max(0, Math.min(1, attack, release));
}
