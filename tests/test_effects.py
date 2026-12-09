from contextlib import ExitStack
import os
import unittest
from server import effects, media
from tests.test_media import have_ffmpeg, png


class RegionEffects(unittest.TestCase):
    def test_reject_invalid_effects(self):
        valid = dict(kind='zoom', startFrame=2, endFrame=5, x=8, y=0, width=8, height=8)
        for changes in [dict(kind='bad'), dict(endFrame=2), dict(startFrame=-1), dict(endFrame=6),
                        dict(width=9), dict(height=False), dict(x=0.5)]:
            with self.subTest(changes=changes), self.assertRaises(media.MediaError):
                effects.validate([{**valid, **changes}], 16, 8, 5, media.MediaError)

    @unittest.skipUnless(have_ffmpeg(), 'FFmpeg required')
    def test_vfr_trimmed_zoom_priority_and_opaque_mask_after_overlays(self):
        ffmpeg = media.binary('ffmpeg')
        with ExitStack() as stack:
            source, sticker, out = (stack.enter_context(media.memory_file()) for _ in range(3))
            media.run([ffmpeg, '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=red:s=64x32:r=25:d=1',
                       '-vf', "drawbox=32:0:32:32:blue:t=fill,select='not(eq(mod(n,4),1))'",
                       '-fps_mode', 'vfr', '-c:v', 'libx264', '-bf', '0', '-f', 'mp4', media.fd_path(source)], [source])
            meta = media.probe(source)
            os.write(sticker, png(8, 8, [0, 255, 0, 255]))
            overlay = dict(startFrame=5, endFrame=9, x=4, y=4, width=8, height=8)
            edits = [
                dict(kind='zoom', startFrame=4, endFrame=14, x=32, y=0, width=32, height=16),
                dict(kind='zoom', startFrame=9, endFrame=11, x=0, y=0, width=32, height=16),
                dict(kind='mask', startFrame=6, endFrame=8, x=2, y=2, width=14, height=14),
            ]
            trim = dict(startFrame=2, endFrame=16)
            for rate in (1, 2):
                speeds = [dict(**trim, rate=rate)]
                media.encode(source, [sticker], out, [overlay], meta, lambda _: None, trim, speeds, edits)
                output = media.probe(out)
                expected = [(t-meta['frames'][2])/rate for t in meta['frames'][2:17]]
                self.assertEqual(len(output['frames']), len(expected))
                for a,b in zip(output['frames'], expected):
                    self.assertAlmostEqual(a,b,places=5)
                data = media.run([ffmpeg, '-v', 'error', '-i', media.fd_path(out), '-vf',
                                  'format=rgb24,crop=1:1:8:8', '-fps_mode','passthrough',
                                  '-f', 'rawvideo', 'pipe:1'], [out])
                self.assertEqual(len(data), 14 * 3)
                for i in range(2,16):
                    rgb = data[(i-2)*3:(i-1)*3]
                    want = (0,0,0) if 6 <= i < 8 else (0,255,0) if 5 <= i < 9 else (
                        (0,0,255) if 4 <= i < 14 and not 9 <= i < 11 else (255,0,0))
                    self.assertTrue(all(abs(x-y)<15 for x,y in zip(rgb,want)), (rate,i,rgb,want))
