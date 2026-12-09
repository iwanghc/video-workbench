"""Mix a single lane of non-overlapping music cues into the completed edit."""
from array import array
import json
import math
import os
import sys
from . import media

RATE = 48000
MAX_CUES = 64


def samples(value, minimum=0):
    if type(value) is not int or not minimum <= value <= 2**53 - 1:
        raise media.MediaError('配乐的时间范围无效。')
    return value


def manifest(spec):
    if spec is None:
        return [], []
    if not isinstance(spec, dict):
        raise media.MediaError('配乐清单无效。')
    sizes, cues = spec.get('sizes'), spec.get('cues')
    if not isinstance(sizes, list) or not isinstance(cues, list) or not 1 <= len(sizes) <= len(cues) <= MAX_CUES:
        raise media.MediaError('配乐轨最多支持 64 段音乐。')
    if any(type(s) is not int or not 0 < s <= media.MAX_VIDEO for s in sizes) or sum(sizes) > media.MAX_VIDEO:
        raise media.MediaError('配乐文件大小无效。')
    ordered = []
    end = 0
    for cue in cues:
        if not isinstance(cue, dict) or type(cue.get('asset')) is not int or not 0 <= cue['asset'] < len(sizes):
            raise media.MediaError('配乐素材无效。')
        start = samples(cue.get('start'), end)
        length = samples(cue.get('length'), 1)
        source_in = samples(cue.get('sourceIn'))
        audio = media.validate_clip_audio(cue.get('audio'))
        ordered.append((cue['asset'], start, length, source_in, audio))
        end = start + length
    return sizes, ordered


def read_files(stack, reader, sizes):
    files = []
    for size in sizes:
        fd = stack.enter_context(media.memory_file('music'))
        media.copy_exact(reader, fd, size)
        files.append(fd)
    return files


def output_timing(video):
    probe = [media.binary('ffprobe'), '-v', 'error', '-show_entries',
             'stream=codec_type,start_time,duration,nb_frames', '-of', 'json', media.fd_path(video)]
    streams = json.loads(media.run(probe, [video]))['streams']
    picture = next(s for s in streams if s['codec_type'] == 'video')
    start_time = float(picture.get('start_time', 0))
    duration = float(picture['duration'])
    video_options = []
    if start_time > 0:
        # With an initial MP4 edit list, stream.duration can include the empty
        # lead. Read the last GOP to get the actual end of the last picture.
        probe = [media.binary('ffprobe'), '-v', 'error', '-select_streams', 'v:0',
                 '-show_entries', 'packet=pts_time,duration_time', '-of', 'csv=p=0']
        for seek in (['-read_intervals', f'{max(0, duration - 1):.6f}%'], []):
            packets = media.run([*probe, *seek, media.fd_path(video)], [video]).rstrip()
            if packets:
                break
        if not packets:
            raise media.MediaError('无法读取成片的最后一帧。')
        pts, tail_length = map(float, packets.rsplit(b'\n', 1)[-1].split(b','))
        duration = pts + tail_length
        # FFmpeg's MP4 muxer subtracts the delayed start from the last packet
        # again on remux. Restore that lead in the last muxed sample duration.
        last = int(picture['nb_frames']) - 1
        mux_tail = tail_length + start_time
        video_options = ['-bsf:v', f"setts=duration='if(eq(N,{last}),{mux_tail:.12f}/TB,DURATION)'"]
    total = round(duration * RATE)
    if total <= 0:
        raise media.MediaError('无法确定成片的配乐范围。')
    return total, video_options, any(s['codec_type'] == 'audio' for s in streams)


def duck_intervals(spec):
    spans = spec.get('duck', []) if spec else []
    if not isinstance(spans, list) or len(spans) > 30000:
        raise media.MediaError('人声区间清单无效。')
    previous = -math.inf
    for span in spans:
        if (not isinstance(span, list) or len(span) != 2 or
                any(type(t) not in (int, float) or not math.isfinite(t) for t in span) or
                not previous <= span[0] < span[1]):
            raise media.MediaError('人声区间的顺序或时间无效。')
        previous = span[1]
    return spans


def duck_envelope(stack, spans, duration):
    # A 100 Hz control signal gives a small, bounded input even for long edits.
    # The same 120/220 ms linear ramps drive live monitoring.
    count = math.ceil(duration * 100) + 1
    levels = array('f', [1.0]) * count
    for start, end in spans:
        first = math.ceil(max(0, min(duration, start)) * 100)
        last = math.ceil(max(0, min(duration, end)) * 100)
        for n in range(first, last):
            time = n / 100
            levels[n] = 1 - .75 * min(1, (time-start)/.12, (end-time)/.22)
    if sys.byteorder != 'little':
        levels.byteswap()
    fd = stack.enter_context(media.memory_file('speech-envelope'))
    with os.fdopen(os.dup(fd), 'wb') as output:
        levels.tofile(output)
    return fd


def mix(stack, video, files, cues, duck=()):
    total, video_options, has_original = output_timing(video)
    output = stack.enter_context(media.memory_file('mixed'))
    args = [media.binary('ffmpeg'), '-v', 'error', '-nostdin', '-y', '-copyts', '-filter_complex_threads', '1',
            '-i', media.fd_path(video)]
    fmt = f'aresample={RATE},aformat=sample_fmts=fltp:channel_layouts=stereo'
    graph, labels = [], []
    cursor = 0
    inputs = 1
    input_output_fds = [video, output, *files]
    for i, (asset, start, length, source_in, audio) in enumerate(cues):
        length = min(length, total - start)
        if length <= 0:
            break
        if start > cursor:
            graph.append(f'anullsrc=r={RATE}:cl=stereo,atrim=end_sample={start - cursor}[gap{i}]')
            labels.append(f'[gap{i}]')
        args += ['-format_whitelist', 'wav,mp3,mov', '-protocol_whitelist', 'file', '-threads', '1', '-i', media.fd_path(files[asset])]
        inputs += 1
        gain = media.clip_audio_filter(audio, length / RATE)
        chain = [fmt, f'atrim=start_sample={source_in}:end_sample={source_in + length}', 'asetpts=N/SR/TB',
                 gain, 'apad', f'atrim=end_sample={length}']
        graph.append(f'[{i + 1}:a:0]' + ','.join(f for f in chain if f) + f'[music{i}]')
        labels.append(f'[music{i}]')
        cursor = start + length
    if labels:
        graph.append(''.join(labels) + f'concat=n={len(labels)}:v=0:a=1[bed]')
    else:
        graph.append(f'anullsrc=r={RATE}:cl=stereo,atrim=end_sample={total}[bed]')
    bed = 'bed'
    if duck:
        control = duck_envelope(stack, duck, total / RATE)
        input_output_fds.append(control)
        args += ['-f', 'f32le', '-ar', '100', '-ac', '1', '-i', media.fd_path(control)]
        graph.append(f'[{inputs}:a]aresample={RATE},pan=stereo|c0=c0|c1=c0[envelope]')
        graph.append('[bed][envelope]amultiply[ducked]')
        bed = 'ducked'
    if has_original:
        graph.append(f'[0:a:0]aresample={RATE}:async=1:first_pts=0,'
                     f'aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=end_sample={total}[original]')
        graph.append(f'[original][{bed}]amix=inputs=2:duration=first:normalize=0[mixed]')
    else:
        graph.append(f'[{bed}]apad,atrim=end_sample={total}[mixed]')
    args += ['-filter_complex', ';'.join(graph), '-map', '0:v:0', '-map', '[mixed]', '-c:v', 'copy', *video_options, '-c:a', 'aac',
             '-b:a', '192k', '-movflags', '+faststart', '-movie_timescale', '1000000', '-f', 'mp4', media.fd_path(output)]
    media.run(args, input_output_fds, timeout=1800)
    os.lseek(output, 0, os.SEEK_SET)
    return output
