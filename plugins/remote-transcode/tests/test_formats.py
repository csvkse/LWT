#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Format adaptation unit tests (no ffmpeg required)."""
from __future__ import annotations

import importlib.util
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

WORKER_PATH = Path(__file__).resolve().parents[1] / "worker.py"
_spec = importlib.util.spec_from_file_location("rt_worker_formats", WORKER_PATH)
worker = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(worker)


class FormatAdaptationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.manager = worker.Manager(worker.parse_args(["--work-dir", self.tmp.name]))
        self.addCleanup(self.manager.shutdown)
        self.sess = worker.HlsSession("fmt", os.path.join(self.tmp.name, "hls", "fmt"),
                                      "http://example.com/v.mp4", "smooth", 0, 4)
        os.makedirs(self.sess.dir)
        self.sess.shape = ("hevc", (3840, 2160, "60/1"), "smooth")

    def test_capabilities_probe_reports_decoders_and_filters(self):
        caps = {"filterSupport": {"zscale": True, "tonemap": True},
                "decoders": ["hevc_mediacodec", "h264_mediacodec"]}
        with mock.patch.object(self.manager.caps, "get", return_value=caps):
            self.assertEqual(
                self.manager._choose_hw_decoder(caps, {"video_codec": "hevc"}), "hevc_mediacodec")
            self.assertEqual(
                self.manager._choose_hw_decoder(caps, {"video_codec": "hevc"}, prefer_hw=False), "")

    def test_hdr10_and_hlg_tonemap_filter(self):
        caps = {"filterSupport": {"zscale": True, "tonemap": True}}
        with mock.patch.object(self.manager.caps, "get", return_value=caps):
            for transfer in ("smpte2084", "arib-std-b67"):
                parts = self.manager._adaptive_filter_parts(
                    {"pix_fmt": "yuv420p10le", "color_transfer": transfer}, 1280, 720)
                joined = ",".join(parts)
                self.assertIn("tonemap=tonemap=hable", joined)
                self.assertIn("bt709", joined)
                self.assertIn("format=yuv420p", joined)

    def test_10bit_without_zscale_falls_back_to_yuv420p(self):
        caps = {"filterSupport": {"zscale": False, "tonemap": False}}
        with mock.patch.object(self.manager.caps, "get", return_value=caps):
            parts = self.manager._adaptive_filter_parts({"pix_fmt": "yuv420p10le"}, 1280, 720)
            self.assertEqual(parts[0], "format=yuv420p")
            self.assertNotIn("zscale", ",".join(parts))

    def test_copy_route_rejects_hdr_10bit_and_4k_then_transcodes(self):
        info = {"video_codec": "hevc", "pix_fmt": "yuv420p10le",
                "color_transfer": "smpte2084", "video_width": 3840, "video_height": 2160}
        self.assertFalse(self.manager._video_copy_compatible("hls", info, "remux")[0])
        ok = {"video_codec": "h264", "pix_fmt": "yuv420p",
              "color_transfer": "bt709", "video_width": 1920, "video_height": 1080}
        self.assertTrue(self.manager._video_copy_compatible("hls", ok, "remux")[0])

    def test_audio_index_maps_selected_audio_track(self):
        self.sess.audio_index = 1
        cmd = self.manager._hls_cmd(self.sess, "libx264", "aac")
        self.assertEqual(cmd[cmd.index("-map") + 1], "0:v:0")
        self.assertIn("0:a:1", cmd)
        self.assertIn("audioIndex", self.manager._hls_snapshot(self.sess))

    def test_snapshot_fields_and_audio_index_validation(self):
        snap = self.manager._hls_snapshot(self.sess)
        for key in ("paused", "cooldownSeconds", "audioEncoder", "attempts", "progress"):
            self.assertIn(key, snap)
        self.assertEqual(self.manager._parse_audio_index({"audio_index": 2}), 2)
        self.assertIsNone(self.manager._parse_audio_index({}))
        for bad in (-1, "x", True, 1.5):
            with self.assertRaises(worker.ApiError):
                self.manager._parse_audio_index({"audio_index": bad})
        src = {"audio_streams": [{"codec": "aac", "channels": 2}]}
        with self.assertRaises(worker.ApiError):
            self.manager._audio_track(src, 5)


if __name__ == "__main__":
    unittest.main()
