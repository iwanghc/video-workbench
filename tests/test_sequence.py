from contextlib import ExitStack
import io
import json
import os
import unittest
from server import media, sequence
from tests.test_media import have_ffmpeg, png


class SequenceExport(unittest.TestCase):
    def test_invalid_crop_position_is_rejected(self):
        source = {'width': 64, 'height': 32, 'sar': 1}
        for value in ('0.5', True, -0.1, 1.1, float('nan')):
            with self.subTest(value=value), self.assertRaises(media.MediaError):
                sequence.build_parts({'parts': [dict(asset=0, startFrame=0, endFrame=30, rate=1,
                                                      fit='cover', focusX=value)]}, [source])

    def test_image_intro_half_open_overlay_and_mixed_audio(self):
        try:
            ffmpeg = media.binary('ffmpeg')
        except media.MediaError as exc:
            self.skipTest(str(exc))
        with ExitStack() as stack:
            still = png(16, 16, (255, 0, 0, 255))
            sticker = png(4, 4, (0, 255, 0, 255))
            source = stack.enter_context(media.memory_file())
            output = stack.enter_context(media.memory_file())
            media.run([ffmpeg, '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=blue:s=64x32:d=2:r=25',
                       '-f', 'lavfi', '-i', 'sine=frequency=880:duration=2', '-c:v', 'libx264', '-c:a', 'aac',
                       '-f', 'mp4', media.fd_path(source)], [source])
            video = os.pread(source, os.fstat(source).st_size, 0)
            data = video + still + sticker
            header = {'assets': [dict(kind=k, size=len(v)) for k,v in [('video',video),('image',still),('image',sticker)]],
                      'width': 64, 'height': 32,
                      'parts': [dict(asset=1, startFrame=0, endFrame=30, rate=1, fit='contain'),
                                dict(asset=0, startFrame=0, endFrame=50, rate=2, fit='cover')],
                      'layers': [dict(asset=2, first=30, last=45, x=0, y=0, width=16, height=16)]}
            assets = sequence.read_assets(stack, io.BytesIO(data), header, len(data))
            sequence.encode(stack, header, assets, output, lambda _: None)
            meta = media.probe(output)
            self.assertEqual(meta['frameCount'], 60)
            self.assertAlmostEqual(meta['duration'], 2, places=4)
            audio = json.loads(media.run([media.binary('ffprobe'), '-v','error','-select_streams','a',
                                         '-show_entries','stream=duration', '-of','json',media.fd_path(output)],[output]))
            self.assertAlmostEqual(float(audio['streams'][0]['duration']),2,delta=.022)
            pixels = media.run([ffmpeg,'-v','error','-i',media.fd_path(output),'-vf','format=rgb24,crop=1:1:8:8',
                                '-f','rawvideo','pipe:1'],[output])
            self.assertEqual(len(pixels), 60 * 3)
            for frame, expected in [(29,(0,0,0)),(30,(0,255,0)),(44,(0,255,0)),(45,(0,0,255)),(59,(0,0,255))]:
                actual = pixels[frame*3:frame*3+3]
                self.assertTrue(all(abs(a-b)<12 for a,b in zip(actual,expected)), (frame,actual))

    @unittest.skipUnless(have_ffmpeg(), 'FFmpeg required')
    def test_dissolve_reads_moving_video_handles_and_preserves_overlays(self):
        with ExitStack() as stack:
            assets = []
            for color, other, change in [('red', 'lime', 1.25), ('blue', 'yellow', .75)]:
                fd = stack.enter_context(media.memory_file())
                # The first source extends past its out point, the second has a
                # changing preroll. A frozen boundary cannot produce these colors.
                vf = f"drawbox=c={other}:t=fill:enable='gte(t,{change})'"
                media.run([media.binary('ffmpeg'), '-v', 'error', '-y', '-f', 'lavfi', '-i',
                           f'color={color}:s=64x32:r=30:d=2', '-vf', vf, '-c:v', 'libx264',
                           '-bf', '0', '-f', 'mp4', media.fd_path(fd)], [fd])
                assets.append(dict(fd=fd, frames=media.probe(fd)['frames'], width=64, height=32, sar=1, audio=False))
            graphic = stack.enter_context(media.memory_file())
            os.write(graphic, png(8, 8, (255,255,255,255)))
            assets.append(dict(fd=graphic,width=8,height=8,sar=1,audio=False))
            header = dict(width=64,height=32,
                          parts=[dict(asset=0,startFrame=0,endFrame=30,rate=1,fit='contain'),
                                 dict(asset=1,startFrame=30,endFrame=60,rate=1,fit='contain')],
                          layers=[dict(asset=2,x=0,y=0,width=8,height=8,first=15,last=45)],
                          transitions=[dict(kind='dissolve',cut=30,half=15,
                                            outgoing=dict(asset=0,edge=30,rate=1,fit='contain'),
                                            incoming=dict(asset=1,edge=30,rate=1,fit='contain'))])
            output = stack.enter_context(media.memory_file())
            sequence.encode(stack, header, assets, output, lambda _: None)
            raw = media.run([media.binary('ffmpeg'), '-v','error','-i',media.fd_path(output),
                             '-f','rawvideo','-pix_fmt','rgb24','pipe:1'], [output])
            stride = 64 * 32 * 3
            self.assertEqual(len(raw), 60 * stride)
            for frame, rgb in [(20,(212,0,43)), (25,(255,85,0)), (30,(255,128,0)), (40,(212,255,0))]:
                with self.subTest(frame=frame):
                    idx = frame * stride + (16*64+32)*3
                    self.assertTrue(all(abs(x-y)<12 for x,y in zip(raw[idx:idx+3],rgb)), raw[idx:idx+3])
                    self.assertGreater(min(raw[frame*stride:frame*stride+3]), 230)
