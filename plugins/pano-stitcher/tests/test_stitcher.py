import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

PLUGIN_DIR = Path(__file__).resolve().parent.parent
if str(PLUGIN_DIR) not in sys.path:
    sys.path.insert(0, str(PLUGIN_DIR))

import main  # noqa: E402


class JobManagerTests(unittest.TestCase):
    def setUp(self):
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.volume = Path(self.tmp_dir.name)
        self.mgr = main.JobManager(self.volume)

    def tearDown(self):
        self.tmp_dir.cleanup()

    def test_job_lifecycle_and_sanitization(self):
        job = self.mgr.create_job("ball", "Test Pano", 2)
        jid = job["jobId"]
        self.assertEqual(job["mode"], "BALL")
        self.assertEqual(job["status"], "uploading")
        self.assertEqual(job["received"], 0)

        view1, err1 = self.mgr.add_tile(jid, "../../evil path/DJI_001.jpg", b"tile-bytes-1")
        self.assertIsNone(err1)
        self.assertEqual(view1["received"], 1)

        tiles_dir = self.volume / "tmp" / jid / "tiles"
        saved_files = list(tiles_dir.iterdir())
        self.assertEqual(len(saved_files), 1)
        self.assertEqual(saved_files[0].name, "0000_DJI_001.jpg")
        self.assertEqual(saved_files[0].read_bytes(), b"tile-bytes-1")

        self.assertTrue(self.mgr.delete_job(jid))
        self.assertIsNone(self.mgr.get_job(jid))
        self.assertFalse((self.volume / "tmp" / jid).exists())

    def test_missing_job_and_insufficient_tiles(self):
        view, err = self.mgr.add_tile("missing-id", "a.jpg", b"123")
        self.assertIsNone(view)
        self.assertIn("不存在", err)

        job = self.mgr.create_job("BALL", "OneTile", 1)
        self.mgr.add_tile(job["jobId"], "a.jpg", b"123")
        with mock.patch.object(main, "HAS_CV2", True):
            res, err = self.mgr.start_job(job["jobId"])
        self.assertIsNone(res)
        self.assertIn("2 张", err)

    def test_cleanup_expired_keeps_active_stitching(self):
        stale = self.mgr.create_job("BALL", "Stale", 2)
        active = self.mgr.create_job("BALL", "Active", 2)
        with self.mgr.lock:
            self.mgr.jobs[stale["jobId"]]["updatedAt"] = time.time() - (main.JOB_TTL_SECONDS + 10)
            self.mgr.jobs[active["jobId"]]["updatedAt"] = time.time() - (main.JOB_TTL_SECONDS + 10)
            self.mgr.jobs[active["jobId"]]["status"] = "stitching"

        self.mgr.cleanup_expired()
        self.assertIsNone(self.mgr.get_job(stale["jobId"]))
        self.assertIsNotNone(self.mgr.get_job(active["jobId"]))

    def test_static_cli_worker_path_without_py3_opencv(self):
        cli_bin = self.volume / "bin" / "pano-stitch-cli"
        cli_bin.parent.mkdir(parents=True, exist_ok=True)
        cli_bin.write_text("#!/bin/sh\n", encoding="utf-8")

        self.mgr.cli_path = cli_bin
        self.mgr.cli_version = "4.10.0-static"
        job = self.mgr.create_job("BALL", "CliTest", 2)
        self.mgr.add_tile(job["jobId"], "a.jpg", b"aaa")
        self.mgr.add_tile(job["jobId"], "b.jpg", b"bbb")

        def fake_popen(cmd, **kwargs):
            out_path = Path(cmd[cmd.index("--output") + 1])
            out_path.write_bytes(b"fake-jpeg")
            proc = mock.MagicMock()
            proc.poll.return_value = 0
            proc.wait.return_value = 0
            proc.stdout = iter([
                '{"progress":25,"message":"OpenCV 正在提取特征点并配对..."}\n',
                '{"ok":true,"width":4096,"height":2048}\n',
            ])
            proc.stderr = mock.MagicMock()
            proc.stderr.read.return_value = ""
            return proc

        with mock.patch.object(main, "HAS_CV2", False), mock.patch.object(main.subprocess, "Popen", side_effect=fake_popen):
            res, err = self.mgr.start_job(job["jobId"])
            self.assertIsNone(err)
            for _ in range(50):
                cur = self.mgr.get_job(job["jobId"])
                if cur["status"] in ("done", "error"):
                    break
                time.sleep(0.02)
            cur = self.mgr.get_job(job["jobId"])
            self.assertEqual(cur["status"], "done")
            self.assertEqual(cur["width"], 4096)
            self.assertEqual(cur["height"], 2048)
            self.assertIsNotNone(self.mgr.result_path(job["jobId"]))


@unittest.skipUnless(main.HAS_CV2, "OpenCV (cv2) is not installed in this environment")
class NormalizeEquirectTests(unittest.TestCase):
    def test_normalize_ball_and_sector_produce_2_to_1_canvas(self):
        stitched = main.np.full((400, 1600, 3), 120, dtype=main.np.uint8)
        ball_out = main.normalize_to_equirectangular_2_1(stitched, "BALL", out_w=1024)
        sector_out = main.normalize_to_equirectangular_2_1(stitched, "SECTOR", out_w=1024)

        self.assertEqual(ball_out.shape, (512, 1024, 3))
        self.assertEqual(sector_out.shape, (512, 1024, 3))

    def test_empty_image_raises(self):
        empty = main.np.zeros((0, 0, 3), dtype=main.np.uint8)
        with self.assertRaises(ValueError):
            main.normalize_to_equirectangular_2_1(empty, "BALL", out_w=512)


if __name__ == "__main__":
    unittest.main()
