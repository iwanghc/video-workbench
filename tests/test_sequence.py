from contextlib import ExitStack
import io
import json
import os
import unittest
from server import media, sequence
from tests.test_media import png


class SequenceExport(unittest.TestCase):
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
