"""Media processing uses anonymous RAM file descriptors, never upload/temp files."""
import base64
import json
import os
from pathlib import Path
import shutil
import subprocess
import threading
from collections import deque
from contextlib import contextmanager
from . import effects as spatial

ROOT = Path(__file__).resolve().parent.parent
MAX_VIDEO = 1024 * 1024 * 1024
MAX_OVERLAYS = 300


class MediaError(Exception):
    pass


def binary(name):
    override = os.environ.get(name.upper() + '_BIN')
    local = ROOT / 'tools' / name
    path = override or (str(local) if local.exists() else shutil.which(name))
    if not path:
        raise MediaError('未安装 FFmpeg/FFprobe。请先运行 python3 scripts/setup.py，或安装 FFmpeg 并加入 PATH。')
    return path


@contextmanager
def memory_file(label='media'):
    if not hasattr(os, 'memfd_create'):
        raise MediaError('内存处理需要 Linux；其他系统请使用项目提供的 Docker 启动方式。')
    fd = os.memfd_create(label, os.MFD_CLOEXEC)
    try:
        yield fd
    finally:
        os.close(fd)


def fd_path(fd):
    return f'/proc/self/fd/{fd}'


def copy_exact(reader, fd, size):
    remaining = size
    while remaining:
        chunk = reader.read(min(1024 * 1024, remaining))
        if not chunk:
            raise MediaError('上传中断，请重新打开视频。')
        view = memoryview(chunk)
        while view:
            written = os.write(fd, view)
            view = view[written:]
        remaining -= len(chunk)
    os.lseek(fd, 0, os.SEEK_SET)


def run(command, fds, timeout=300):
    try:
        p = subprocess.run(command, pass_fds=tuple(fds), capture_output=True, timeout=timeout)
    except subprocess.TimeoutExpired as exc:
        raise MediaError('视频处理超时，请尝试更短的视频。') from exc
    if p.returncode:
        reason = p.stderr.decode('utf-8', 'replace')[-1500:]
        raise MediaError('视频无法解码或处理失败：' + reason)
    return p.stdout


def probe(fd):
    data = json.loads(run([
        binary('ffprobe'), '-v', 'error', '-select_streams', 'v:0',
        '-show_streams', '-show_format', '-show_frames',
        '-show_entries', 'frame=best_effort_timestamp_time,duration_time,pkt_duration_time:stream=index,width,height,duration,start_time,avg_frame_rate,sample_aspect_ratio:stream_side_data=rotation:format=duration,format_name,start_time',
        '-of', 'json', fd_path(fd),
    ], [fd]))
    if not data.get('streams') or not data.get('frames'):
        raise MediaError('文件中没有可解码的视频画面。')
    if not any(x in data.get('format', {}).get('format_name', '').split(',') for x in ('mp4', 'mov')):
        raise MediaError('首版仅支持 MP4 视频。')
    stream = data['streams'][0]
    frames = [f for f in data['frames'] if 'best_effort_timestamp_time' in f]
    pts = [float(f['best_effort_timestamp_time']) for f in frames]
    if not pts or any(b <= a for a, b in zip(pts, pts[1:])):
        raise MediaError('视频帧时间戳异常，请先将视频转换为标准 MP4。')
    # Browser media time is relative to the container's start, not a guessed FPS.
    origin = float(data['format'].get('start_time', 0))
    boundaries = [max(0, t - origin) for t in pts]
    tail = float(frames[-1].get('duration_time') or frames[-1].get('pkt_duration_time') or 0)
    duration = boundaries[0] + float(stream.get('duration') or 0)
    if duration <= boundaries[-1]:
        duration = float(data['format'].get('duration') or 0)
    if tail > 0:
        end = boundaries[-1] + tail
    else:
        end = duration
    if end <= boundaries[-1]:
        raise MediaError('无法确定最后一帧的有效结束边界。')
    boundaries.append(end)
    gaps = [b - a for a, b in zip(boundaries, boundaries[1:])]
    variable_frame_rate = len(gaps) > 1 and max(gaps) - min(gaps) > 0.00001
    width, height = int(stream['width']), int(stream['height'])
    rotation = round(float(next((x['rotation'] for x in stream.get('side_data_list', []) if 'rotation' in x), 0))) % 360
    sar = stream.get('sample_aspect_ratio', '1:1')
    try:
        a, b = [float(n) for n in sar.split(':')]
        sar_value = a / b if a and b else 1
    except (ValueError, ZeroDivisionError):
        sar_value = 1
    if rotation in (90, 270):
        width, height = height, width
        sar_value = 1 / sar_value
    if width <= 0 or height <= 0 or max(width, height) > 4096:
        raise MediaError('首版支持最高 4096 × 4096 像素的视频。')
    return {
        'width': width, 'height': height, 'sar': sar_value, 'duration': end,
        'frames': boundaries, 'frameCount': len(pts), 'origin': origin,
        'fps': len(pts) / (end - boundaries[0]), 'lastFrameDuration': end - boundaries[-2],
        'variableFrameRate': variable_frame_rate,
    }


def analyze(fd):
    meta = probe(fd)
    meta['hasAudio'] = has_audio(fd)
    count = min(12, meta['frameCount'])
    indexes = sorted(set(round(i * (meta['frameCount'] - 1) / max(1, count - 1)) for i in range(count)))
    select = '+'.join(f'eq(n\\,{i})' for i in indexes)
    thumb_height = 90
    thumb_width = max(2, round(thumb_height * meta['width'] * meta['sar'] / meta['height']))
    sprite = run([
        binary('ffmpeg'), '-v', 'error', '-threads', '2', '-i', fd_path(fd),
        '-vf', f"select='{select}',scale={thumb_width}:{thumb_height},setsar=1,tile={len(indexes)}x1",
        '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', '-threads', '1', 'pipe:1',
    ], [fd])
    meta.update(thumbnail=base64.b64encode(sprite).decode(), thumbnailCount=len(indexes), thumbnailWidth=thumb_width, thumbnailHeight=thumb_height)
    return meta


def validate_overlays(overlays, meta):
    if not isinstance(overlays, list) or len(overlays) > MAX_OVERLAYS:
        raise MediaError(f'单次导出最多支持 {MAX_OVERLAYS} 个文本。')
    for item in overlays:
        for field in ('startFrame', 'endFrame', 'x', 'y', 'width', 'height', 'size'):
            value = item.get(field)
            if not isinstance(value, int) or isinstance(value, bool):
                raise MediaError('字幕导出参数不正确。')
        if not 0 <= item['startFrame'] < item['endFrame'] <= meta['frameCount']:
            raise MediaError('字幕的开始或结束帧超出了视频范围。')
        if not 0 <= item['x'] < meta['width'] or not 0 <= item['y'] < meta['height']:
            raise MediaError('字幕位置超出了画面范围。')
        if not 0 < item['width'] <= meta['width'] - item['x'] or not 0 < item['height'] <= meta['height'] - item['y']:
            raise MediaError('字幕图像大小超出了画面范围。')
        if not 0 < item['size'] <= 64 * 1024 * 1024:
            raise MediaError('字幕图像大小不正确。')


def validate_trim(trim, meta):
    if trim is None:
        return {'startFrame': 0, 'endFrame': meta['frameCount']}
    if not isinstance(trim, dict) or any(not isinstance(trim.get(key), int) or isinstance(trim.get(key), bool)
                                         for key in ('startFrame', 'endFrame')):
        raise MediaError('视频裁剪参数不正确。')
    if not 0 <= trim['startFrame'] < trim['endFrame'] <= meta['frameCount']:
        raise MediaError('裁剪范围必须在视频内，且至少保留一帧。')
    return {'startFrame': trim['startFrame'], 'endFrame': trim['endFrame']}


def validate_speeds(segments, meta):
    if segments is None:
        return []
    if not isinstance(segments, list) or len(segments) > 100:
        raise MediaError('最多支持 100 个倍速片段。')
    result = []
    for segment in segments:
        bounds = validate_trim(segment, meta)
        rate = segment.get('rate')
        if isinstance(rate, bool) or not isinstance(rate, (float, int)) or rate not in (.5, 1, 2, 4, 8):
            raise MediaError('倍速只能选择 0.5x、1x、2x、4x、8x。')
        result.append({**bounds, 'rate': rate})
    result.sort(key=lambda s: s['startFrame'])
    if any(a['endFrame'] > b['startFrame'] for a, b in zip(result, result[1:])):
        raise MediaError('倍速片段不能重叠。')
    return [s for s in result if s['rate'] != 1]


def has_audio(fd):
    return bool(json.loads(run([binary('ffprobe'), '-v', 'error', '-select_streams', 'a:0',
                               '-show_entries', 'stream=index', '-of', 'json', fd_path(fd)], [fd])).get('streams'))


def validate_clip_audio(value):
    if value is None:
        return {}
    if not isinstance(value, dict) or type(value.get('muted', False)) is not bool:
        raise MediaError('片段原声设置无效。')
    mix = {}
    for key in ('volume', 'fadeIn', 'fadeOut', 'inOffset', 'outOffset'):
        default = 100 if key == 'volume' else 0
        number = value.get(key, default)
        if type(number) not in (float, int) or not 0 <= number <= (100 if key == 'volume' else 1e12):
            raise MediaError('音量或淡变时长超出范围。')
        if number != default:
            mix[key] = number
    if value.get('muted'):
        mix['muted'] = True
    return mix


def clip_audio_filter(mix, duration):
    if not mix:
        return ''
    gain = 0 if mix.get('muted') else mix.get('volume', 100) / 100
    ramps = []
    if gain and mix.get('fadeIn'):
        ramps.append(f"(n/s+{mix.get('inOffset', 0)})/{mix['fadeIn']}")
    if gain and mix.get('fadeOut'):
        ramps.append(f"({duration + mix.get('outOffset', 0):.12f}-n/s)/{mix['fadeOut']}")
    if not ramps:
        return f'volume={gain}' if gain != 1 else ''
    envelope = ramps[0] if len(ramps) == 1 else f"min({','.join(ramps)})"
    # Evaluate per sample after tempo changes and retain every channel of the input.
    return f"aeval=exprs='val(ch)*{gain}*clip({envelope},0,1)':c=same"


def speed_parts(meta, bounds, speeds):
    start, end = bounds['startFrame'], bounds['endFrame']
    cuts = sorted({start, end, *(max(start, min(end, s[key])) for s in speeds for key in ('startFrame', 'endFrame'))})
    return [(a, b, next((s['rate'] for s in speeds if s['startFrame'] <= a < s['endFrame']), 1))
            for a, b in zip(cuts, cuts[1:])]


def audio_encoder(intermediate):
    # Keep the edited original lossless until the soundtrack has been mixed.
    return ['-c:a', 'alac'] if intermediate else ['-c:a', 'aac', '-b:a', '192k']


def speed_export_command(video_fd, image_fds, output_fd, overlays, meta, trim, speeds, effects=(), mix=None, intermediate=False):
    bounds = validate_trim(trim, meta)
    first, last = bounds['startFrame'], bounds['endFrame']
    trimmed = first != 0 or last != meta['frameCount']
    frames = meta['frames']
    offset = frames[first] if trimmed else 0
    parts = speed_parts(meta, bounds, speeds)
    command = [binary('ffmpeg'), '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
               '-threads', '2', '-copyts', '-start_at_zero', '-i', fd_path(video_fd)]
    for fd in image_fds:
        command += ['-i', fd_path(fd)]
    # Draw by source frame number before changing PTS, so captions crossing a
    # speed boundary follow the same picture in the preview and the export.
    graph = [f'[0:v:0]trim=start_frame={first}:end_frame={last},settb=AVTB[base]']
    previous = spatial.zoom_filter(graph, 'base', effects, first, last)
    for index, item in enumerate(overlays):
        out = f'v{index}'
        graph.append(f"[{previous}][{index + 1}:v]overlay=x={item['x']}:y={item['y']}:format=rgb:eof_action=repeat:enable='gte(n,{item['startFrame'] - first})*lt(n,{item['endFrame'] - first})'[{out}]")
        previous = out
    previous = spatial.mask_filter(graph, previous, effects, first, last)
    expression = f'(T-{offset:.12f})'
    for a, b, rate in parts:
        if rate != 1:
            expression += f'+max(0,min(T,{frames[b]:.12f})-{frames[a]:.12f})*{1 / rate - 1:.12f}'
    graph.append(f"[{previous}]settb=AVTB,setpts='({expression})/TB'[video]")
    audio = has_audio(video_fd)
    if audio:
        # Pad source gaps before splitting; every audio part then has exactly
        # the same edited duration as its video part. atempo keeps voice pitch.
        audio_parts = [(frames[a], frames[b], rate) for a, b, rate in parts]
        if not trimmed and frames[0] > 0:
            audio_parts.insert(0, (0, frames[0], 1))
        audio_count = len(audio_parts)
        graph.append(f"[0:a:0]aresample=async=1:first_pts=0,apad,atrim=end={frames[last]:.12f},asplit={audio_count}" + ''.join(f'[a{i}]' for i in range(audio_count)))
        for i, (start, end, rate) in enumerate(audio_parts):
            filters = []
            rest = rate
            while rest > 2:
                filters.append('atempo=2'); rest /= 2
            if rest != 1:
                filters.append(f'atempo={rest}')
            tempo = ',' + ','.join(filters) if filters else ''
            graph.append(f'[a{i}]atrim=start={start:.12f}:end={end:.12f},asetpts=PTS-STARTPTS{tempo},apad,atrim=duration={(end-start)/rate:.12f},asetpts=N/SR/TB[as{i}]')
        mix_filter = clip_audio_filter(mix, sum((end-start)/rate for start, end, rate in audio_parts))
        chain = f'concat=n={audio_count}:v=0:a=1' + (',' + mix_filter if mix_filter else '')
        graph.append(''.join(f'[as{i}]' for i in range(audio_count)) + chain + '[audio]')
    command += ['-filter_complex_threads', '1', '-filter_complex', ';'.join(graph), '-map', '[video]']
    if audio:
        command += ['-map', '[audio]', *audio_encoder(intermediate)]
    tail = (frames[last] - frames[last - 1]) / parts[-1][2]
    # With the explicit microsecond encoder time base, FFmpeg 7's MP4 edit
    # list subtracts a delayed first picture from the final sample duration.
    # Include that lead in the muxed packet; decoding then retains the exact
    # intended tail and the initial audio/video offset.
    mux_tail = tail + (frames[0] if not trimmed else 0)
    command += ['-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-bf', '0',
                '-pix_fmt', 'yuv420p' if meta['width'] % 2 == meta['height'] % 2 == 0 else 'yuv444p',
                '-threads', '2', '-fps_mode', 'passthrough', '-enc_time_base:v', '1:1000000',
                '-bsf:v', f"setts=duration='if(eq(N,{last-first-1}),{mux_tail:.12f}/TB,DURATION)'",
                '-metadata:s:v:0', 'rotate=0', '-movflags', '+faststart', '-movie_timescale', '1000000',
                '-progress', 'pipe:1', '-nostats', '-f', 'mp4', fd_path(output_fd)]
    return command


def export_command(video_fd, image_fds, output_fd, overlays, meta, trim=None, speeds=None, effects=(), audio=None, intermediate=False):
    mix = validate_clip_audio(audio)
    speeds = validate_speeds(speeds, meta)
    if speeds:
        return speed_export_command(video_fd, image_fds, output_fd, overlays, meta, trim, speeds, effects, mix, intermediate)
    # Calls without a trim keep the existing preview/export path unchanged.
    bounds = validate_trim(trim, meta) if trim is not None else None
    trimmed = bounds is not None and (bounds['startFrame'] != 0 or bounds['endFrame'] != meta['frameCount'])
    command = [binary('ffmpeg'), '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
               '-threads', '2', '-copyts', '-start_at_zero', '-i', fd_path(video_fd)]
    for fd in image_fds:
        command += ['-i', fd_path(fd)]
    graph = []
    previous = '0:v:0'
    first_frame = bounds['startFrame'] if trimmed else 0
    if trimmed:
        graph.append(f"[0:v:0]trim=start_frame={first_frame}:end_frame={bounds['endFrame']},setpts=PTS-STARTPTS[cut]")
        previous = 'cut'
    last_frame = bounds['endFrame'] if trimmed else meta.get('frameCount', 0)
    previous = spatial.zoom_filter(graph, previous, effects, first_frame, last_frame)
    for index, item in enumerate(overlays):
        # n in generic timeline enable is zero-based. Half-open frame intervals
        # avoid floating-point drift at adjacent/VFR caption boundaries.
        out = f'v{index}'
        graph.append(f"[{previous}][{index + 1}:v]overlay=x={item['x']}:y={item['y']}:format=rgb:eof_action=repeat:enable='gte(n,{item['startFrame'] - first_frame})*lt(n,{item['endFrame'] - first_frame})'[{out}]")
        previous = out
    previous = spatial.mask_filter(graph, previous, effects, first_frame, last_frame)
    if graph:
        command += ['-filter_complex_threads', '1', '-filter_complex', ';'.join(graph), '-map', f'[{previous}]']
    else:
        command += ['-map', '0:v:0']
    command += ['-map', '0:a?', '-c:v', 'libx264', '-preset', 'medium', '-crf', '18',
                # Reordered B frames can lose packet durations after overlays
                # in FFmpeg 7, producing invalid VFR MP4 tails. Keep packets in
                # presentation order and preserve the source's final duration.
                '-bf', '0',
                '-pix_fmt', 'yuv420p' if meta['width'] % 2 == meta['height'] % 2 == 0 else 'yuv444p',
                '-threads', '2', '-fps_mode', 'passthrough', '-enc_time_base:v', 'demux',
                # MP4's default millisecond movie timescale rounds delayed
                # video starts. Preserve the probed microsecond timestamps.
                '-metadata:s:v:0', 'rotate=0', '-movflags', '+faststart', '-movie_timescale', '1000000',
                '-progress', 'pipe:1', '-nostats', '-f', 'mp4', fd_path(output_fd)]
    if mix:
        start = meta['frames'][first_frame] if trimmed else 0
        end = meta['frames'][last_frame]
        filters = ['aresample=async=1:first_pts=0', f'atrim=start={start:.12f}:end={end:.12f}',
                   'asetpts=PTS-STARTPTS', clip_audio_filter(mix, end-start)]
        command[-1:-1] = ['-af', ','.join(f for f in filters if f), *audio_encoder(intermediate)]
    elif trimmed:
        start, end = meta['frames'][bounds['startFrame']], meta['frames'][bounds['endFrame']]
        # Decode and cut audio at the same source times as the selected frames.
        # Packet copying cannot cut AAC accurately between packet boundaries.
        command[-1:-1] = ['-af', f'atrim=start={start:.12f}:end={end:.12f},asetpts=PTS-{start:.12f}/TB',
                          *audio_encoder(intermediate)]
    else:
        command[-1:-1] = ['-c:a', 'copy']
    if meta.get('lastFrameDuration'):
        count = bounds['endFrame'] - first_frame if trimmed else meta['frameCount']
        tail = meta['frames'][bounds['endFrame']] - meta['frames'][bounds['endFrame'] - 1] if trimmed else meta['lastFrameDuration']
        expression = f"setts=duration='if(eq(N,{count - 1}),{tail:.12f}/TB,DURATION)'"
        command[-1:-1] = ['-bsf:v', expression]
    return command


def encode(video_fd, image_fds, output_fd, overlays, meta, progress, trim=None, speeds=None, effects=(), audio=None, intermediate=False):
    fds = [video_fd, *image_fds, output_fd]
    command = export_command(video_fd, image_fds, output_fd, overlays, meta, trim, speeds, effects, audio, intermediate)
    duration = meta['duration'] if trim is None else meta['frames'][trim['endFrame']] - meta['frames'][trim['startFrame']]
    if speeds:
        bounds = validate_trim(trim, meta)
        duration = sum((meta['frames'][b] - meta['frames'][a]) / rate for a, b, rate in speed_parts(meta, bounds, speeds))
    errors = deque(maxlen=30)
    process = subprocess.Popen(command, pass_fds=tuple(fds), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    def read_errors():
        for line in process.stderr:
            errors.append(line.decode('utf-8', 'replace'))
    thread = threading.Thread(target=read_errors, daemon=True)
    thread.start()
    timer = threading.Timer(1800, process.kill)
    timer.start()
    try:
        for line in process.stdout:
            key, _, value = line.decode().strip().partition('=')
            if key == 'out_time_us':
                # FFmpeg reports N/A until an output timestamp is available.
                # Progress is optional; an unavailable value must not abort
                # preview generation or subtitle export.
                try:
                    out_time_us = int(value)
                except ValueError:
                    continue
                progress(min(99, max(0, round(out_time_us / 1e6 / duration * 100))))
        code = process.wait()
        thread.join(timeout=2)
        if code:
            raise MediaError('导出失败：' + ''.join(errors)[-1500:])
        if os.fstat(output_fd).st_size == 0:
            raise MediaError('导出未生成有效视频。')
        os.lseek(output_fd, 0, os.SEEK_SET)
    finally:
        timer.cancel()
        if process.poll() is None:
            process.kill()
        process.wait()
        process.stdout.close()
        process.stderr.close()
