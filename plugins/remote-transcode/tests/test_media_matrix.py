"""Exercise the actual Range -> worker -> HLS pipeline with temporary synthetic media."""
import json
import os
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

from test_worker import FFMPEG, FFPROBE, WorkerHarness, make_source_server



class MediaMatrix(unittest.TestCase):
    def unavailable(self, reason):
        if os.environ.get("LWT_MEDIA_STRICT") == "1":
            self.fail(reason)
        self.skipTest(reason)

    def check_sample(self, suffix, encoder, audio, transfer=None, multi=False):
        if not FFMPEG or not FFPROBE:
            self.unavailable("FFmpeg and FFprobe required")

        def run(*args):
            return subprocess.check_output(args, timeout=35, text=True)

        encoders = run(FFMPEG, "-hide_banner", "-encoders")
        if encoder not in encoders or audio not in encoders:
            self.unavailable("missing encoder: " + encoder + "/" + audio)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / ("fixture." + suffix)
            args = [FFMPEG, "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x96:r=12:d=3",
                    "-f", "lavfi", "-i", "sine=frequency=440:duration=3"]
            if multi:
                sub = Path(tmp) / "fixture.srt"
                sub.write_text("1\n00:00:00,200 --> 00:00:02,000\n测试字幕\n", encoding="utf8")
                args += ["-f", "lavfi", "-i", "sine=frequency=880:duration=3", "-i", str(sub),
                         "-map", "0:v", "-map", "1:a", "-map", "2:a", "-map", "3:s", "-c:s", "srt"]
            args += ["-c:v", encoder, "-threads", "2", "-g", "12", "-c:a", audio]
            if multi:
                args += ["-c:a:1", "ac3"]
            if encoder == "libx265":
                args += ["-x265-params", "pools=1:log-level=error", "-pix_fmt", "yuv420p10le"]
            if transfer:
                args += ["-color_trc", transfer, "-color_primaries", "bt2020", "-colorspace", "bt2020nc"]
            run(*args, str(path))
            if multi:
                vtt = run(FFMPEG, "-v", "error", "-i", path, "-map", "0:s:0", "-f", "webvtt", "-")
                self.assertIn("测试字幕", vtt)
            server, _, _, url, host = make_source_server(path)
            self.addCleanup(server.server_close)
            self.addCleanup(server.shutdown)
            harness = WorkerHarness(tmp, [host])
            try:
                m = harness.manager
                support = m.caps.get()["filterSupport"]
                if transfer and not (support["tonemap"] and support["zscale"]):
                    self.unavailable("HDR filters unavailable")
                body = dict(source_url=url, preset="remux", prefer_hw=False, segment_seconds=2)
                if multi:
                    body["audio_index"] = 1
                data = m.create_hls(body)
                for _ in range(200):
                    if data["state"] != "preparing":
                        break
                    time.sleep(.1)
                    data = m.get_hls(data["id"])
                self.assertEqual(data["state"], "ready", data)
                self.assertEqual(data["hdrTonemap"], bool(transfer))
                if multi:
                    self.assertEqual(data["audioEncoder"], "aac")
                segment = Path(tmp) / "hls" / data["id"] / "seg_00000.ts"
                streams = json.loads(run(FFPROBE, "-v", "error", "-show_streams", "-of", "json", segment))["streams"]
                self.assertEqual([s["codec_name"] for s in streams], ["h264", "aac"])
                self.assertEqual(streams[0]["pix_fmt"], "yuv420p")
                if transfer:
                    self.assertEqual(streams[0].get("color_transfer"), "bt709")
                run(FFMPEG, "-v", "error", "-xerror", "-i", segment, "-f", "null", "-")
            finally:
                harness.close()

    def test_webm(self):
        self.check_sample("webm", "libvpx-vp9", "libopus")

    def test_mkv_tracks(self):
        self.check_sample("mkv", "libx264", "aac", multi=True)

    def test_main10(self):
        self.check_sample("mp4", "libx265", "aac")

    def test_hdr10(self):
        self.check_sample("mkv", "libx265", "aac", "smpte2084")

    def test_hlg(self):
        self.check_sample("mkv", "libx265", "aac", "arib-std-b67")

    def test_av1(self):
        self.check_sample("mkv", "libaom-av1", "flac")
