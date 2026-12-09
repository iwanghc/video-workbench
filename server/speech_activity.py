"""Detect speech intervals on the original media clock in a local worker."""
import json
import subprocess
import sys

from . import media, recognition


def analyze(fd):
    command = [recognition.python_binary(), '-m', 'server.speech_activity', str(fd), media.binary('ffmpeg')]
    try:
        result = subprocess.run(command, cwd=recognition.ROOT, pass_fds=(fd,), capture_output=True, timeout=1800)
    except subprocess.TimeoutExpired as exc:
        raise media.MediaError('人声分析超时，请缩短视频后再试。') from exc
    if result.returncode:
        if b'No module named' in result.stderr or b'onnxruntime package' in result.stderr:
            raise media.MediaError('本机人声检测依赖未安装，请运行 python3 scripts/setup_asr.py。')
        raise media.MediaError('无法分析原声，请确认视频音轨可以播放。')
    return json.loads(result.stdout)


def worker(fd, ffmpeg):
    import numpy as np
    from faster_whisper.vad import get_speech_timestamps, VadOptions

    rate, context = 16000, 16000
    options = VadOptions(min_speech_duration_ms=160, min_silence_duration_ms=350, speech_pad_ms=130)
    command = [ffmpeg, '-v', 'error', '-nostdin', '-copyts', '-start_at_zero', '-f', 'mov', '-i', media.fd_path(fd),
               '-map', '0:a:0', '-af', 'aresample=16000:async=1:first_pts=0', '-ac', '1', '-ar', str(rate),
               '-f', 'f32le', 'pipe:1']
    spans, offset = [], 0
    with subprocess.Popen(command, pass_fds=(fd,), stdout=subprocess.PIPE) as proc:
        try:
            # Overlap inference by one second so a sentence can cross a chunk boundary.
            chunk_size = 60 * rate * 4
            previous = b''
            current = proc.stdout.read(chunk_size)
            while current:
                following = proc.stdout.read(chunk_size)
                samples = np.frombuffer(previous + current + following[:context * 4], dtype=np.float32)
                prefix, count = len(previous) // 4, len(current) // 4
                for span in get_speech_timestamps(samples, options, sampling_rate=rate):
                    start = offset + max(0, span['start'] - prefix)
                    end = offset + min(count, span['end'] - prefix)
                    if end <= start:
                        continue
                    if spans and start <= spans[-1][1] + .12 * rate:
                        spans[-1][1] = end
                    else:
                        spans.append([start, end])
                previous = current[-context * 4:]
                current = following
                offset += count
        finally:
            proc.stdout.close()
        if proc.wait():
            raise ValueError('音频解码失败')
    print(json.dumps([[a / rate, b / rate] for a, b in spans]))


if __name__ == '__main__':
    worker(int(sys.argv[1]), sys.argv[2])
