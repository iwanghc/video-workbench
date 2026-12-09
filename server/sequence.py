"""Render an ordered edit from unique in-memory video and PNG assets."""
import math
import os
import struct
from . import media

FPS = 30
MAX_FRAMES = FPS * 60 * 60 * 2


def integer(value, low, high):
    if type(value) is not int or not low <= value <= high:
        raise media.MediaError('片段范围或素材参数无效。')
    return value


def read_assets(stack, reader, header, size):
    specs = header.get('assets')
    if not isinstance(specs, list) or not 1 <= len(specs) <= 640:
        raise media.MediaError('素材清单无效。')
    sizes = [integer(item['size'], 1, media.MAX_VIDEO) for item in specs]
    if sum(sizes) != size or sum(sizes) > media.MAX_VIDEO:
        raise media.MediaError('合成所用素材合计最多 1 GB。')
    assets = []
    for item, length in zip(specs, sizes):
        fd = stack.enter_context(media.memory_file('asset'))
        media.copy_exact(reader, fd, length)
        if item['kind'] == 'video':
            meta = media.probe(fd)
            assets.append(dict(fd=fd, frames=meta['frames'], width=meta['width'], height=meta['height'],
                               sar=meta['sar'], audio=media.has_audio(fd)))
        elif item['kind'] == 'image':
            signature = os.pread(fd, 24, 0)
            if len(signature) != 24 or signature[:8] != b'\x89PNG\r\n\x1a\n' or signature[12:16] != b'IHDR':
                raise media.MediaError('图片素材应为有效的 PNG。')
            width, height = struct.unpack('>II', signature[16:24])
            assets.append(dict(fd=fd, width=integer(width, 1, 4096), height=integer(height, 1, 4096), sar=1, audio=False))
        else:
            raise media.MediaError('素材类型无效。')
    return assets


def build_parts(header, assets):
    parts = header.get('parts')
    if not isinstance(parts, list) or not 1 <= len(parts) <= 600:
        raise media.MediaError('主轨片段数量无效。')
    result = []
    elapsed = 0
    for item in parts:
        source = assets[integer(item['asset'], 0, len(assets) - 1)]
        frames = source.get('frames')
        limit = len(frames) - 1 if frames else MAX_FRAMES
        first = integer(item['startFrame'], 0, limit - 1)
        last = integer(item['endFrame'], first + 1, limit)
        rate = item['rate']
        if type(rate) not in (float, int) or rate not in (.5, 1, 2, 4, 8) or item['fit'] not in ('contain', 'cover'):
            raise media.MediaError('片段倍速或画面适配方式无效。')
        start, end = (frames[first], frames[last]) if frames else (first / FPS, last / FPS)
        offset = math.floor(elapsed * FPS + .500000001)
        elapsed += (end - start) / rate
        stop = math.floor(elapsed * FPS + .500000001)
        integer(stop, 0, MAX_FRAMES)
        if stop > offset:
            result.append((source, first, last, start, end, rate, item['fit'], offset, stop))
    if not result:
        raise media.MediaError('成片长度不足一帧。')
    return result


def scale_filter(source, width, height, fill):
    sw, sh, sar = source['width'], source['height'], source['sar']
    if fill:
        # Crop in input coordinates before scaling, even for a very tall portrait.
        cw = max(1, min(sw, round(sh * width / height / sar)))
        ch = max(1, min(sh, round(sw * sar * height / width)))
        return f'crop={cw}:{ch}:exact=1,scale={width}:{height},setsar=1'
    factor = min(width / (sw*sar), height / sh)
    w, h = max(1, round(sw*sar*factor)), max(1, round(sh*factor))
    return f'scale={w}:{h},setsar=1,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2'


def render_part(part, layers, width, height, output, remaining):
    source, first, last, start, end, rate, fit, offset, stop = part
    count = stop - offset
    args = [media.binary('ffmpeg'), '-hide_banner', '-loglevel', 'error', '-y', '-nostdin',
            '-filter_complex_threads', '1', '-threads', '2', '-copyts', '-start_at_zero']
    fds = [source['fd'], output]
    if 'frames' not in source:
        args += ['-f', 'image2pipe', '-c:v', 'png']
    args += ['-i', media.fd_path(source['fd'])]
    sizing = scale_filter(source, width, height, fit == 'cover')
    # Repeat the final decoded image to include the last source frame's full duration.
    if 'frames' in source:
        video = f'trim=start_frame={first}:end_frame={last},settb=AVTB,setpts=(PTS-STARTPTS)/{rate},'
        graph = [f'[0:v]{video}{sizing},tpad=stop_mode=clone:stop_duration={count/FPS+1},fps={FPS}:round=up,trim=end_frame={count},settb=1/{FPS},setpts=N[v0]']
    else:
        # One decoded PNG is repeated in the filter graph, including its alpha.
        graph = [f'color=black:s={width}x{height}:r={FPS}:d={count/FPS:.9f}[bg]',
                 f'[0:v]format=rgba,{sizing}[fg]',
                 '[bg][fg]overlay=format=rgb:eof_action=repeat[v0]']
    used = 0
    for layer in layers:
        begin, finish, asset, x, y, w, h, fill = layer
        if finish <= offset or begin >= stop:
            continue
        used += 1
        args += ['-f', 'image2pipe', '-c:v', 'png', '-i', media.fd_path(asset['fd'])]
        fds.append(asset['fd'])
        sizing = scale_filter(asset, w, h, True) if fill else f'scale={w}:{h}'
        graph.append(f'[{used}:v]{sizing},format=rgba[image{used}]')
        graph.append(f"[v{used-1}][image{used}]overlay={x}:{y}:format=rgb:enable='gte(n,{begin-offset})*lt(n,{finish-offset})'[v{used}]")
    if source['audio']:
        audio = (f'[0:a:0]aresample=48000:async=1:first_pts=0,apad,atrim=start={start}:end={end},'
                 'asetpts=PTS-STARTPTS,aformat=channel_layouts=stereo,')
        # Chain smaller tempo changes to preserve speech at the highest rates.
        while rate > 2:
            audio += 'atempo=2,'
            rate /= 2
        audio += f'atempo={rate},apad,'
    else:
        audio = f'anullsrc=r=48000:cl=stereo:d={count/FPS + .1},'
    graph.append(f'{audio}atrim=end_sample={count * (48000 // FPS)},asetpts=N/SR/TB[a]')
    args += ['-filter_complex', ';'.join(graph), '-map', f'[v{used}]', '-map', '[a]', '-r', str(FPS),
             '-enc_time_base:v', '1:30', '-fps_mode', 'cfr', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
             '-bf', '0', '-threads', '2', '-crf', '18', '-preset', 'veryfast', '-c:a', 'flac', '-sample_fmt', 's16', '-ar', '48000', '-ac', '2', '-fs', str(remaining), '-f', 'nut', media.fd_path(output)]
    media.run(args, set(fds), timeout=1800)


def encode(stack, header, assets, output, progress):
    width = integer(header['width'], 2, 4096)
    height = integer(header['height'], 2, 4096)
    if width % 2 or height % 2:
        raise media.MediaError('成片尺寸应为偶数。')
    parts = build_parts(header, assets)
    total = parts[-1][-1]
    specs = header.get('layers')
    if not isinstance(specs, list) or len(specs) > media.MAX_OVERLAYS:
        raise media.MediaError('最多支持 300 个叠加元素。')
    layers = []
    for item in specs:
        asset = assets[integer(item['asset'], 0, len(assets)-1)]
        if 'frames' in asset:
            raise media.MediaError('叠加素材须为图片。')
        x, y = integer(item['x'], 0, width-1), integer(item['y'], 0, height-1)
        begin = integer(item['first'], 0, total)
        finish = integer(item['last'], begin, total)
        layers.append((begin, finish, asset, x, y, integer(item['width'], 1, width-x), integer(item['height'], 1, height-y), item.get('fill') is True))
    chunks = []
    manifest = stack.enter_context(media.memory_file('concat'))
    retained = 0
    for part in parts:
        fd = stack.enter_context(media.memory_file('part'))
        render_part(part, layers, width, height, fd, media.MAX_VIDEO - retained)
        retained += os.fstat(fd).st_size
        if retained >= media.MAX_VIDEO - 65536:
            raise media.MediaError('中间视频超过内存预算，请缩短成片。')
        chunks.append(fd)
        os.write(manifest, f"file '{media.fd_path(fd)}'\nduration {(part[-1]-part[-2])/FPS:.9f}\n".encode())
        progress(round(95 * part[-1] / total))
    os.lseek(manifest, 0, os.SEEK_SET)
    media.run([media.binary('ffmpeg'), '-v', 'error', '-xerror', '-y', '-f', 'concat', '-safe', '0', '-i', media.fd_path(manifest),
               '-map', '0:v', '-map', '0:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart',
               '-video_track_timescale', '90000', '-f', 'mp4', media.fd_path(output)], [manifest, output, *chunks], timeout=1800)
    os.lseek(output, 0, os.SEEK_SET)
