import io
import json
import os
import struct
import unittest
import zlib
from unittest.mock import Mock, patch
from server import media


def png(width, height, rgba):
    def chunk(kind, data):
        return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))
    rows = b''.join(b'\0' + bytes(rgba) * width for _ in range(height))
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 6, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(rows)) + chunk(b'IEND', b'')


class MediaUnits(unittest.TestCase):
    def test_memfd_is_anonymous_and_closed(self):
        with media.memory_file() as fd:
            media.copy_exact(io.BytesIO(b'video bytes'), fd, 11)
            self.assertEqual(os.read(fd, 11), b'video bytes')
            self.assertIn('memfd:', os.readlink(f'/proc/self/fd/{fd}'))
        with self.assertRaises(OSError): os.fstat(fd)

    def test_truncated_upload_rejected(self):
        with media.memory_file() as fd:
            with self.assertRaisesRegex(media.MediaError, '上传中断'):
                media.copy_exact(io.BytesIO(b'ab'), fd, 3)

    def test_probe_preserves_vfr_boundaries_and_rotation(self):
        data = {'streams':[{'width':640,'height':360,'duration':'.29','sample_aspect_ratio':'1:1','side_data_list':[{'rotation':90}]}],
                'format':{'format_name':'mov,mp4','start_time':'2'},
                'frames':[{'best_effort_timestamp_time':str(t),'duration_time':str(d)} for t,d in [(2,.04),(2.04,.08),(2.12,.03),(2.15,.10),(2.25,.04)]]}
        with patch.object(media, 'binary', return_value='ffprobe'), patch.object(media, 'run', return_value=json.dumps(data).encode()):
            meta = media.probe(1)
        self.assertEqual((meta['width'],meta['height']), (360,640))
        for actual, expected in zip(meta['frames'], [0,.04,.12,.15,.25,.29]): self.assertAlmostEqual(actual, expected)
        self.assertEqual(meta['frameCount'], 5)

    def test_overlay_ranges_reject_invalid_boundaries_and_coordinates(self):
        meta = {'frameCount':5,'width':640,'height':360}
        good = dict(startFrame=0,endFrame=5,x=10,y=20,width=30,height=40,size=100)
        media.validate_overlays([good], meta)
        for change in [dict(endFrame=0),dict(endFrame=6),dict(startFrame=-1),dict(x=-1),dict(width=700),dict(size=0),dict(x=float('nan'))]:
            with self.assertRaises(media.MediaError): media.validate_overlays([{**good,**change}], meta)

    def test_export_uses_half_open_frame_numbers_audio_copy_and_vfr(self):
        item = dict(startFrame=2,endFrame=4,x=10,y=20,width=30,height=40,size=100)
        with patch.object(media, 'binary', return_value='ffmpeg'):
            command = media.export_command(3,[4],5,[item],{'width':640,'height':360})
        graph = command[command.index('-filter_complex')+1]
        self.assertIn('gte(n,2)*lt(n,4)', graph)
        self.assertEqual(command[command.index('-c:a')+1], 'copy')
        self.assertEqual(command[command.index('-fps_mode')+1], 'passthrough')

    def test_trim_rejects_invalid_or_empty_frame_ranges(self):
        meta={'frameCount':10}
        self.assertEqual(media.validate_trim(None,meta),{'startFrame':0,'endFrame':10})
        self.assertEqual(media.validate_trim({'startFrame':3,'endFrame':4},meta),{'startFrame':3,'endFrame':4})
        for trim in ([],{},dict(startFrame=True,endFrame=3),dict(startFrame=1.5,endFrame=3),
                     dict(startFrame=-1,endFrame=3),dict(startFrame=4,endFrame=4),dict(startFrame=3,endFrame=11)):
            with self.subTest(trim=trim),self.assertRaises(media.MediaError):media.validate_trim(trim,meta)

    def test_encode_continues_after_unavailable_progress(self):
        process = Mock(stdout=io.BytesIO(b'out_time_us=N/A\nout_time_us=\nout_time_us=-1\nout_time_us=500000\nout_time_us=1500000\n'),
                       stderr=io.BytesIO(), wait=Mock(return_value=0), poll=Mock(return_value=0))
        with media.memory_file('source') as source, media.memory_file('out') as output:
            os.write(output, b'encoded video')
            progress = []
            with patch.object(media, 'binary', return_value='ffmpeg'), patch.object(media.subprocess, 'Popen', return_value=process):
                media.encode(source, [], output, [], {'width':160,'height':90,'duration':1}, progress.append)
            self.assertEqual(progress, [0,50,99])
            self.assertEqual(os.read(output, 13), b'encoded video')
            process.kill.assert_not_called()

    def test_encode_keeps_ffmpeg_errors_after_unavailable_progress(self):
        process = Mock(stdout=io.BytesIO(b'out_time_us=N/A\n'), stderr=io.BytesIO(b'Error decoding input\n'),
                       wait=Mock(return_value=1), poll=Mock(return_value=1))
        with media.memory_file('source') as source, media.memory_file('out') as output:
            with patch.object(media, 'binary', return_value='ffmpeg'), patch.object(media.subprocess, 'Popen', return_value=process):
                with self.assertRaisesRegex(media.MediaError, 'Error decoding input'):
                    media.encode(source, [], output, [], {'width':160,'height':90,'duration':1}, lambda _:None)


def have_ffmpeg():
    try:
        media.binary('ffmpeg'); media.binary('ffprobe'); return True
    except media.MediaError: return False


@unittest.skipUnless(have_ffmpeg(), 'FFmpeg/FFprobe 未安装；安装后将自动执行真实视频集成测试')
class RealMediaIntegration(unittest.TestCase):
    def test_trim_exports_only_selected_frames_with_rebased_subtitles_and_audio(self):
        with media.memory_file('source') as source,media.memory_file('png') as image,media.memory_file('out') as output:
            media.run([media.binary('ffmpeg'),'-v','error','-y','-f','lavfi','-i','color=c=black:s=160x90:r=10:d=2',
                       '-f','lavfi','-i','aevalsrc=sin(2*PI*if(lt(t\\,0.5)\\,440\\,880)*t):s=48000:d=2',
                       '-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-f','mp4',media.fd_path(source)],[source])
            meta=media.probe(source)
            data=png(20,20,[255,255,255,255]);os.write(image,data)
            item=dict(startFrame=3,endFrame=8,x=10,y=10,width=20,height=20,size=len(data))
            media.encode(source,[image],output,[item],meta,lambda _:None,{'startFrame':5,'endFrame':15})
            out=media.probe(output)
            self.assertEqual((out['width'],out['height']),(160,90));self.assertEqual(out['frameCount'],10)
            self.assertAlmostEqual(out['duration'],1,places=4)
            for actual,expected in zip(out['frames'],meta['frames'][5:16]):self.assertAlmostEqual(actual,expected-.5,places=5)
            raw=media.run([media.binary('ffmpeg'),'-v','error','-i',media.fd_path(output),'-f','rawvideo','-pix_fmt','rgb24','pipe:1'],[output])
            for n in range(10):
                value=raw[n*160*90*3+(15*160+15)*3]
                self.assertGreater(value,220) if n<3 else self.assertLess(value,25)
            audio=media.run([media.binary('ffmpeg'),'-v','error','-i',media.fd_path(output),'-map','0:a:0','-ac','1','-ar','48000','-f','s16le','pipe:1'],[output])
            samples=struct.unpack('<'+'h'*(len(audio)//2),audio)
            crossings=sum(a<0<=b or b<0<=a for a,b in zip(samples[:14399],samples[1:14400]))
            self.assertTrue(480<crossings<560,f'Audio was not trimmed to the 880 Hz segment: {crossings}')
            self.assertTrue(.99<len(samples)/48000<1.04)

    def test_vfr_trim_preserves_relative_pts_and_new_last_frame_duration_without_audio(self):
        with media.memory_file('source') as source:
            media.run([media.binary('ffmpeg'),'-v','error','-y','-f','lavfi','-i','color=c=black:s=160x90:r=25:d=1',
                       '-vf',"select='eq(n,0)+eq(n,1)+eq(n,3)+eq(n,4)+eq(n,7)+eq(n,9)+eq(n,13)+eq(n,18)+eq(n,24)'",
                       '-fps_mode','vfr','-c:v','libx264','-pix_fmt','yuv420p','-f','mp4',media.fd_path(source)],[source])
            meta=media.probe(source)
            for start,end in ((2,7),(6,7)):
                with self.subTest(start=start,end=end),media.memory_file('out') as output:
                    media.encode(source,[],output,[],meta,lambda _:None,dict(startFrame=start,endFrame=end))
                    out=media.probe(output);self.assertEqual(out['frameCount'],end-start)
                    for actual,expected in zip(out['frames'],meta['frames'][start:end+1]):self.assertAlmostEqual(actual,expected-meta['frames'][start],places=5)
                    self.assertAlmostEqual(out['lastFrameDuration'],.20,places=5)

    def test_caption_boundary_pixels_frame_timestamps_resolution_and_audio(self):
        with media.memory_file('source') as source, media.memory_file('png') as image, media.memory_file('out') as output:
            media.run([media.binary('ffmpeg'),'-v','error','-y','-f','lavfi','-i','color=c=black:s=160x90:r=10:d=1',
                       '-f','lavfi','-i','sine=frequency=440:duration=1','-c:v','libx264','-pix_fmt','yuv420p',
                       '-c:a','aac','-f','mp4',media.fd_path(source)],[source])
            meta = media.analyze(source)
            self.assertEqual(meta['frameCount'],10)
            self.assertTrue(meta['thumbnail'])
            image_bytes = png(20,20,[255,255,255,255]); os.write(image,image_bytes)
            item = dict(startFrame=2,endFrame=4,x=10,y=10,width=20,height=20,size=len(image_bytes))
            progress = []
            media.encode(source,[image],output,[item],meta,progress.append)
            out_meta = media.probe(output)
            self.assertEqual((out_meta['width'],out_meta['height']),(160,90))
            self.assertEqual(out_meta['frameCount'],10)
            for a,b in zip(out_meta['frames'],meta['frames']): self.assertAlmostEqual(a,b,places=4)
            raw = media.run([media.binary('ffmpeg'),'-v','error','-i',media.fd_path(output),'-f','rawvideo','-pix_fmt','rgb24','pipe:1'],[output])
            stride = 160*90*3; pixel = (15*160+15)*3
            for n in range(10):
                value = raw[n*stride+pixel]
                self.assertGreater(value,220) if n in (2,3) else self.assertLess(value,25)
            audio = json.loads(media.run([media.binary('ffprobe'),'-v','error','-select_streams','a','-show_streams','-of','json',media.fd_path(output)],[output]))
            self.assertEqual(audio['streams'][0]['codec_name'],'aac')
            self.assertTrue(progress)

    def test_vfr_timestamps_and_overlapping_captions(self):
        with media.memory_file('source') as source, media.memory_file('png') as image, media.memory_file('out') as output:
            # Keep nonuniform frame gaps of 40, 80, 40, 120… milliseconds.
            media.run([media.binary('ffmpeg'),'-v','error','-y','-f','lavfi','-i','color=c=black:s=160x90:r=25:d=1',
                       '-vf',"select='eq(n,0)+eq(n,1)+eq(n,3)+eq(n,4)+eq(n,7)+eq(n,9)+eq(n,13)+eq(n,18)+eq(n,24)'",
                       '-fps_mode','vfr','-c:v','libx264','-pix_fmt','yuv420p','-f','mp4',media.fd_path(source)],[source])
            meta = media.probe(source)
            self.assertNotAlmostEqual(meta['frames'][1]-meta['frames'][0],meta['frames'][2]-meta['frames'][1])
            data = png(20,20,[255,255,255,255]); os.write(image,data)
            item = dict(startFrame=1,endFrame=3,x=10,y=10,width=20,height=20,size=len(data))
            media.encode(source,[image],output,[item],meta,lambda _:None)
            out = media.probe(output)
            self.assertEqual(out['frameCount'],meta['frameCount'])
            for a,b in zip(out['frames'],meta['frames']): self.assertAlmostEqual(a,b,places=4)

    def test_vfr_long_final_frame_is_preserved(self):
        with media.memory_file('source') as source, media.memory_file('out') as output:
            media.run([media.binary('ffmpeg'),'-v','error','-y','-f','lavfi','-i','color=c=black:s=160x90:r=25:d=1',
                       '-vf',"select='eq(n,0)+eq(n,1)+eq(n,3)+eq(n,4)+eq(n,7)+eq(n,9)+eq(n,13)+eq(n,18)+eq(n,24)'",
                       '-fps_mode','vfr','-c:v','libx264','-bf','0','-pix_fmt','yuv420p',
                       '-bsf:v',"setts=duration='if(eq(N,8),0.12/TB,DURATION)'",'-f','mp4',media.fd_path(source)],[source])
            meta = media.probe(source)
            self.assertAlmostEqual(meta['lastFrameDuration'],.12)
            self.assertTrue(meta['variableFrameRate'])
            media.encode(source,[],output,[],meta,lambda _:None)
            out = media.probe(output)
            for a,b in zip(out['frames'],meta['frames']): self.assertAlmostEqual(a,b,places=4)

    def test_submillisecond_video_start_is_preserved_in_preview_and_export(self):
        with media.memory_file('source') as source, media.memory_file('png') as image:
            media.run([media.binary('ffmpeg'),'-v','error','-y','-f','lavfi','-i','color=c=black:s=160x90:r=25:d=1',
                       '-f','lavfi','-i','sine=frequency=440:duration=1',
                       '-vf','settb=1/30000,setpts=PTS+1669','-enc_time_base:v','1:30000','-fps_mode','passthrough',
                       '-c:v','libx264','-bf','0','-pix_fmt','yuv420p','-c:a','aac','-movie_timescale','1000000',
                       '-f','mp4',media.fd_path(source)],[source])
            meta = media.probe(source)
            self.assertAlmostEqual(meta['frames'][0], .055633, places=6)
            data = png(20,20,[255,255,255,255]); os.write(image,data)
            item = dict(startFrame=2,endFrame=4,x=10,y=10,width=20,height=20,size=len(data))
            for images, overlays in (([],[]),([image],[item])):
                with self.subTest(overlays=bool(overlays)), media.memory_file('out') as output:
                    media.encode(source,images,output,overlays,meta,lambda _:None)
                    out = media.probe(output)
                    self.assertEqual(out['frameCount'],meta['frameCount'])
                    for a,b in zip(out['frames'],meta['frames']): self.assertAlmostEqual(a,b,places=5)

    def test_rotated_source_exports_in_its_display_orientation(self):
        with media.memory_file('base') as base, media.memory_file('source') as source, media.memory_file('out') as output:
            media.run([media.binary('ffmpeg'),'-v','error','-y','-f','lavfi','-i','color=c=black:s=160x90:r=10:d=1',
                       '-c:v','libx264','-pix_fmt','yuv420p','-f','mp4',media.fd_path(base)],[base])
            media.run([media.binary('ffmpeg'),'-v','error','-y','-display_rotation','90','-i',media.fd_path(base),'-c','copy',
                       '-f','mp4',media.fd_path(source)],[base,source])
            meta = media.probe(source)
            self.assertEqual((meta['width'],meta['height']),(90,160))
            media.encode(source,[],output,[],meta,lambda _:None)
            out = media.probe(output)
            self.assertEqual((out['width'],out['height']),(90,160))
            self.assertEqual(out['frames'],meta['frames'])


if __name__ == '__main__': unittest.main()
