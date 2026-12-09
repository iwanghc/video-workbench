from array import array
from contextlib import ExitStack
import os
import unittest
from server import media, soundtrack
from tests.test_media import have_ffmpeg


class Soundtrack(unittest.TestCase):
    def test_manifest_rejects_overlaps_and_invalid_asset_references(self):
        cue = dict(asset=0,start=0,sourceIn=1,length=48000)
        for cues in [[cue, dict(cue,start=47999)], [dict(cue,length=0)], [dict(cue,asset=1)], [dict(cue,sourceIn=-1)]]:
            with self.subTest(cues=cues), self.assertRaises(media.MediaError):
                soundtrack.manifest(dict(sizes=[50],cues=cues))

    @unittest.skipUnless(have_ffmpeg(),'FFmpeg required')
    def test_audio_only_gaps_format_support_and_unchanged_vfr_video(self):
        ffmpeg = media.binary('ffmpeg')
        with ExitStack() as stack:
            video = stack.enter_context(media.memory_file())
            media.run([ffmpeg,'-v','error','-y','-f','lavfi','-i','color=red:s=64x48:r=25:d=2',
                       '-vf',"select='not(eq(mod(n,5),1))'",'-fps_mode','vfr','-c:v','libx264',
                       '-bf','0','-f','mp4',media.fd_path(video)],[video])
            original = media.probe(video)
            for fmt,codec in [('wav','pcm_s16le'),('mp3','libmp3lame'),('mp4','aac')]:
                with self.subTest(fmt=fmt):
                    fd=stack.enter_context(media.memory_file())
                    media.run([ffmpeg,'-v','error','-y','-f','lavfi','-i','sine=frequency=600:sample_rate=48000:d=2',
                               '-c:a',codec,'-f',fmt,media.fd_path(fd)], [fd])
                    mixed=soundtrack.mix(stack, video, [fd], [(0,12000,12000,0,{}),(0,48000,24000,24000,{'volume':50})])
                    output=media.probe(mixed)
                    self.assertEqual(output['frames'],original['frames'])
                    pcm=array('f')
                    pcm.frombytes(media.run([ffmpeg,'-v','error','-i',media.fd_path(mixed),'-ac','1','-ar','48000',
                                             '-f','f32le','pipe:1'],[mixed]))
                    def peak(t):
                        offset=round(t*48000)
                        return max(abs(x) for x in pcm[offset:offset+480])
                    self.assertGreater(peak(.35), .07)
                    self.assertAlmostEqual(peak(1.25)/peak(.35),.5,delta=.04)
                    for time in [.1,.75,1.85]:
                        self.assertLess(peak(time),.001)
                    self.assertGreater(os.fstat(mixed).st_size,0)

    @unittest.skipUnless(have_ffmpeg(), 'FFmpeg required')
    def test_music_preserves_delayed_first_picture_and_last_sample(self):
        with ExitStack() as stack:
            source, music, edited = [stack.enter_context(media.memory_file()) for _ in range(3)]
            ff = [media.binary('ffmpeg'), '-v', 'error', '-y', '-f', 'lavfi', '-i']
            tone = 'sine=frequency=600:sample_rate=48000:d=2'
            media.run(ff + ['color=s=160x90:r=25:d=1', '-f', 'lavfi', '-i', tone,
                            '-vf', 'settb=AVTB,setpts=PTS+0.055633/TB', '-fps_mode', 'passthrough',
                            '-enc_time_base:v', '1:1000000', '-c:v', 'libx264', '-bf', '0',
                            '-movie_timescale', '1000000', '-c:a', 'aac', '-f', 'mp4', media.fd_path(source)], [source])
            media.run(ff + [tone, '-f', 'wav', media.fd_path(music)], [music])
            meta = media.probe(source)
            speeds = [dict(startFrame=0, endFrame=meta['frameCount'], rate=.5)]
            media.encode(source, [], edited, [], meta, lambda p: None, speeds=speeds, intermediate=True)
            expected = media.probe(edited)
            mixed = soundtrack.mix(stack, edited, [music], [(0, 12000, 24000, 0, {})])
            self.assertEqual(media.probe(mixed)['frames'], expected['frames'])
            duration = media.run([media.binary('ffprobe'), '-v', 'error', '-select_streams', 'a:0',
                                  '-show_entries', 'stream=duration', '-of', 'csv=p=0', media.fd_path(mixed)], [mixed])
            self.assertAlmostEqual(float(duration), expected['duration'], places=3)
