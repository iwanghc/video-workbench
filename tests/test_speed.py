import json
import os
import unittest
from server import media
from tests.test_media import png, have_ffmpeg


class SpeedValidation(unittest.TestCase):
    def test_rates_and_ranges(self):
        meta={'frameCount':50}
        for rate in (.5,1,2,4,8):
            self.assertEqual(len(media.validate_speeds([dict(startFrame=2,endFrame=4,rate=rate)],meta)),0 if rate==1 else 1)
        for segments in ([dict(startFrame=0,endFrame=2,rate=True)],[dict(startFrame=0,endFrame=2,rate=3)],
                         [dict(startFrame=2,endFrame=2,rate=2)],
                         [dict(startFrame=0,endFrame=4,rate=2),dict(startFrame=3,endFrame=5,rate=4)]):
            with self.assertRaises(media.MediaError):media.validate_speeds(segments,meta)


@unittest.skipUnless(have_ffmpeg(),'FFmpeg required')
class SpeedExports(unittest.TestCase):
    def source(self,fd,audio=True,vfr=False):
        cmd=[media.binary('ffmpeg'),'-v','error','-y','-f','lavfi','-i','color=c=black:s=160x90:r=25:d=2']
        if audio:cmd+=['-f','lavfi','-i','sine=frequency=880:sample_rate=48000:duration=2']
        if vfr:cmd+=['-vf',"select='not(eq(mod(n,5),2))'",'-fps_mode','vfr']
        cmd+=['-c:v','libx264','-bf','0','-pix_fmt','yuv420p']
        if audio:cmd+=['-c:a','aac']
        media.run(cmd+['-f','mp4',media.fd_path(fd)],[fd])

    def test_all_rates_retime_real_frames_audio_and_last_frame(self):
        with media.memory_file('source') as source:
            self.source(source)
            meta=media.probe(source)
            for rate in (.5,2,4,8):
                with self.subTest(rate=rate),media.memory_file('out') as output:
                    media.encode(source,[],output,[],meta,lambda _:None,speeds=[dict(startFrame=0,endFrame=50,rate=rate)])
                    out=media.probe(output)
                    self.assertEqual(out['frameCount'],50)
                    for a,b in zip(out['frames'],meta['frames']):self.assertAlmostEqual(a,b/rate,places=5)
                    audio=json.loads(media.run([media.binary('ffprobe'),'-v','error','-select_streams','a:0','-show_entries','stream=duration','-of','json',media.fd_path(output)],[output]))
                    self.assertAlmostEqual(float(audio['streams'][0]['duration']),2/rate,delta=.002)
                    # Voice pitch stays at 880 Hz when tempo changes.
                    raw=media.run([media.binary('ffmpeg'),'-v','error','-i',media.fd_path(output),'-map','0:a:0','-ac','1','-ar','48000','-f','f32le','pipe:1'],[output])
                    import struct
                    samples=struct.unpack('<'+'f'*(len(raw)//4),raw)
                    section=samples[2400:7200]
                    crossings=sum(a<0<=b or b<0<=a for a,b in zip(section,section[1:]))
                    self.assertTrue(165<crossings<187,crossings)

    def test_partial_vfr_speed_trim_and_subtitles_share_source_frames(self):
        with media.memory_file('source') as source,media.memory_file('image') as image,media.memory_file('out') as output:
            self.source(source,audio=False,vfr=True)
            meta=media.probe(source);frames=meta['frames']
            trim=dict(startFrame=3,endFrame=26)
            speeds=[dict(startFrame=0,endFrame=8,rate=.5),dict(startFrame=8,endFrame=20,rate=4),dict(startFrame=20,endFrame=meta['frameCount'],rate=8)]
            data=png(20,20,[255,255,255,255]);os.write(image,data)
            overlay=dict(startFrame=5,endFrame=15,x=10,y=10,width=20,height=20,size=len(data))
            media.encode(source,[image],output,[overlay],meta,lambda _:None,trim,speeds)
            out=media.probe(output);self.assertEqual(out['frameCount'],23)
            expected=[0]
            for i in range(3,26):
                rate=next(s['rate'] for s in speeds if s['startFrame']<=i<s['endFrame'])
                expected.append(expected[-1]+(frames[i+1]-frames[i])/rate)
            for a,b in zip(out['frames'],expected):self.assertAlmostEqual(a,b,places=5)
            raw=media.run([media.binary('ffmpeg'),'-v','error','-i',media.fd_path(output),'-fps_mode','passthrough','-f','rawvideo','-pix_fmt','rgb24','pipe:1'],[output])
            self.assertEqual(len(raw),23*160*90*3)
            for i in range(23):
                pixel=raw[i*160*90*3+(15*160+15)*3]
                self.assertGreater(pixel,220) if 2<=i<12 else self.assertLess(pixel,25)

    def test_delayed_first_picture_keeps_leading_audio_at_original_speed(self):
        with media.memory_file('source') as source,media.memory_file('out') as output:
            media.run([media.binary('ffmpeg'),'-v','error','-y','-f','lavfi','-i','color=c=black:s=160x90:r=25:d=1',
                       '-f','lavfi','-i','sine=frequency=880:sample_rate=48000:duration=1.2',
                       '-vf','settb=AVTB,setpts=PTS+0.055633/TB','-fps_mode','passthrough','-enc_time_base:v','1:1000000',
                       '-c:v','libx264','-bf','0','-pix_fmt','yuv420p','-c:a','aac','-movie_timescale','1000000','-f','mp4',media.fd_path(source)],[source])
            meta=media.probe(source)
            media.encode(source,[],output,[],meta,lambda _:None,speeds=[dict(startFrame=0,endFrame=meta['frameCount'],rate=.5)])
            out=media.probe(output)
            self.assertAlmostEqual(out['frames'][0],meta['frames'][0],places=6)
            duration=meta['frames'][0]+(meta['frames'][-1]-meta['frames'][0])/.5
            self.assertAlmostEqual(out['duration'],duration,places=5)
            audio=json.loads(media.run([media.binary('ffprobe'),'-v','error','-select_streams','a:0','-show_entries','stream=duration','-of','json',media.fd_path(output)],[output]))
            self.assertAlmostEqual(float(audio['streams'][0]['duration']),duration,delta=.002)
