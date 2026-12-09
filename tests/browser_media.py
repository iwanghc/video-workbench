"""Real-browser fixtures and export verification, with all media held in RAM."""
import base64
import io
import json
import os
import sys
from contextlib import ExitStack
from server import media


def read_media(stack, data, label):
    fd = stack.enter_context(media.memory_file(label))
    media.copy_exact(io.BytesIO(data), fd, len(data))
    return fd


def raw_frame(fd, frame):
    return media.run([media.binary('ffmpeg'), '-v', 'error', '-i', media.fd_path(fd),
                      '-vf', f'select=eq(n\\,{frame})', '-frames:v', '1',
                      '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], [fd])


def main():
    action = sys.argv[1]
    with ExitStack() as stack:
        if action in ('landscape', 'portrait', 'clip-audio'):
            fd = stack.enter_context(media.memory_file('clip'))
            wide = action != 'portrait'
            seconds = 4 if action == 'clip-audio' else 10
            color = f'color=blue:s=320x180:r=25:d={seconds}' if wide else 'color=red:s=180x320:r=30:d=8'
            audio = ['-f','lavfi','-i',f'sine=frequency=440:duration={seconds}','-c:a','aac'] if wide else []
            media.run([media.binary('ffmpeg'), '-v','error','-y','-f','lavfi','-i',color,*audio,
                       '-c:v','libx264','-bf','0','-f','mp4',media.fd_path(fd)], [fd])
            sys.stdout.buffer.write(os.pread(fd, os.fstat(fd).st_size, 0))
            return
        if action in ('speech', 'speech-duck'):
            import urllib.request
            with urllib.request.urlopen('https://raw.githubusercontent.com/ggml-org/whisper.cpp/master/samples/jfk.wav',timeout=30) as response:
                wav = read_media(stack,response.read(),'speech-fixture')
            output = stack.enter_context(media.memory_file('speech-video'))
            if action == 'speech-duck':
                filters = 'atrim=start=1:end=4,asetpts=PTS-STARTPTS,adelay=1000:all=1,apad'
                media.run([media.binary('ffmpeg'), '-v', 'error', '-y', '-f', 'lavfi', '-i',
                           'color=s=160x90:r=25:d=6', '-i', media.fd_path(wav), '-af', filters,
                           '-t', '6', '-c:v', 'libx264', '-bf', '0', '-c:a', 'aac', '-f', 'mp4',
                           media.fd_path(output)], [wav,output])
                sys.stdout.buffer.write(os.pread(output, os.fstat(output).st_size, 0))
                return
            media.run([media.binary('ffmpeg'),'-v','error','-y','-f','lavfi','-i','color=c=black:s=640x360:r=25:d=11',
                       '-i',media.fd_path(wav),'-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-shortest','-f','mp4',media.fd_path(output)],[wav,output])
            os.lseek(output,0,os.SEEK_SET);sys.stdout.buffer.write(os.read(output,os.fstat(output).st_size));return
        if action in ('cfr', 'vfr', 'long'):
            output = stack.enter_context(media.memory_file('fixture'))
            command = [media.binary('ffmpeg'), '-v', 'error', '-y', '-f', 'lavfi',
                       '-i', 'color=c=black:s=640x360:r=25:d=' + ('60' if action == 'long' else '6' if action == 'cfr' else '1')]
            if action == 'cfr':
                command += ['-f', 'lavfi', '-i', 'sine=frequency=880:duration=6']
            graph = "drawbox=x=0:y=0:w=64:h=64:color=red:t=fill:enable='mod(n,2)'"
            if action == 'vfr':
                graph += ",select='eq(n,0)+eq(n,1)+eq(n,3)+eq(n,4)+eq(n,7)+eq(n,9)+eq(n,13)+eq(n,18)+eq(n,24)'"
            command += ['-vf', graph, '-fps_mode', 'vfr', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
                        '-c:a', 'aac', '-f', 'mp4', media.fd_path(output)]
            media.run(command, [output])
            os.lseek(output, 0, os.SEEK_SET)
            sys.stdout.buffer.write(os.read(output, os.fstat(output).st_size))
            return
        if action == 'inspect':
            fd = read_media(stack, sys.stdin.buffer.read(), 'inspect')
            result = media.probe(fd)
            result['markers'] = [list(raw_frame(fd, n)[:3]) for n in range(min(4, result['frameCount']))]
            print(json.dumps(result))
            return
        if action == 'verify_trim':
            payload=json.loads(sys.stdin.buffer.read())
            source=read_media(stack,base64.b64decode(payload['source']),'source')
            output=read_media(stack,base64.b64decode(payload['output']),'trimmed')
            source_meta,out_meta=media.probe(source),media.probe(output)
            start,end=payload['trim']['startFrame'],payload['trim']['endFrame']
            assert (out_meta['width'],out_meta['height'])==(source_meta['width'],source_meta['height'])
            assert out_meta['frameCount']==end-start
            expected=[time-source_meta['frames'][start] for time in source_meta['frames'][start:end+1]]
            assert max(abs(a-b) for a,b in zip(out_meta['frames'],expected))<.0001
            audio=json.loads(media.run([media.binary('ffprobe'),'-v','error','-select_streams','a',
                                       '-show_entries','stream=codec_name,duration','-of','json',media.fd_path(output)],[output]))
            assert audio['streams'] and audio['streams'][0]['codec_name']=='aac'
            assert abs(float(audio['streams'][0]['duration'])-expected[-1])<.025
            print(json.dumps({'width':out_meta['width'],'height':out_meta['height'],'frames':out_meta['frameCount'],
                              'duration':out_meta['duration'],'audioDuration':float(audio['streams'][0]['duration'])}))
            return
        if action == 'verify':
            payload = json.loads(sys.stdin.buffer.read())
            source = read_media(stack, base64.b64decode(payload['source']), 'source')
            output = read_media(stack, base64.b64decode(payload['output']), 'export')
            source_meta, out_meta = media.probe(source), media.probe(output)
            assert (source_meta['width'], source_meta['height']) == (out_meta['width'], out_meta['height']), 'resolution changed'
            assert source_meta['frameCount'] == out_meta['frameCount'], 'frame count changed'
            assert max(abs(a-b) for a,b in zip(source_meta['frames'], out_meta['frames'])) < .0001, 'frame times changed'
            rgba = base64.b64decode(payload['overlay'])
            base, actual = raw_frame(source, payload['frame']), raw_frame(output, payload['frame'])
            errors, mask = [], []
            for pixel in range(source_meta['width'] * source_meta['height']):
                alpha = rgba[pixel*4+3] / 255
                if not alpha:
                    continue
                mask.append(pixel)
                for channel in range(3):
                    expected = rgba[pixel*4+channel] * alpha + base[pixel*3+channel] * (1-alpha)
                    errors.append(abs(expected - actual[pixel*3+channel]))
            assert len(mask) > 1000, 'no visible subtitle pixels'
            mean_error = sum(errors) / len(errors)
            assert mean_error < 10, f'preview/export mismatch: MAE={mean_error}'
            boundary_frame = 75
            base_end, actual_end = raw_frame(source, boundary_frame), raw_frame(output, boundary_frame)
            end_error = sum(abs(base_end[p*3+c]-actual_end[p*3+c]) for p in mask for c in range(3)) / (len(mask)*3)
            assert end_error < 2, f'subtitles still visible at their exclusive end boundary: MAE={end_error}'
            def audio_hash(fd):
                return media.run([media.binary('ffmpeg'),'-v','error','-i',media.fd_path(fd),'-map','0:a:0',
                                  '-c:a','pcm_s16le','-f','hash','-hash','sha256','pipe:1'],[fd])
            assert audio_hash(source) == audio_hash(output), 'original audio changed'
            print(json.dumps({'width':out_meta['width'],'height':out_meta['height'],'duration':out_meta['duration'],
                              'frames':out_meta['frameCount'],'subtitlePixels':len(mask),'meanPixelError':round(mean_error,3),
                              'endBoundaryError':round(end_error,3),'audioIdentical':True}))
            return
        raise ValueError('Unknown action')


if __name__ == '__main__': main()
