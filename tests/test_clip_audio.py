from array import array
import math
import unittest
from server import media
from tests.test_media import have_ffmpeg


class ClipAudio(unittest.TestCase):
    def test_defaults_and_invalid_mix(self):
        self.assertEqual(media.validate_clip_audio(None), {})
        self.assertEqual(media.validate_clip_audio({'volume':100,'muted':False,'fadeIn':0}), {})
        for value in [[], {'volume':101}, {'volume':True}, {'muted':1}, {'fadeOut':-1}, {'inOffset':float('nan')}]:
            with self.subTest(value=value), self.assertRaises(media.MediaError):
                media.validate_clip_audio(value)

    @unittest.skipUnless(have_ffmpeg(), 'FFmpeg required')
    def test_trimmed_vfr_fades_cover_edited_seconds_and_preserve_both_channels(self):
        ffmpeg = media.binary('ffmpeg')
        def decode(fd):
            result = array('f')
            result.frombytes(media.run([ffmpeg, '-v','error','-i',media.fd_path(fd),'-map','0:a:0',
                                        '-ar','48000','-ac','2','-f','f32le','pipe:1'],[fd]))
            return result

        def rms(data, time, channel):
            start = round((time-.01)*48000)*2 + channel
            samples = data[start:start + 1920:2]
            self.assertGreater(len(samples), 0)
            return math.sqrt(sum(x*x for x in samples)/len(samples))

        with media.memory_file() as source:
            media.run([ffmpeg, '-v','error','-y','-f','lavfi','-i','color=red:s=96x64:r=25:d=4',
                       '-f','lavfi','-i','aevalsrc=0.18*sin(2*PI*500*t)|0.07*sin(2*PI*750*t):s=48000:d=4',
                       '-vf',"select='not(eq(mod(n,5),2))'",'-fps_mode','vfr','-c:v','libx264','-bf','0',
                       '-c:a','aac','-b:a','192k','-f','mp4',media.fd_path(source)], [source])
            meta = media.probe(source)
            frames = meta['frames']
            trim = dict(startFrame=10, endFrame=70)
            original = decode(source)
            for speeds in ([], [dict(startFrame=28, endFrame=45, rate=2)]):
                with self.subTest(speeds=speeds), media.memory_file() as out:
                    duration = sum((frames[b]-frames[a])/r for a,b,r in media.speed_parts(meta, trim, speeds))
                    media.encode(source, [], out, [], meta, lambda _:None, trim, speeds,
                                 audio=dict(volume=60, fadeIn=1.5, fadeOut=.8))
                    export = decode(out)
                    self.assertAlmostEqual(media.probe(out)['duration'], duration, places=5)
                    for t in (.1,.7,1.1,1.55,duration-.4,duration-.1):
                        expected = .6 * min(1,t/1.5,(duration-t)/.8)
                        for ch in (0,1):
                            ratio = rms(export,t,ch) / rms(original,1,ch)
                            self.assertAlmostEqual(ratio,expected,delta=.035)
