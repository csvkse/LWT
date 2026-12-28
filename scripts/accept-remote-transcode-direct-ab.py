#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
真机验收 + 链路追踪 + A/B 性能对照脚本（Proxy Relay vs Direct Playback）
启动真实 plugins/remote-transcode/worker.py 与真实 FFmpeg，模拟 LWT Origin + Proxy Relay，
采集端到端 Trace Span 与各跳流量/耗时，输出 A/B 性能对比报告。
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


class MetricsCollector:
    def __init__(self):
        self.lock = threading.Lock()
        self.reset()

    def reset(self):
        with self.lock:
            self.origin_requests = 0
            self.origin_out_bytes = 0
            self.proxy_requests = 0
            self.proxy_in_bytes = 0
            self.proxy_out_bytes = 0

    def add_origin(self, nbytes: int):
        with self.lock:
            self.origin_requests += 1
            self.origin_out_bytes += nbytes

    def add_proxy(self, in_bytes: int, out_bytes: int):
        with self.lock:
            self.proxy_requests += 1
            self.proxy_in_bytes += in_bytes
            self.proxy_out_bytes += out_bytes

    def snapshot(self):
        with self.lock:
            return {
                "originRequests": self.origin_requests,
                "originOutBytes": self.origin_out_bytes,
                "proxyRequests": self.proxy_requests,
                "proxyInBytes": self.proxy_in_bytes,
                "proxyOutBytes": self.proxy_out_bytes,
                "lwtTotalMediaBytes": self.origin_out_bytes + self.proxy_in_bytes + self.proxy_out_bytes,
            }


def generate_sample_video(out_path: str, duration_sec: int = 16):
    cmd = [
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", f"testsrc2=size=1280x720:rate=30:duration={duration_sec}",
        "-f", "lavfi", "-i", f"sine=frequency=440:duration={duration_sec}",
        "-c:v", "libx264", "-preset", "ultrafast", "-b:v", "2500k", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", out_path,
    ]
    subprocess.run(cmd, check=True)
    return os.path.getsize(out_path)


def start_lwt_mock_server(video_path: str, worker_port: int, secret: str, metrics: MetricsCollector):
    file_size = os.path.getsize(video_path)

    class LwtHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):
            pass

        def do_GET(self):
            parsed = urllib.parse.urlsplit(self.path)
            if parsed.path == "/api/Files/Download":
                rng = self.headers.get("Range")
                start, end = 0, file_size - 1
                status = 200
                if rng and rng.startswith("bytes="):
                    spec = rng[6:].split(",")[0].strip()
                    a, b = (spec.split("-", 1) + [""])[:2]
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
                sent = 0
                with open(video_path, "rb") as f:
                    f.seek(start)
                    rem = length
                    while rem > 0:
                        chunk = f.read(min(65536, rem))
                        if not chunk:
                            break
                        try:
                            self.wfile.write(chunk)
                            sent += len(chunk)
                        except (BrokenPipeError, ConnectionResetError):
                            break
                        rem -= len(chunk)
                metrics.add_origin(sent)
                return

            if parsed.path == "/api/Files/Hls/Stream":
                qs = urllib.parse.parse_qs(parsed.query)
                sid = (qs.get("session") or [""])[0]
                fname = (qs.get("file") or ["index.m3u8"])[0]
                worker_path = f"/v1/hls/sessions/{sid}/playlist.m3u8" if fname == "index.m3u8" else f"/v1/hls/sessions/{sid}/segments/{fname}"
                conn = http.client.HTTPConnection("127.0.0.1", worker_port, timeout=15)
                conn.request("GET", worker_path, headers={"X-LWT-Internal-Secret": secret})
                resp = conn.getresponse()
                data = resp.read()
                ctype = resp.getheader("Content-Type", "application/octet-stream")
                conn.close()
                out_data = data
                if fname == "index.m3u8":
                    lines = []
                    for line in data.decode("utf-8", errors="ignore").splitlines():
                        s = line.strip()
                        if s.startswith("segments/"):
                            seg = s.split("/", 1)[1]
                            lines.append(f"/api/Files/Hls/Stream?session={sid}&file={seg}")
                        else:
                            lines.append(line)
                    out_data = ("\n".join(lines) + "\n").encode("utf-8")
                metrics.add_proxy(len(data), len(out_data))
                self.send_response(resp.status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(out_data)))
                self.end_headers()
                self.wfile.write(out_data)
                return

            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()

    srv = ThreadingHTTPServer(("127.0.0.1", 0), LwtHandler)
    srv.daemon_threads = True
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, srv.server_address[1]


def http_req(port: int, method: str, path: str, headers=None, body=None):
    t0 = time.perf_counter()
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=20)
    hdrs = dict(headers or {})
    payload = None
    if body is not None:
        payload = json.dumps(body).encode("utf-8")
        hdrs["Content-Type"] = "application/json"
        hdrs["Content-Length"] = str(len(payload))
    conn.request(method, path, body=payload, headers=hdrs)
    resp = conn.getresponse()
    data = resp.read()
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    resp_headers = {k.lower(): v for k, v in resp.getheaders()}
    conn.close()
    return resp.status, resp_headers, data, elapsed_ms


def run_ab_round(mode: str, round_idx: int, lwt_port: int, worker_port: int, secret: str, metrics: MetricsCollector):
    trace_id = f"{mode}-r{round_idx}-{uuid.uuid4().hex[:8]}"
    metrics.reset()
    spans = []
    source_url = f"http://127.0.0.1:{lwt_port}/api/Files/Download?ticket=windowed_test"

    # Span 1: Control-plane create session
    st, _, raw, create_ms = http_req(
        worker_port, "POST", "/v1/hls/sessions",
        headers={"X-LWT-Internal-Secret": secret, "X-Trace-Id": trace_id},
        body={
            "source_url": source_url,
            "preset": "remux",
            "start": 0,
            "segment_seconds": 2,
            "issue_playback_ticket": (mode == "direct"),
        },
    )
    assert st == 201, f"create failed: {st} {raw}"
    sess = json.loads(raw)["session"]
    sid = sess["id"]
    pt = sess.get("playbackTicket", "")
    spans.append({"span": "control.create_session", "ms": round(create_ms, 2)})

    # Span 2: Wait worker ready (at least 4 segments generated for realistic playback)
    t_ready0 = time.perf_counter()
    while True:
        st, _, raw, _ = http_req(
            worker_port, "GET", f"/v1/hls/sessions/{sid}?wait_ready=1&timeout_ms=3000",
            headers={"X-LWT-Internal-Secret": secret},
        )
        s = json.loads(raw)["session"]
        if s["state"] == "ready":
            break
        if s["state"] == "failed":
            raise RuntimeError(f"session failed: {s}")
        time.sleep(0.05)
    ready_ms = (time.perf_counter() - t_ready0) * 1000.0
    spans.append({"span": "worker.first_segment_ready", "ms": round(ready_ms, 2)})
    # Give FFmpeg brief time to produce multiple segments
    time.sleep(0.5)

    # Span 3: Fetch playlist & segments
    origin_hdr = {"Origin": f"http://127.0.0.1:{lwt_port}"}
    if mode == "direct":
        pl_path = f"/v1/hls/sessions/{sid}/playlist.m3u8?pt={urllib.parse.quote(pt)}"
        st, pl_hdrs, pl_data, pl_ms = http_req(worker_port, "GET", pl_path, headers=origin_hdr)
        assert st == 200, f"direct playlist failed: {st}"
        assert pl_hdrs.get("access-control-allow-origin") == origin_hdr["Origin"], f"missing CORS: {pl_hdrs}"
    else:
        pl_path = f"/api/Files/Hls/Stream?session={sid}&file=index.m3u8"
        st, pl_hdrs, pl_data, pl_ms = http_req(lwt_port, "GET", pl_path)
        assert st == 200, f"proxy playlist failed: {st}"
    spans.append({"span": f"media.{mode}.fetch_playlist", "ms": round(pl_ms, 2)})

    pl_text = pl_data.decode("utf-8", errors="ignore")
    seg_urls = [ln.strip() for ln in pl_text.splitlines() if ln.strip() and not ln.strip().startswith("#")]
    assert len(seg_urls) >= 1, f"no segments in playlist:\n{pl_text}"

    seg_ms_list = []
    client_rx_bytes = len(pl_data)
    for seg in seg_urls[:5]:
        if mode == "direct":
            seg_path = f"/v1/hls/sessions/{sid}/{seg}"
            st, _, seg_data, s_ms = http_req(worker_port, "GET", seg_path, headers=origin_hdr)
        else:
            st, _, seg_data, s_ms = http_req(lwt_port, "GET", seg)
        assert st == 200 and len(seg_data) > 188 and seg_data[0] == 0x47, f"bad segment {seg}: {st}"
        seg_ms_list.append(s_ms)
        client_rx_bytes += len(seg_data)

    spans.append({
        "span": f"media.{mode}.fetch_segments",
        "count": len(seg_ms_list),
        "firstSegMs": round(seg_ms_list[0], 2),
        "totalSegMs": round(sum(seg_ms_list), 2),
        "avgSegMs": round(sum(seg_ms_list) / len(seg_ms_list), 2),
    })

    # Cleanup session
    http_req(worker_port, "DELETE", f"/v1/hls/sessions/{sid}", headers={"X-LWT-Internal-Secret": secret})

    m = metrics.snapshot()
    return {
        "traceId": trace_id,
        "mode": mode,
        "hops": 2 if mode == "direct" else 3,
        "clientRxBytes": client_rx_bytes,
        "playlistMs": round(pl_ms, 2),
        "firstSegmentMs": round(seg_ms_list[0], 2),
        "totalMediaFetchMs": round(pl_ms + sum(seg_ms_list), 2),
        "segmentsFetched": len(seg_ms_list),
        "metrics": m,
        "spans": spans,
    }


def run_security_checks(worker_port: int, lwt_port: int, secret: str):
    origin = f"http://127.0.0.1:{lwt_port}"
    # 1. OPTIONS CORS preflight
    st, hdrs, _, _ = http_req(worker_port, "OPTIONS", "/v1/hls/sessions/abcdef1234567890/playlist.m3u8", headers={"Origin": origin})
    assert st == 204 and hdrs.get("access-control-allow-origin") == origin, f"OPTIONS CORS failed: {st} {hdrs}"
    # 2. Tampered ticket -> 401
    st, _, _, _ = http_req(worker_port, "GET", "/v1/hls/sessions/abcdef1234567890/playlist.m3u8?pt=tampered.sig", headers={"Origin": origin})
    assert st == 401, f"tampered ticket should be 401, got {st}"
    # 3. Valid ticket cannot access control-plane /v1/capabilities -> 401
    pt, _ = rt_worker.issue_playback_ticket(secret, "abcdef1234567890", 300)
    st, _, _, _ = http_req(worker_port, "GET", f"/v1/capabilities?pt={urllib.parse.quote(pt)}")
    assert st == 401, f"ticket on control plane should be 401, got {st}"
    return True


def main():
    tmp_dir = tempfile.mkdtemp(prefix="lwt-direct-ab-")
    try:
        video_path = os.path.join(tmp_dir, "sample_720p.mp4")
        vsize = generate_sample_video(video_path, duration_sec=16)
        secret = "lwt-ab-test-secret-0123456789"
        metrics = MetricsCollector()

        # Start real worker.py on ephemeral port
        opts = rt_worker.parse_args([
            "--host", "127.0.0.1", "--port", "0",
            "--secret", secret,
            "--allow-host", "127.0.0.1",
            "--allow-loopback",
            "--work-dir", os.path.join(tmp_dir, "work"),
        ])
        w_srv, w_mgr = rt_worker.build_server(opts)
        worker_port = w_srv.server_address[1]
        threading.Thread(target=w_srv.serve_forever, daemon=True).start()

        lwt_srv, lwt_port = start_lwt_mock_server(video_path, worker_port, secret, metrics)
        # Add exact host:port to allow_hosts for CORS origin matching
        w_mgr.opts.allow_hosts.append(f"127.0.0.1:{lwt_port}")

        sec_ok = run_security_checks(worker_port, lwt_port, secret)

        rounds = 3
        results_proxy = []
        results_direct = []
        for r in range(1, rounds + 1):
            results_proxy.append(run_ab_round("proxy", r, lwt_port, worker_port, secret, metrics))
            results_direct.append(run_ab_round("direct", r, lwt_port, worker_port, secret, metrics))

        def avg(items, key):
            return round(sum(x[key] for x in items) / len(items), 2)

        def avg_m(items, key):
            return round(sum(x["metrics"][key] for x in items) / len(items))

        p_total_ms = avg(results_proxy, "totalMediaFetchMs")
        d_total_ms = avg(results_direct, "totalMediaFetchMs")
        p_lwt_bytes = avg_m(results_proxy, "lwtTotalMediaBytes")
        d_lwt_bytes = avg_m(results_direct, "lwtTotalMediaBytes")
        bw_saved_pct = round((1.0 - (d_lwt_bytes / max(1, p_lwt_bytes))) * 100.0, 1)
        latency_saved_pct = round((1.0 - (d_total_ms / max(0.01, p_total_ms))) * 100.0, 1)

        summary = {
            "sampleVideoBytes": vsize,
            "securityChecksPassed": sec_ok,
            "rounds": rounds,
            "proxyAvg": {
                "hops": 3,
                "playlistMs": avg(results_proxy, "playlistMs"),
                "firstSegmentMs": avg(results_proxy, "firstSegmentMs"),
                "totalMediaFetchMs": p_total_ms,
                "lwtOriginOutBytes": avg_m(results_proxy, "originOutBytes"),
                "lwtProxyInBytes": avg_m(results_proxy, "proxyInBytes"),
                "lwtProxyOutBytes": avg_m(results_proxy, "proxyOutBytes"),
                "lwtTotalMediaBytes": p_lwt_bytes,
            },
            "directAvg": {
                "hops": 2,
                "playlistMs": avg(results_direct, "playlistMs"),
                "firstSegmentMs": avg(results_direct, "firstSegmentMs"),
                "totalMediaFetchMs": d_total_ms,
                "lwtOriginOutBytes": avg_m(results_direct, "originOutBytes"),
                "lwtProxyInBytes": avg_m(results_direct, "proxyInBytes"),
                "lwtProxyOutBytes": avg_m(results_direct, "proxyOutBytes"),
                "lwtTotalMediaBytes": d_lwt_bytes,
            },
            "improvement": {
                "lwtMediaBandwidthSavedPct": bw_saved_pct,
                "mediaFetchLatencySavedPct": latency_saved_pct,
                "lwtProxyRequestsEliminated": avg_m(results_proxy, "proxyRequests"),
            },
            "traces": {
                "proxy": results_proxy,
                "direct": results_direct,
            },
        }
        print(json.dumps(summary, indent=2, ensure_ascii=False))
        w_mgr.shutdown()
        w_srv.server_close()
        lwt_srv.server_close()
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
