#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Real-FFmpeg integration tests for the remote-transcode worker (stdlib only).

Run:
    python3 -m unittest discover -s plugins/remote-transcode/tests -p 'test_*.py' -v

These tests start the worker HTTP server in-process, generate small synthetic
media with the local FFmpeg, serve it through a local HTTP Range server, and
exercise HLS multi-segment playback + seek, single-session preemption, job
cancellation, authentication, and MP4 output/download.
"""
from __future__ import annotations

import http.client
import importlib.util
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import types
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

WORKER_PATH = Path(__file__).resolve().parents[1] / "worker.py"
_spec = importlib.util.spec_from_file_location("rt_worker_under_test", WORKER_PATH)
worker = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(worker)

FFMPEG = shutil.which("ffmpeg")
FFPROBE = shutil.which("ffprobe")
TEST_SECRET = "unit-test-secret-not-real-0000"
SEG_URI_RE = re.compile(r"segments/seg_\d{5}\.ts")


class Response:
    def __init__(self, status, headers, body):
        self.status = status
        self.headers = headers  # lower-case keys
        self.body = body

    def json(self):
        return json.loads(self.body.decode("utf-8"))


def http_call(base, method, path, body=None, headers=None, timeout=30):
    u = urlsplit(base)
    conn = http.client.HTTPConnection(u.hostname, u.port, timeout=timeout)
    hdrs = dict(headers or {})
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json")
    try:
        conn.request(method, path, body=data, headers=hdrs)
        r = conn.getresponse()
        raw = r.read()
        hdict = {k.lower(): v for k, v in r.getheaders()}
        return Response(r.status, hdict, raw)
    finally:
        conn.close()


def make_source_server(media_path):
    payload = Path(media_path).read_bytes()
    log = []
    log_lock = threading.Lock()

    class RangeHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):
            pass

        def _serve(self, head_only=False):
            req_path = urlsplit(self.path).path
            rng = self.headers.get("Range")
            with log_lock:
                log.append({
                    "path": req_path,
                    "range": rng,
                    "authorization": self.headers.get("Authorization"),
                })
            if req_path != "/sample.mp4":
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            size = len(payload)
            start, end = 0, size - 1
            status = 200
            if rng and rng.startswith("bytes="):
                spec = rng[6:].split(",")[0].strip()
                a, b = (spec.split("-", 1) + [""])[:2]
                if a == "":
                    start, end = max(0, size - int(b)), size - 1
                else:
                    start = int(a)
                    end = int(b) if b else size - 1
                end = min(end, size - 1)
                status = 206
            chunk = payload[start:end + 1]
            self.send_response(status)
            self.send_header("Content-Type", "video/mp4")
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(len(chunk)))
            if status == 206:
                self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
            self.end_headers()
            if not head_only:
                try:
                    self.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError):
                    pass

        def do_GET(self):
            self._serve(False)

        def do_HEAD(self):
            self._serve(True)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), RangeHandler)
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05},
                     daemon=True).start()
    url = "http://127.0.0.1:%d/sample.mp4" % srv.server_address[1]
    host_port = "127.0.0.1:%d" % srv.server_address[1]
    return srv, log, log_lock, url, host_port


class WorkerHarness:
    def __init__(self, work_dir, allow_hosts, secret=TEST_SECRET, allow_loopback=True):
        opts = types.SimpleNamespace(
            host="127.0.0.1",
            port=0,
            secret=secret,
            allow_hosts=list(allow_hosts),
            allow_loopback=allow_loopback,
            work_dir=work_dir,
            ffmpeg_bin=FFMPEG,
            ffprobe_bin=FFPROBE,
            source_header="",
            hls_idle_ttl=30.0,
            job_ttl=120.0,
            max_jobs=1,
            first_segment_timeout=20.0,
            io_timeout_seconds=15,
        )
        self.server, self.manager = worker.build_server(opts)
        self.thread = threading.Thread(
            target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self.thread.start()
        self.base = "http://127.0.0.1:%d" % self.server.server_address[1]

    def call(self, method, path, body=None, secret=TEST_SECRET, headers=None, timeout=30):
        hdrs = dict(headers or {})
        if secret is not None:
            hdrs.setdefault("X-LWT-Internal-Secret", secret)
        return http_call(self.base, method, path, body=body, headers=hdrs, timeout=timeout)

    def close(self):
        try:
            self.server.shutdown()
            self.manager.shutdown()
            self.server.server_close()
        except Exception:
            pass


@unittest.skipUnless(FFMPEG and FFPROBE, "ffmpeg/ffprobe required for real behavior tests")
class RemoteTranscodeWorkerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="rt-worker-tests-"))
        cls.short_media = cls.tmp / "short.mp4"
        cls.long_media = cls.tmp / "long.mp4"
        try:
            cls._make_media(cls.short_media, duration=6, size="640x360")
            cls._make_media(cls.long_media, duration=45, size="640x360")
        except Exception as e:  # pragma: no cover - environment dependent
            shutil.rmtree(cls.tmp, ignore_errors=True)
            raise unittest.SkipTest("ffmpeg cannot generate libx264/aac test media: %s" % e)
        cls.pool = []
        cls.short_srv, cls.short_log, cls.short_lock, cls.short_url, cls.short_host = \
            make_source_server(cls.short_media)
        cls.long_srv, cls.long_log, cls.long_lock, cls.long_url, cls.long_host = \
            make_source_server(cls.long_media)
        cls.pool.extend([cls.short_srv, cls.long_srv])

    @classmethod
    def tearDownClass(cls):
        for srv in cls.pool:
            try:
                srv.shutdown()
                srv.server_close()
            except Exception:
                pass
        shutil.rmtree(cls.tmp, ignore_errors=True)

    @staticmethod
    def _make_media(path, duration, size):
        cmd = [
            FFMPEG, "-hide_banner", "-y", "-loglevel", "error",
            "-f", "lavfi", "-i", "testsrc2=size=%s:rate=30:duration=%d" % (size, duration),
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=%d" % duration,
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "30",
            "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", str(path),
        ]
        p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=90)
        if p.returncode != 0 or not path.is_file() or path.stat().st_size == 0:
            raise RuntimeError(p.stderr.decode("utf-8", "replace")[-400:])

    def _harness(self, host_port):
        work = Path(tempfile.mkdtemp(prefix="rt-work-", dir=str(self.tmp)))
        h = WorkerHarness(str(work), [host_port])
        return h

    @staticmethod
    def _wait_for(fn, timeout=20.0, interval=0.1, desc="condition"):
        deadline = time.time() + timeout
        last = None
        while time.time() < deadline:
            last = fn()
            if last:
                return last
            time.sleep(interval)
        raise AssertionError("timeout waiting for %s (last=%r)" % (desc, last))

    def _create_worker(self, host_port):
        h = self._harness(host_port)
        self.addCleanup(h.close)
        return h

    # ------------------------------------------------------------------ auth
    def test_auth_and_source_validation(self):
        h = self._create_worker(self.short_host)
        # /health is unauthenticated
        r = http_call(h.base, "GET", "/health")
        self.assertEqual(r.status, 200)
        body = r.json()
        self.assertTrue(body["ok"])
        self.assertEqual(body["service"], "remote-transcode")
        self.assertEqual(body["protocolVersion"], 1)
        self.assertTrue(body["ffmpegAvailable"])

        # missing / wrong secret -> 401 with Bearer challenge
        r = h.call("GET", "/v1/capabilities", secret=None)
        self.assertEqual(r.status, 401)
        self.assertEqual(r.headers.get("www-authenticate"), "Bearer")
        self.assertEqual(r.json()["error"], "unauthorized")

        r = h.call("GET", "/v1/capabilities", secret="wrong-secret")
        self.assertEqual(r.status, 401)

        # three accepted secret locations
        r = h.call("GET", "/v1/capabilities")
        self.assertEqual(r.status, 200)
        caps = r.json()
        self.assertTrue(caps["ok"])
        self.assertIn("remux", caps["presets"])
        self.assertIn("mp4-h264", caps["mp4Presets"])
        self.assertIn("remux", caps["hlsPresets"])
        self.assertIn("h264", caps["encoders"])
        self.assertIn("mediaCodec", caps)

        r = h.call("GET", "/v1/capabilities", secret=None,
                   headers={"Authorization": "Bearer " + TEST_SECRET})
        self.assertEqual(r.status, 200)
        r = h.call("GET", "/v1/capabilities", secret=None,
                   headers={"X-RT-Token": TEST_SECRET})
        self.assertEqual(r.status, 200)
        # plugin mount prefix is stripped by the worker
        r = h.call("GET", "/plugins/remote-transcode/v1/capabilities")
        self.assertEqual(r.status, 200)

        # source URL hardening
        cases = [
            ("file:///etc/passwd", 403, "source_scheme_denied"),
            ("http://user:pass@127.0.0.1:1/x.mp4", 403, "source_credentials_denied"),
            ("http://127.0.0.1:1/x.mp4", 403, "source_host_denied"),
            ("not a url", 403, "source_scheme_denied"),
        ]
        for url, status, code in cases:
            r = h.call("POST", "/v1/hls/sessions", body={"source_url": url})
            self.assertEqual(r.status, status, (url, r.body))
            self.assertEqual(r.json()["error"], code, (url, r.body))

        r = h.call("POST", "/v1/hls/sessions",
                   body={"source_url": self.short_url, "preset": "no-such-preset"})
        self.assertEqual(r.status, 400)
        self.assertEqual(r.json()["error"], "invalid_preset")

        r = h.call("POST", "/v1/jobs",
                   body={"source_url": self.short_url, "preset": "remux"})
        self.assertEqual(r.status, 400)
        self.assertEqual(r.json()["error"], "invalid_preset")

        # malformed JSON body
        conn = http.client.HTTPConnection(urlsplit(h.base).hostname,
                                          urlsplit(h.base).port, timeout=10)
        conn.request("POST", "/v1/hls/sessions", body=b"{not-json",
                     headers={"X-LWT-Internal-Secret": TEST_SECRET,
                              "Content-Type": "application/json"})
        resp = conn.getresponse()
        self.assertEqual(resp.status, 400)
        self.assertEqual(json.loads(resp.read())["error"], "invalid_json")
        conn.close()

    # --------------------------------------------------------------- HLS test
    def _wait_hls_ready(self, h, sid, timeout=25.0):
        def poll():
            r = h.call("GET", "/v1/hls/sessions/%s" % sid)
            self.assertEqual(r.status, 200, r.body)
            sess = r.json()["session"]
            if sess["state"] == "failed":
                self.fail("HLS session failed: %r" % (sess,))
            return sess if sess["state"] == "ready" else None
        return self._wait_for(poll, timeout=timeout, desc="HLS ready %s" % sid)

    def _wait_playlist_segments(self, h, sid, min_segments=1, timeout=20.0):
        def poll():
            r = h.call("GET", "/v1/hls/sessions/%s/playlist.m3u8" % sid)
            if r.status != 200:
                return None
            text = r.body.decode("utf-8", "replace")
            segs = SEG_URI_RE.findall(text)
            if len(segs) >= min_segments:
                return text, segs
            return None
        return self._wait_for(poll, timeout=timeout,
                              desc="HLS playlist with %d segments" % min_segments)

    def test_shared_hls_rejections(self):
        h = self._create_worker(self.long_host)
        cases = json.loads(Path(__file__).with_name("hls-rejections.json").read_text())
        for case in cases:
            with self.subTest(case=case):
                r = h.call("POST", "/v1/hls/sessions", body={
                    "source_url": self.long_url, **case["request"]})
                self.assertEqual(r.status, case["python"])

    def test_hls_multisegment_and_seek(self):
        h = self._create_worker(self.long_host)
        with self.long_lock:
            self.long_log.clear()

        r = h.call("POST", "/v1/hls/sessions", body={
            "source_url": self.long_url,
            "preset": "remux",
            "segment_seconds": 2,
        })
        self.assertEqual(r.status, 201, r.body)
        s1 = r.json()["session"]
        sid1 = s1["id"]
        self.assertEqual(s1["preset"], "remux")
        self.assertEqual(s1["segmentSeconds"], 2)
        self.assertEqual(s1["playlistUrl"], "/v1/hls/sessions/%s/playlist.m3u8" % sid1)
        self.assertIn(s1["state"], ("preparing", "ready"))

        s1 = self._wait_hls_ready(h, sid1)
        self.assertEqual(s1["encoder"], "copy")
        self.assertFalse(s1["error"])
        self.assertGreater(s1["expiresInSeconds"], 0)

        # Wait for multiple segments (45s source / 2s segments => >= 2 segments)
        text, segs = self._wait_playlist_segments(h, sid1, min_segments=2)
        self.assertIn("#EXTM3U", text)
        self.assertIn("segments/seg_00000.ts", segs)
        self.assertGreaterEqual(len(set(segs)), 2)

        first_seg1 = h.call("GET", "/v1/hls/sessions/%s/%s" % (sid1, segs[0]))
        self.assertEqual(first_seg1.status, 200)
        self.assertEqual(first_seg1.headers.get("content-type"), "video/mp2t")
        self.assertGreater(len(first_seg1.body), 188)
        self.assertEqual(first_seg1.body[0], 0x47)  # MPEG-TS sync byte

        second_seg1 = h.call("GET", "/v1/hls/sessions/%s/%s" % (sid1, segs[1]))
        self.assertEqual(second_seg1.status, 200)
        self.assertEqual(second_seg1.body[0], 0x47)

        # Path traversal / invalid segment names are rejected
        r = h.call("GET", "/v1/hls/sessions/%s/segments/../index.m3u8" % sid1)
        self.assertIn(r.status, (400, 404))
        r = h.call("GET", "/v1/hls/sessions/%s/segments/evil.ts" % sid1)
        self.assertEqual(r.status, 400)
        self.assertEqual(r.json()["error"], "invalid_segment")

        # Seek past FFmpeg read-ahead and count only requests after replacement.
        with self.long_lock:
            self.long_log.clear()
        # Seek: rebuild session at 30.0s with replace=<old>, old session disappears
        r = h.call("POST", "/v1/hls/sessions", body={
            "source_url": self.long_url,
            "preset": "remux",
            "start": 30.0,
            "segment_seconds": 2,
            "replace": sid1,
        })
        self.assertEqual(r.status, 201, r.body)
        s2 = r.json()["session"]
        sid2 = s2["id"]
        self.assertNotEqual(sid2, sid1)
        self.assertEqual(s2["start"], 30.0)
        self.assertEqual(s2["state"], "preparing")

        s2 = self._wait_hls_ready(h, sid2)
        self.assertEqual(s2["state"], "ready")
        r = h.call("GET", "/v1/hls/sessions/%s" % sid1)
        self.assertEqual(r.status, 404)
        self.assertEqual(r.json()["error"], "session_not_found")
        r = h.call("GET", "/v1/hls/sessions/%s/playlist.m3u8" % sid1)
        self.assertEqual(r.status, 404)

        text2, segs2 = self._wait_playlist_segments(h, sid2, min_segments=1)
        self.assertIn("#EXTM3U", text2)
        first_seg2 = h.call("GET", "/v1/hls/sessions/%s/%s" % (sid2, segs2[0]))
        self.assertEqual(first_seg2.status, 200)
        self.assertEqual(first_seg2.body[0], 0x47)
        # Seek output differs from the beginning of the source playback
        self.assertNotEqual(first_seg2.body, first_seg1.body)

        with self.long_lock:
            ranges = [e["range"] for e in self.long_log if e["range"]]
        self.assertTrue(ranges, "FFmpeg should read the source via HTTP Range requests")
        nonzero = False
        for rng in ranges:
            m = re.match(r"bytes=(\d+)-", rng or "")
            if m and int(m.group(1)) > 0:
                nonzero = True
                break
        self.assertTrue(nonzero, "expected a non-zero Range seek request, got %r" % (ranges,))

        # List shows only the current session
        r = h.call("GET", "/v1/hls/sessions")
        self.assertEqual(r.status, 200)
        sessions = r.json()["sessions"]
        self.assertEqual([x["id"] for x in sessions], [sid2])

    # ------------------------------------------------------ single-session rule
    def test_single_session_preemption(self):
        h = self._create_worker(self.short_host)
        r = h.call("POST", "/v1/hls/sessions", body={
            "source_url": self.short_url, "preset": "remux", "segment_seconds": 2})
        self.assertEqual(r.status, 201, r.body)
        sid_a = r.json()["session"]["id"]
        self._wait_hls_ready(h, sid_a)
        sess_a = h.manager.sessions.get(sid_a)
        self.assertIsNotNone(sess_a)
        proc_a = sess_a.proc
        self.assertIsNotNone(proc_a)

        # Creating a second session preempts the first without replace
        r = h.call("POST", "/v1/hls/session", body={
            "source_url": self.short_url, "preset": "remux", "start": 1.0})
        self.assertEqual(r.status, 201, r.body)
        sid_b = r.json()["session"]["id"]
        self.assertNotEqual(sid_a, sid_b)
        self._wait_hls_ready(h, sid_b)

        self._wait_for(lambda: proc_a.poll() is not None, timeout=5.0,
                       desc="old HLS ffmpeg exit")
        self.assertNotIn(sid_a, h.manager.sessions)
        self.assertIn(sid_b, h.manager.sessions)
        r = h.call("GET", "/v1/hls/sessions/%s/playlist.m3u8" % sid_a)
        self.assertEqual(r.status, 404)
        r = h.call("GET", "/v1/hls/sessions")
        self.assertEqual(len(r.json()["sessions"]), 1)
        self.assertEqual(r.json()["sessions"][0]["id"], sid_b)

        # Explicit DELETE also stops the ffmpeg process and removes the session
        sess_b = h.manager.sessions.get(sid_b)
        proc_b = sess_b.proc
        r = h.call("DELETE", "/v1/hls/sessions/%s" % sid_b)
        self.assertEqual(r.status, 200, r.body)
        self.assertTrue(r.json()["ok"])
        self._wait_for(lambda: proc_b.poll() is not None, timeout=5.0,
                       desc="deleted HLS ffmpeg exit")
        r = h.call("GET", "/v1/hls/sessions/%s" % sid_b)
        self.assertEqual(r.status, 404)

    # -------------------------------------------------------------- MP4 job
    def _wait_job(self, h, jid, states, timeout=40.0):
        def poll():
            r = h.call("GET", "/v1/jobs/%s" % jid)
            self.assertEqual(r.status, 200, r.body)
            job = r.json()["job"]
            if job["state"] in states:
                return job
            return None
        return self._wait_for(poll, timeout=timeout, desc="job %s in %s" % (jid, states))

    def test_mp4_job_progress_download_and_range(self):
        h = self._create_worker(self.short_host)
        r = h.call("POST", "/v1/jobs", body={
            "source_url": self.short_url,
            "preset": "mp4-h264",
            "prefer_hw": False,
        })
        self.assertEqual(r.status, 202, r.body)
        job = r.json()["job"]
        jid = job["id"]
        self.assertIn(job["state"], ("queued", "running"))
        self.assertEqual(job["preset"], "mp4-h264")

        done = self._wait_job(h, jid, ("completed", "failed"), timeout=45.0)
        self.assertEqual(done["state"], "completed", done)
        self.assertEqual(done["encoder"], "libx264")
        self.assertAlmostEqual(done["progress"], 1.0, places=3)
        self.assertGreater(done["durationMs"], 0)
        self.assertGreater(done["processedBytes"], 0)
        self.assertEqual(done["downloadUrl"], "/v1/jobs/%s/download" % jid)
        self.assertFalse(done["error"])

        # full download + MP4/ffprobe verification
        r = h.call("GET", "/v1/jobs/%s/download" % jid, timeout=30)
        self.assertEqual(r.status, 200, r.body[:200])
        self.assertEqual(r.headers.get("content-type"), "video/mp4")
        self.assertEqual(r.headers.get("accept-ranges"), "bytes")
        full = r.body
        self.assertGreater(len(full), 1024)
        self.assertEqual(full[4:8], b"ftyp")  # faststart moov/mdat mp4
        out_file = self.tmp / ("job_%s.mp4" % jid)
        out_file.write_bytes(full)
        probe = subprocess.run(
            [FFPROBE, "-v", "error", "-show_entries", "stream=codec_type,codec_name",
             "-of", "json", str(out_file)],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=20)
        self.assertEqual(probe.returncode, 0, probe.stderr)
        streams = json.loads(probe.stdout.decode())["streams"]
        v_codecs = [s.get("codec_name") for s in streams if s.get("codec_type") == "video"]
        a_codecs = [s.get("codec_name") for s in streams if s.get("codec_type") == "audio"]
        self.assertEqual(v_codecs, ["h264"])
        self.assertIn("aac", a_codecs)

        # Range request
        r = h.call("GET", "/v1/jobs/%s/download" % jid, headers={"Range": "bytes=0-99"})
        self.assertEqual(r.status, 206)
        self.assertEqual(r.headers.get("content-range"),
                         "bytes 0-99/%d" % len(full))
        self.assertEqual(r.body, full[:100])

        # suffix range
        r = h.call("GET", "/v1/jobs/%s/download" % jid, headers={"Range": "bytes=-64"})
        self.assertEqual(r.status, 206)
        self.assertEqual(r.body, full[-64:])

        # unsatisfiable range
        r = h.call("GET", "/v1/jobs/%s/download" % jid,
                   headers={"Range": "bytes=%d-" % (len(full) + 100)})
        self.assertEqual(r.status, 416)
        self.assertEqual(r.headers.get("content-range"), "bytes */%d" % len(full))

        # HEAD
        r = h.call("HEAD", "/v1/jobs/%s/download" % jid)
        self.assertEqual(r.status, 200)
        self.assertEqual(r.headers.get("content-length"), str(len(full)))
        self.assertEqual(r.body, b"")

        # mp4-remux preset produces a playable MP4 without re-encoding
        r = h.call("POST", "/v1/jobs", body={
            "source_url": self.short_url, "preset": "mp4-remux"})
        self.assertEqual(r.status, 202, r.body)
        jid2 = r.json()["job"]["id"]
        done2 = self._wait_job(h, jid2, ("completed", "failed"), timeout=30.0)
        self.assertEqual(done2["state"], "completed", done2)
        self.assertEqual(done2["encoder"], "copy")
        r = h.call("GET", "/v1/jobs/%s/download" % jid2)
        self.assertEqual(r.status, 200)
        self.assertEqual(r.body[4:8], b"ftyp")

        # delete job -> 404
        r = h.call("DELETE", "/v1/jobs/%s" % jid)
        self.assertEqual(r.status, 200)
        self.assertEqual(h.call("GET", "/v1/jobs/%s" % jid).status, 404)
        self.assertEqual(h.call("GET", "/v1/jobs/%s/download" % jid).status, 404)

    # ------------------------------------------------------------- cancel job
    def test_mp4_job_cancel_stops_ffmpeg(self):
        h = self._create_worker(self.long_host)
        r = h.call("POST", "/v1/jobs", body={
            "source_url": self.long_url,
            "preset": "mp4-h264",
            "prefer_hw": False,
        })
        self.assertEqual(r.status, 202, r.body)
        jid = r.json()["job"]["id"]

        def running_with_proc():
            job = h.manager.jobs.get(jid)
            if job is not None and job.state == "running" and job.proc is not None:
                return job
            return None

        job = self._wait_for(running_with_proc, timeout=10.0, interval=0.02,
                             desc="running job with ffmpeg proc")
        proc = job.proc
        self.assertIsNone(proc.poll())

        r = h.call("POST", "/v1/jobs/%s/cancel" % jid)
        self.assertEqual(r.status, 200, r.body)
        self.assertIn(r.json()["job"]["state"], ("cancelling", "cancelled"))

        final = self._wait_job(h, jid, ("cancelled", "completed", "failed"), timeout=15.0)
        self.assertEqual(final["state"], "cancelled", final)
        self._wait_for(lambda: proc.poll() is not None, timeout=5.0,
                       desc="cancelled ffmpeg exit")
        # partial output must not be downloadable and temp dir is cleaned
        r = h.call("GET", "/v1/jobs/%s/download" % jid)
        self.assertIn(r.status, (404, 409))
        if r.status == 409:
            self.assertEqual(r.json()["error"], "job_not_ready")
        self._wait_for(lambda: not os.path.isdir(job.dir), timeout=5.0,
                       desc="cancelled job dir cleanup")

        # queue slot is released: a new job is accepted afterwards
        r = h.call("POST", "/v1/jobs", body={
            "source_url": self.long_url, "preset": "mp4-remux"})
        self.assertEqual(r.status, 202, r.body)
        jid2 = r.json()["job"]["id"]
        self.assertNotEqual(jid2, jid)
        done = self._wait_job(h, jid2, ("completed", "failed"), timeout=20.0)
        self.assertEqual(done["state"], "completed", done)


class StartupRecoveryTests(unittest.TestCase):
    def setUp(self):
        from unittest.mock import patch
        self.patch = patch
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.manager = worker.Manager(worker.parse_args(["--work-dir", tmp.name]))
        self.addCleanup(self.manager.shutdown)
        self.sess = worker.HlsSession("audit", tmp.name + "/hls/audit", "http://example.com/video", "smooth", 0, 4)
        os.makedirs(self.sess.dir)
        self.sess.shape = ("vp9", (3840, 2160, "60/1"), "smooth")
        self.sess.decoder = "vp9_mediacodec"

    def test_first_command_uses_reported_decoder_and_microseconds(self):
        cmd = self.manager._hls_cmd(self.sess, "libx264", "aac")
        self.assertEqual(cmd[cmd.index("-c:v")+1], self.sess.decoder)
        self.assertLess(cmd.index(self.sess.decoder), cmd.index("-i"))
        self.assertEqual(int(cmd[cmd.index("-rw_timeout")+1]), self.manager.opts.io_timeout_seconds * 1000000)

    def test_progress_does_not_expose_source(self):
        import io
        stats = {"start": time.monotonic()}
        self.manager._drain(io.BytesIO(b"frame=5\nspeed=1.2x\n"), stats, False)
        self.manager._drain(io.BytesIO(b"HTTP error ?ticket=example\n"), stats, True)
        self.assertEqual(stats["frame"], 5)
        self.assertEqual(stats["errorClass"], "http")
        self.assertNotIn("ticket", str(stats))

    def test_stalled_process_reaped_and_cooldown_skips_only_failed_pair(self):
        import sys
        spawn = worker._spawn
        pair = (self.sess.decoder, "libx264")
        plans = [pair, ("", "libx264")]
        procs = []

        def launch(cmd, cwd, **kwargs):
            script = "import time; time.sleep(30)" if not procs else (
                "open('seg_00000.ts','wb').write(b'x');open('index.m3u8','w').write('seg_00000.ts')")
            proc = spawn([sys.executable, "-c", script], cwd, **kwargs)
            procs.append(proc)
            return proc

        def advance(delay):
            self.sess.progress["last"] -= 7 if len(procs) == 1 else 0
            time.sleep(.05)

        with self.patch.object(worker, "_spawn", launch), self.patch.object(self.sess.cancelled, "wait", advance):
            self.manager._watch_hls(self.sess, plans, "aac")
        self.assertEqual(self.sess.attempts[0]["reason"], "no_progress")
        self.assertTrue(all(p.poll() is not None for p in procs))
        self.assertEqual(self.manager._hls_snapshot(self.sess)["state"], "ready")
        self.assertIn((self.sess.shape, pair), self.manager.cooldown)
        self.sess.decoder = pair[0]
        with self.patch.object(threading, "Thread") as thread:
            self.manager._start_hls(self.sess, "h264_mediacodec", "aac", "hw")
            selected = thread.call_args.kwargs["args"][1]
            self.assertNotIn(pair, selected)
            self.assertIn(("", "h264_mediacodec"), selected)

    def test_cancelled_session_cannot_restart(self):
        self.sess.cancelled.set()
        with self.patch.object(worker, "_spawn") as spawn:
            self.manager._watch_hls(self.sess, [("", "libx264")], "aac")
            spawn.assert_not_called()
        self.assertFalse(self.manager.cooldown)


class DirectPlaybackTicketTests(unittest.TestCase):
    def test_ticket_issue_verify_and_scope(self):
        secret = "test-secret-0123456789"
        sid = "abcdef1234567890"
        ticket, exp = worker.issue_playback_ticket(secret, sid, ttl_sec=300)
        self.assertGreater(exp, int(time.time()))
        self.assertTrue(worker.verify_playback_ticket(secret, ticket, sid))
        # Wrong session id rejected
        self.assertFalse(worker.verify_playback_ticket(secret, ticket, "0000000000000000"))
        # Wrong secret rejected
        self.assertFalse(worker.verify_playback_ticket("wrong-secret", ticket, sid))
        # Tampered ticket rejected
        self.assertFalse(worker.verify_playback_ticket(secret, ticket + "x", sid))
        # Empty / malformed rejected
        self.assertFalse(worker.verify_playback_ticket(secret, "", sid))
        self.assertFalse(worker.verify_playback_ticket(secret, "no-dot-ticket", sid))

    def test_m3u8_rewrite_appends_ticket(self):
        raw = b'#EXTM3U\n#EXT-X-MAP:URI="segments/init.mp4"\n#EXTINF:1.0,\nsegments/seg_00000.m4s\n#EXTINF:4.0,\nsegments/seg_00001.m4s\n'
        rewritten = worker._rewrite_m3u8_with_ticket(raw, "abc.def").decode("utf-8")
        self.assertIn('URI="segments/init.mp4?pt=abc.def"', rewritten)
        self.assertIn("segments/seg_00000.m4s?pt=abc.def", rewritten)
        self.assertIn("segments/seg_00001.m4s?pt=abc.def", rewritten)

    def test_compute_video_target_original_and_clamping(self):
        preset = worker.PRESETS["hd"]
        # Original 4K: width/height None (no downscale), high tier
        w, h, br, _ = worker.compute_video_target({"video_height": 2160, "bit_rate": 18000000}, preset, "original", "high")
        self.assertIsNone(w)
        self.assertIsNone(h)
        self.assertEqual(br, "16000k")
        # Low-bitrate source clamping: 1080p @ 1500kbps should not inflate to 5000k
        w2, h2, br2, _ = worker.compute_video_target({"video_height": 1080, "bit_rate": 1500000}, preset, "1080p", "balanced")
        self.assertEqual((w2, h2), (1920, 1080))
        self.assertEqual(br2, "1725k")

    def test_ramp_segment_times_and_two_stage_merge(self):
        times = worker.build_ramp_segment_times(4, 60)
        self.assertTrue(times.startswith("1,3,7,11,15,19"))
        self.assertTrue(times.endswith(",63"))
        s1 = '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:1\n#EXT-X-MAP:URI="segments/init.mp4"\n#EXTINF:1.0,\nsegments/seg_00000.m4s\n#EXT-X-ENDLIST\n'
        s2 = '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:4\n#EXT-X-MAP:URI="segments/init.mp4"\n#EXTINF:4.0,\nsegments/seg_00000.m4s\n#EXT-X-ENDLIST\n'
        merged = worker.merge_two_stage_m3u8(s1, s2)
        self.assertIn('URI="segments/s1_init.mp4"', merged)
        self.assertIn("segments/s1_seg_00000.m4s", merged)
        self.assertIn("#EXT-X-DISCONTINUITY", merged)
        self.assertIn('URI="segments/s2_init.mp4"', merged)
        self.assertIn("segments/s2_seg_00000.m4s", merged)
        self.assertIn("#EXT-X-ENDLIST", merged)


if __name__ == "__main__":
    unittest.main(verbosity=2)
