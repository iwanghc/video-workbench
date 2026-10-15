"""Offline recognition. Media stays in anonymous RAM files, one worker per call."""
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
from . import media

ROOT = Path(__file__).resolve().parent.parent
LANGUAGES = {'auto', 'zh', 'en', 'ja', 'ko', 'fr', 'de', 'es', 'ru'}
LOCK = threading.Lock()


def python_binary():
    local = ROOT / '.venv' / 'bin' / 'python'
    return str(local) if local.exists() else sys.executable


def model_path():
    return Path(os.environ.get('WORKBENCH_ASR_MODEL', ROOT / 'tools' / 'asr-small'))


def transcribe(video_fd, meta, trim, language, event):
    if not isinstance(language, str) or language not in LANGUAGES:
        raise media.MediaError('不支持此识别语言。')
    model = model_path()
    if not (model / 'model.bin').is_file():
        raise media.MediaError('本地识别模型未安装，请运行 python3 scripts/setup_asr.py。')
    if not media.has_audio(video_fd):
        raise media.MediaError('此视频没有音轨，无法自动识别字幕。')
    start, end = meta['frames'][trim['startFrame']], meta['frames'][trim['endFrame']]
    if end - start > 3600:
        raise media.MediaError('单次自动识别最多 60 分钟，请先裁剪视频。')
    if not LOCK.acquire(blocking=False):
        raise media.MediaError('已有字幕识别正在进行，请稍后重试。')
    try:
        event({'type': 'progress', 'percent': 2, 'detail': '正在提取保留片段的原始声音…'})
        with media.memory_file('speech-pcm') as pcm:
            media.run([media.binary('ffmpeg'), '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
                       '-copyts', '-start_at_zero', '-i', media.fd_path(video_fd), '-map', '0:a:0',
                       '-af', f'aresample=async=1:first_pts=0,apad,atrim=start={start:.12f}:end={end:.12f},asetpts=PTS-STARTPTS',
                       '-ac', '1', '-ar', '16000', '-f', 'f32le', media.fd_path(pcm)], [video_fd, pcm])
            event({'type': 'progress', 'percent': 5, 'detail': '正在本机识别语音，CPU 处理可能需要数分钟…'})
            command = [python_binary(), '-m', 'server.recognition', '--worker', str(pcm), str(model), language, str(start)]
            with media.memory_file('recognition-errors') as errors:
                process = subprocess.Popen(command, cwd=ROOT, pass_fds=(pcm,), stdout=subprocess.PIPE, stderr=errors)
                timer = threading.Timer(3600, process.kill); timer.start()
                try:
                    result = None
                    for line in process.stdout:
                        value = json.loads(line)
                        if value['type'] == 'subtitles':
                            result = value
                        else:
                            event(value)
                    code = process.wait()
                    if code or result is None:
                        reason = os.pread(errors, min(os.fstat(errors).st_size, 4000), 0).decode('utf-8', 'replace')
                        if 'No module named' in reason:
                            raise media.MediaError('本地识别依赖未安装，请运行 python3 scripts/setup_asr.py。')
                        raise media.MediaError('本地语音识别失败，请检查模型安装后重试。')
                    event(result)
                finally:
                    timer.cancel()
                    if process.poll() is None:
                        process.kill()
                    process.wait(); process.stdout.close()
    finally:
        LOCK.release()


def worker():
    import numpy as np
    from faster_whisper import WhisperModel
    fd, model, language, offset = int(sys.argv[2]), sys.argv[3], sys.argv[4], float(sys.argv[5])
    audio = np.frombuffer(os.pread(fd, os.fstat(fd).st_size, 0), dtype=np.float32)
    recognizer = WhisperModel(model, device='cpu', compute_type='int8', cpu_threads=min(4, os.cpu_count() or 1), local_files_only=True)
    segments, info = recognizer.transcribe(audio, language=None if language == 'auto' else language,
                                         beam_size=5, vad_filter=True, word_timestamps=True,
                                         condition_on_previous_text=False, vad_parameters={'min_silence_duration_ms': 500})
    def emit(value):
        print(json.dumps(value, ensure_ascii=False), flush=True)
    cues = []
    for segment in segments:
        # Keep readable cue lengths, using the model's word timestamps rather
        # than dividing a long sentence into guessed equal-time pieces.
        words = segment.words or []
        if not words and segment.text.strip():
            cues.append({'start': offset + segment.start, 'end': offset + segment.end, 'text': segment.text.strip()})
        text, start, end = '', None, None
        for word in words:
            if start is None:
                start = word.start
            text += word.word; end = word.end
            limit = 28 if any('\u4e00' <= c <= '\u9fff' for c in text) else 80
            if len(text) >= limit or end - start >= 6 or text.rstrip().endswith(('。', '！', '？', '.', '!', '?')):
                if text.strip() and end > start:
                    cues.append({'start': offset + start, 'end': offset + end, 'text': text.strip()})
                text, start = '', None
        if text.strip() and end > start:
            cues.append({'start': offset + start, 'end': offset + end, 'text': text.strip()})
        if len(cues) > 300:
            raise media.MediaError('识别字幕超过 300 条，请缩短视频后重试。')
        emit({'type': 'progress', 'percent': min(98, 5 + round(segment.end / max(.01, len(audio) / 16000) * 93)),
              'detail': f'已识别 {len(cues)} 条字幕…'})
    emit({'type': 'subtitles', 'percent': 100, 'language': info.language, 'cues': cues})


if __name__ == '__main__' and '--worker' in sys.argv:
    worker()
