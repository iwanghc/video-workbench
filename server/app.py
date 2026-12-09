"""Single-process, stateless local workstation. Core service uses the Python standard library."""
import argparse
from contextlib import ExitStack
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import struct
import threading
from urllib.parse import unquote, urlsplit
from . import media, recognition, sequence, soundtrack, speech_activity, effects as spatial

ROOT = Path(__file__).resolve().parent.parent
WORKERS = threading.BoundedSemaphore(2)


class Handler(SimpleHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def log_message(self, *_):
        pass  # No request or media history.

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        super().end_headers()

    def json_response(self, payload, code=200):
        body = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def start_stream(self):
        self.send_response(200)
        self.send_header('Content-Type', 'application/x-subtitle-stream')
        if self.path in ('/api/export', '/api/sequence'):
            self.send_header('X-Frame-Region-Effects', '1')
            self.send_header('X-Frame-Clip-Audio', '1')
            self.send_header('X-Frame-Music', '1')
            self.send_header('X-Frame-Transitions', '1')
            self.send_header('X-Frame-Ducking', '1')
        self.send_header('Connection', 'close')
        self.end_headers()
        self.close_connection = True
        def event(payload):
            self.wfile.write(json.dumps(payload, ensure_ascii=False).encode() + b'\n')
            self.wfile.flush()
        return event

    def stream_file(self, fd, event):
        event({'type': 'file', 'size': os.fstat(fd).st_size})
        while chunk := os.read(fd, 1024 * 1024):
            self.wfile.write(chunk)
        self.wfile.flush()

    def do_GET(self):
        if self.path == '/api/health':
            try:
                media.binary('ffmpeg')
                media.binary('ffprobe')
                self.json_response({'ready': True, 'maxVideoSize': media.MAX_VIDEO})
            except media.MediaError as exc:
                self.json_response({'ready': False, 'reason': str(exc), 'maxVideoSize': media.MAX_VIDEO})
            return
        path = unquote(urlsplit(self.path).path)
        resolved = (ROOT / path.lstrip('/')).resolve()
        static = path in ('/', '/index.html', '/favicon.svg') or any(resolved.is_relative_to(ROOT / folder) for folder in ('src', 'public'))
        if not static or '..' in Path(path).parts:
            self.send_error(404)
            return
        super().do_GET()

    def do_POST(self):
        if self.path not in ('/api/analyze', '/api/export', '/api/transcribe', '/api/sequence', '/api/speech-activity'):
            self.send_error(404)
            return
        length = self.headers.get('Content-Length', '')
        if not length.isdigit() or not 0 < int(length) <= media.MAX_VIDEO + 256 * 1024 * 1024:
            self.json_response({'error': '文件过大或请求格式不正确。'}, 413)
            self.close_connection = True
            return
        if not WORKERS.acquire(blocking=False):
            self.json_response({'error': '当前处理任务较多，请稍后重试。'}, 503)
            self.close_connection = True
            return
        streaming = False
        self.connection.settimeout(300)
        try:
            with ExitStack() as stack:
                video_fd = stack.enter_context(media.memory_file('video'))
                if self.path in ('/api/analyze', '/api/speech-activity'):
                    if int(length) > media.MAX_VIDEO:
                        raise media.MediaError('首版支持最大 1 GB 的视频。')
                    media.copy_exact(self.rfile, video_fd, int(length))
                    if self.path == '/api/speech-activity':
                        self.json_response({'intervals': speech_activity.analyze(video_fd)})
                        return
                    meta = media.analyze(video_fd)
                    if not meta['variableFrameRate']:
                        self.json_response(meta)
                        return
                    # Chromium can seek to the wrong B frame in VFR MP4s.
                    # A transient, presentation-ordered preview keeps every
                    # original timestamp while export still uses the source.
                    output_fd = stack.enter_context(media.memory_file('preview'))
                    event = self.start_stream()
                    streaming = True
                    meta['previewNormalized'] = True
                    event({'type': 'metadata', 'metadata': meta})
                    media.encode(video_fd, [], output_fd, [], meta,
                                 lambda p: event({'type': 'progress', 'percent': p}))
                    self.stream_file(output_fd, event)
                    return
                prefix = self.rfile.read(8)
                if len(prefix) != 8:
                    raise media.MediaError('导出请求不完整。')
                header_size = struct.unpack('>Q', prefix)[0]
                if not 0 < header_size <= 1024 * 1024:
                    raise media.MediaError('导出参数过大。')
                header = json.loads(self.rfile.read(header_size))
                sizes, cues = soundtrack.manifest(header.get('music'))
                duck = soundtrack.duck_intervals(header.get('music'))
                music_size = sum(sizes)

                def progress(percent):
                    event({'type': 'progress', 'percent': round(percent * .94) if cues else percent})

                def finish_export(output, music_files):
                    if cues:
                        output = soundtrack.mix(stack, output, music_files, cues, duck)
                    self.stream_file(output, event)

                if self.path == '/api/sequence':
                    asset_bytes = int(length) - 8 - header_size
                    if asset_bytes > media.MAX_VIDEO:
                        raise media.MediaError('视频、图片与配乐素材合计不能超过 1 GiB。')
                    assets = sequence.read_assets(stack, self.rfile, header, asset_bytes - music_size)
                    music_files = soundtrack.read_files(stack, self.rfile, sizes)
                    output_fd = stack.enter_context(media.memory_file('sequence'))
                    event = self.start_stream()
                    streaming = True
                    sequence.encode(stack, header, assets, output_fd, progress, intermediate=bool(cues))
                    finish_export(output_fd, music_files)
                    return
                video_size = header.get('videoSize')
                if self.path == '/api/transcribe':
                    if not isinstance(video_size, int) or isinstance(video_size, bool) or not 0 < video_size <= media.MAX_VIDEO or int(length) != 8 + header_size + video_size:
                        raise media.MediaError('识别请求长度不正确。')
                    media.copy_exact(self.rfile, video_fd, video_size)
                    meta = media.probe(video_fd)
                    trim = media.validate_trim(header.get('trim'), meta)
                    event = self.start_stream(); streaming = True
                    recognition.transcribe(video_fd, meta, trim, header.get('language', 'auto'), event)
                    return
                overlays = header.get('overlays')
                if not isinstance(video_size, int) or not 0 < video_size <= media.MAX_VIDEO - music_size:
                    raise media.MediaError('视频大小不正确。')
                if not isinstance(overlays, list) or len(overlays) > media.MAX_OVERLAYS:
                    raise media.MediaError('字幕数量超出了导出限制。')
                if any(not isinstance(x.get('size'), int) or not 0 < x['size'] <= 64 * 1024 * 1024 for x in overlays):
                    raise media.MediaError('字幕数据不正确。')
                if int(length) != 8 + header_size + video_size + sum(x['size'] for x in overlays) + music_size:
                    raise media.MediaError('导出请求长度不正确。')
                media.copy_exact(self.rfile, video_fd, video_size)
                meta = media.probe(video_fd)
                media.validate_overlays(overlays, meta)
                trim = media.validate_trim(header.get('trim'), meta)
                speeds = media.validate_speeds(header.get('speeds'), meta)
                effects = spatial.validate(header.get('effects', []), meta['width'], meta['height'],
                                           meta['frameCount'], media.MediaError)
                images = []
                for item in overlays:
                    fd = stack.enter_context(media.memory_file('caption'))
                    media.copy_exact(self.rfile, fd, item['size'])
                    if os.pread(fd, 8, 0) != b'\x89PNG\r\n\x1a\n':
                        raise media.MediaError('字幕图像不是有效的 PNG。')
                    png_width, png_height = struct.unpack('>II', os.pread(fd, 8, 16))
                    if (png_width, png_height) != (item['width'], item['height']):
                        raise media.MediaError('字幕图像与布局尺寸不一致。')
                    images.append(fd)
                music_files = soundtrack.read_files(stack, self.rfile, sizes)
                output_fd = stack.enter_context(media.memory_file('export'))
                event = self.start_stream()
                streaming = True
                event({'type': 'progress', 'percent': 0})
                media.encode(video_fd, images, output_fd, overlays, meta,
                             progress, trim, speeds, effects, header.get('audio'), intermediate=bool(cues))
                finish_export(output_fd, music_files)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as exc:
            reason = str(exc) if isinstance(exc, (media.MediaError, ValueError, TimeoutError)) else '处理失败，请重试。'
            if streaming:
                try:
                    self.wfile.write(json.dumps({'type': 'error', 'error': reason}, ensure_ascii=False).encode() + b'\n')
                    self.wfile.flush()
                except OSError:
                    pass
            else:
                self.json_response({'error': reason}, 400)
                self.close_connection = True
        finally:
            WORKERS.release()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', default='0.0.0.0')
    parser.add_argument('--port', type=int, default=8001)
    args = parser.parse_args()
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    server.daemon_threads = True
    print(f'视频编辑工作台：http://{args.host}:{args.port}', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == '__main__':
    main()
