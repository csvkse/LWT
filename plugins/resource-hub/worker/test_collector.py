import json
import unittest

import collector


class Offline(collector.Collector):
    def __init__(self):
        super().__init__({"egress":"isolated-allowlist-proxy", "proxy":"http://127.0.0.1:8080",
                          "ytDlp":"/bin/true", "ffmpeg":"/bin/true", "whisper":"/bin/true",
                          "model":"/bin/true"})
        self.calls = []
        self.captions = True
        self.duration = 10

    def invoke(self, args, root, deadline):
        self.calls.append(args)
        if "--print" in args:
            return str(self.duration)
        if "--write-subs" in args and self.captions:
            (root / "media.zh-Hans.vtt").write_text("WEBVTT\n\n00:00:01.100 --> 00:00:02.000\n<b>你好</b>\n")
        elif "-f" in args:
            (root / args[args.index("-o")+1]).write_bytes(b"audio")
        elif "-frames:v" in args:
            (root / "frame.png").write_bytes(b"png")
        elif "--psm" in args:
            (root / "visual.txt").write_text("example")
        elif "-vn" in args:
            (root / "speech.wav").write_bytes(b"pcm")
        elif "--model" in args:
            (root / "speech.json").write_text(json.dumps({"language":"en", "segments":[
                {"start":1, "end":2, "text":"hello"}]}))


class CollectorTest(unittest.TestCase):
    def setUp(self):
        self.c = Offline()
        self.req = {"url":"https://www.youtube.com/watch?v=abcdefghijk","allowTranscription":False}

    def test_sites(self):
        for url in (self.req["url"], "https://www.bilibili.com/video/BV1234567890?p=1",
                    "https://www.douyin.com/video/12345678"):
            result = self.c.collect(self.req | {"url":url})
            self.assertEqual(result, {"method":"subtitle","language":"zh-Hans","text":"[00:00:01.100] 你好","durationSeconds":10})
            self.assertTrue(all("--proxy" in cmd and cmd[-1] == url for cmd in self.c.calls[-2:]))

    def test_closed(self):
        for url in ("http://127.0.0.1/","https://www.douyin.com@localhost/video/1", self.req["url"] + "&list=abc"):
            with self.assertRaises(collector.Error):
                self.c.collect(self.req | {"url":url})
        self.assertFalse(self.c.calls)
        with self.assertRaises(collector.Error) as err:
            collector.Collector({}).collect(self.req)
        self.assertEqual(err.exception.status, 503)

    def test_asr(self):
        self.c.captions = False
        with self.assertRaises(collector.Error) as err:
            self.c.collect(self.req)
        self.assertEqual(err.exception.status, 422)
        self.assertEqual(len(self.c.calls), 2)
        result = self.c.collect(self.req | {"allowTranscription":True})
        self.assertEqual(result, {"method":"whisper","language":"en","text":"[00:00:01.000] hello","durationSeconds":10})
        self.assertIn("-protocol_whitelist", self.c.calls[-2])

    def test_limits(self):
        self.c.duration = 9000
        with self.assertRaises(collector.Error):
            self.c.collect(self.req)
        self.assertEqual(len(self.c.calls), 1)
        with self.c.lock, self.assertRaises(collector.Error):
            self.c.collect(self.req)
        with self.assertRaises(collector.Error):
            collector.result(["字" * 500000], "zh", "subtitle")

    def test_visual_and_long_audio(self):
        self.c.config.update(tesseract="/bin/true", maxDurationSeconds=3600)
        self.c.duration_limit = 3600
        result = self.c.collect(self.req | {"allowVisual":True})
        self.assertEqual(result["method"], "subtitle+ocr")
        self.assertIn("example", result["text"])
        self.c.captions = False
        self.c.duration = 1801
        result = self.c.collect(self.req | {"allowTranscription":True})
        self.assertIn("[00:30:01.000] hello", result["text"])
