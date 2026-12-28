#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
多维转码配置真机 A/B 对照与链路追踪验收脚本：
1. source_probe_hint 透传 vs 远端重复 ffprobe
2. fast_start (1s+4s) vs balanced (2s) vs long_chunk (4s)
3. fmp4 (init.mp4 + .m4s) vs mpegts (.ts) 封装开销与直连票据验证
4. resolution_cap (original/1080p/720p/480p) x bitrate_tier (high/balanced/saver) 实际分辨率与体积对比
5. hardware_policy=software 强制软编验证
"""
import http.client
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "plugins", "remote-transcode"))
import worker as rt_worker  # noqa: E402


def generate_1080p_sample(out_path: str, duration_sec: int = 12):
    cmd = [
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", f"testsrc2=size=1920x1080:rate=30:duration={duration_sec}",
        "-f", "lavfi", "-i", f"sine=frequency=440:duration={duration_sec}",
        "-c:v", "libx264", "-preset", "ultrafast", "-b:v", "6000k", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", out_path,
    ]
    subprocess.run(cmd, check=True)
    return os.path.getsize(out_path)


def start_origin_server(video_path: str):
    file_size = os.path.getsize(video_path)

    class OriginHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        def log_message(self, fmt, *args): pass

        def do_GET(self):
            rng = self.headers.get("Range")
            start, end, status = 0, file_size - 1, 200
            if rng and rng.startswith("bytes="):
                a, b = (rng[6:].split(",")[0].strip().split("-", 1) + [""])[:2]
                start = int(a) if a else 0
                end = min(int(b), file_size - 1) if b else file_size - 1
                status = 206
            length = end - start + 1
            self.send_response(status)
            self.send_header("Content-Type", "video/mp4")
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(length))
            if status == 206:
                self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
            self.end_headers()
            with open(video_path, "rb") as f:
                f.seek(start)
                rem = length
                while rem > 0:
                    chunk = f.read(min(65536, rem))
                    if not chunk: break
                    try: self.wfile.write(chunk)
                    except (BrokenPipeError, ConnectionResetError): break
                    rem -= len(chunk)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), OriginHandler)
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, srv.server_address[1]


def http_req(port: int, method: str, path: str, headers=None, body=None):
    t0 = time.perf_counter()
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
    hdrs = dict(headers or {})
    payload = None
    if body is not None:
        payload = json.dumps(body).encode("utf-8")
        hdrs["Content-Type"] = "application/json"
        hdrs["Content-Length"] = str(len(payload))
    conn.request(method, path, body=payload, headers=hdrs)
    resp = conn.getresponse()
    data = resp.read()
    ms = (time.perf_counter() - t0) * 1000.0
    conn.close()
    return resp.status, data, ms


def probe_segment_res(seg_bytes: bytes, suffix: str, init_bytes: bytes = b""):
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tf:
        if init_bytes:
            tf.write(init_bytes)
        tf.write(seg_bytes)
        p = tf.name
    try:
        out = subprocess.check_output(
            ["ffprobe", "-v", "error", "-select_streams", "v:0",
             "-show_entries", "stream=width,height,codec_name", "-of", "json", p],
            stderr=subprocess.DEVNULL,
        )
        st = (json.loads(out).get("streams") or [{}])[0]
        return int(st.get("width") or 0), int(st.get("height") or 0), st.get("codec_name", "")
    finally:
        try: os.remove(p)
        except OSError: pass


def run_case(name: str, worker_port: int, origin_port: int, secret: str, params: dict, wait_sec: float = 1.2):
    trace_id = f"{name}-{uuid.uuid4().hex[:6]}"
    body = {
        "source_url": f"http://127.0.0.1:{origin_port}/video.mp4",
        "preset": params.get("preset", "hd"),
        "start": 0,
        "issue_playback_ticket": True,
        **params,
    }
    st, raw, create_ms = http_req(
        worker_port, "POST", "/v1/hls/sessions",
        headers={"X-LWT-Internal-Secret": secret, "X-Trace-Id": trace_id},
        body=body,
    )
    assert st == 201, f"{name} create failed: {st} {raw}"
    sess = json.loads(raw)["session"]
    sid = sess["id"]
    pt = sess.get("playbackTicket", "")
    t0 = time.perf_counter()
    while True:
        st, raw, _ = http_req(
            worker_port, "GET", f"/v1/hls/sessions/{sid}?wait_ready=1&timeout_ms=4000",
            headers={"X-LWT-Internal-Secret": secret},
        )
        s = json.loads(raw)["session"]
        if s["state"] == "ready":
            break
        if s["state"] == "failed":
            raise RuntimeError(f"{name} failed: {s}")
        time.sleep(0.05)
    ready_ms = (time.perf_counter() - t0) * 1000.0
    time.sleep(wait_sec)

    origin_hdr = {"Origin": f"http://127.0.0.1:{origin_port}"}
    st, pl_raw, pl_ms = http_req(worker_port, "GET", f"/v1/hls/sessions/{sid}/playlist.m3u8?pt={urllib.parse.quote(pt)}", headers=origin_hdr)
    assert st == 200, f"{name} playlist failed: {st}"
    pl_text = pl_raw.decode("utf-8", errors="ignore")

    init_bytes = b""
    m_map = re.search(r'#EXT-X-MAP:URI="([^"]+)"', pl_text)
    if m_map:
        init_uri = m_map.group(1)
        st, init_bytes, _ = http_req(worker_port, "GET", f"/v1/hls/sessions/{sid}/{init_uri}", headers=origin_hdr)
        assert st == 200 and len(init_bytes) > 100, f"{name} init.mp4 failed: {st}"

    seg_uris = [ln.strip() for ln in pl_text.splitlines() if ln.strip() and not ln.strip().startswith("#")]
    assert seg_uris, f"{name} no segments"
    first_seg_bytes = b""
    total_bytes = len(init_bytes)
    first_seg_ms = 0.0
    for idx, uri in enumerate(seg_uris[:2]):
        st, sb, sms = http_req(worker_port, "GET", f"/v1/hls/sessions/{sid}/{uri}", headers=origin_hdr)
        assert st == 200 and len(sb) > 100, f"{name} seg {uri} failed: {st}"
        if idx == 0:
            first_seg_bytes = sb
            first_seg_ms = sms
        total_bytes += len(sb)

    ext = ".m4s" if params.get("container") == "fmp4" else ".ts"
    w, h, codec = probe_segment_res(first_seg_bytes, ext, init_bytes)
    timings = s.get("timings") or {}

    http_req(worker_port, "DELETE", f"/v1/hls/sessions/{sid}", headers={"X-LWT-Internal-Secret": secret})
    return {
        "case": name,
        "traceId": trace_id,
        "encoder": s.get("encoder", ""),
        "sourceProbeMs": timings.get("sourceProbeMs", 0),
        "createMs": round(create_ms, 1),
        "readyMs": round(ready_ms, 1),
        "firstSegMs": round(first_seg_ms, 1),
        "firstSegBytes": len(first_seg_bytes),
        "initBytes": len(init_bytes),
        "segmentsInPlaylist": len(seg_uris),
        "actualResolution": f"{w}x{h}",
        "actualCodec": codec,
    }


def main():
    tmp_dir = tempfile.mkdtemp(prefix="lwt-matrix-ab-")
    try:
        video_path = os.path.join(tmp_dir, "sample_1080p.mp4")
        generate_1080p_sample(video_path, duration_sec=12)
        secret = "lwt-matrix-secret-0123456789"
        origin_srv, origin_port = start_origin_server(video_path)
        opts = rt_worker.parse_args([
            "--host", "127.0.0.1", "--port", "0",
            "--secret", secret, "--allow-host", "127.0.0.1",
            "--allow-host", f"127.0.0.1:{origin_port}",
            "--allow-loopback", "--work-dir", os.path.join(tmp_dir, "work"),
        ])
        w_srv, w_mgr = rt_worker.build_server(opts)
        worker_port = w_srv.server_address[1]
        threading.Thread(target=w_srv.serve_forever, daemon=True).start()

        hint = {"video_codec": "h264", "video_width": 1920, "video_height": 1080, "audio_codec": "aac", "bit_rate": 6000000}

        results = {
            "ab1_probe": {
                "A_remote_ffprobe": run_case("probe_remote", worker_port, origin_port, secret, {"preset": "remux", "segment_seconds": 2}),
                "B_hint_passthrough": run_case("probe_hint", worker_port, origin_port, secret, {"preset": "remux", "segment_seconds": 2, "source_probe_hint": hint}),
            },
            "ab2_segment_strategy": {
                "A_balanced_2s": run_case("seg_2s", worker_port, origin_port, secret, {"preset": "hd", "init_segment_seconds": 2, "segment_seconds": 2, "source_probe_hint": hint}),
                "B_fast_start_1s_4s": run_case("seg_1s4s", worker_port, origin_port, secret, {"preset": "hd", "init_segment_seconds": 1, "segment_seconds": 4, "source_probe_hint": hint}),
            },
            "ab3_container": {
                "A_mpegts": run_case("cnt_ts", worker_port, origin_port, secret, {"preset": "remux", "init_segment_seconds": 2, "segment_seconds": 2, "container": "mpegts", "source_probe_hint": hint}),
                "B_fmp4": run_case("cnt_fmp4", worker_port, origin_port, secret, {"preset": "remux", "init_segment_seconds": 2, "segment_seconds": 2, "container": "fmp4", "source_probe_hint": hint}),
            },
            "ab4_res_bitrate": {
                "A_original_high": run_case("res_orig_high", worker_port, origin_port, secret, {"preset": "hd", "resolution_cap": "original", "bitrate_tier": "high", "init_segment_seconds": 2, "segment_seconds": 2, "source_probe_hint": hint}),
                "B_720p_balanced": run_case("res_720p_bal", worker_port, origin_port, secret, {"preset": "hd", "resolution_cap": "720p", "bitrate_tier": "balanced", "init_segment_seconds": 2, "segment_seconds": 2, "source_probe_hint": hint}),
                "C_480p_saver": run_case("res_480p_sav", worker_port, origin_port, secret, {"preset": "hd", "resolution_cap": "480p", "bitrate_tier": "saver", "init_segment_seconds": 2, "segment_seconds": 2, "hardware_policy": "software", "throttle_ahead_seconds": 30, "source_probe_hint": hint}),
            },
        }
        print(json.dumps(results, indent=2, ensure_ascii=False))
        w_mgr.shutdown()
        w_srv.server_close()
        origin_srv.server_close()
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
