#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
pfd70 <-> S8 真机端到端 H.264 (h264_mediacodec) vs H.265 (hevc_mediacodec) + fMP4 直连链路追踪 A/B 验收脚本。
"""
import json
import os
import re
import subprocess
import tempfile
import time
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def load_env(path):
    env = {}
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip().strip("'\"")
    return env


def api_json(url, method="GET", body=None, headers=None):
    data = json.dumps(body).encode() if body is not None else None
    hdrs = dict(headers or {})
    if data is not None:
        hdrs["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    t0 = time.perf_counter()
    with urllib.request.urlopen(req, timeout=45) as resp:
        raw = resp.read()
        ms = (time.perf_counter() - t0) * 1000.0
        return resp.status, json.loads(raw), ms


def fetch_bytes(url, headers=None):
    req = urllib.request.Request(url, headers=dict(headers or {}))
    t0 = time.perf_counter()
    with urllib.request.urlopen(req, timeout=20) as resp:
        raw = resp.read()
        ms = (time.perf_counter() - t0) * 1000.0
        return resp.status, raw, ms


def main():
    sample_path = "/tmp/lwt-s8-hevc-ab-1080p.mp4"
    subprocess.run([
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=30:duration=12",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=12",
        "-c:v", "mpeg4", "-q:v", "4", "-c:a", "aac", "-b:a", "128k",
        "-movflags", "+faststart", sample_path,
    ], check=True)

    env = load_env(os.path.join(ROOT, "env", ".env.prodfordev.70"))
    base = env.get("WEB_BASE_URL", "").rstrip("/")
    if not base:
        raise SystemExit("Missing WEB_BASE_URL in env/.env.prodfordev.70")
    _, lj, _ = api_json(base + "/api/Auth/Login", "POST", {
        "username": env.get("WEB_ADMIN_USERNAME", "admin"),
        "password": env.get("WEB_ADMIN_PASSWORD", ""),
    })
    tok = lj.get("token") or lj.get("accessToken") or (lj.get("data") or {}).get("token")
    auth_hdr = {"Authorization": "Bearer " + tok}

    def run_codec(vcodec):
        q = urllib.parse.urlencode({
            "path": sample_path, "target": "container", "start": 0, "profile": "hd",
            "allowRemux": "true", "allowTranscode": "true",
            "resolutionCap": "1080p", "bitrateTier": "balanced",
            "segmentStrategy": "fast_start", "container": "fmp4",
            "videoCodec": vcodec, "hardwarePolicy": "auto", "throttleAheadSec": 60,
        })
        st, sess, session_ms = api_json(f"{base}/api/Files/Hls/Session?{q}", headers=auth_hdr)
        assert st == 200, f"{vcodec} failed: {st} {sess}"
        sid = sess["sessionId"]
        direct_url = sess.get("directPlaylistUrl") or ""
        assert direct_url, f"expected directPlaylistUrl, got {sess}"

        time.sleep(0.8)
        origin_hdr = {"Origin": base}
        _, pl_raw, pl_ms = fetch_bytes(direct_url, headers=origin_hdr)
        pl_text = pl_raw.decode("utf-8", errors="ignore")
        base_dir = direct_url.rsplit("/", 1)[0] + "/"

        m_map = re.search(r'#EXT-X-MAP:URI="([^"]+)"', pl_text)
        assert m_map, f"no EXT-X-MAP in fmp4 playlist:\n{pl_text}"
        _, init_bytes, init_ms = fetch_bytes(urllib.parse.urljoin(base_dir, m_map.group(1)), headers=origin_hdr)
        segs = [ln.strip() for ln in pl_text.splitlines() if ln.strip() and not ln.strip().startswith("#")]
        assert segs, f"no segments in playlist:\n{pl_text}"
        _, seg0, seg0_ms = fetch_bytes(urllib.parse.urljoin(base_dir, segs[0]), headers=origin_hdr)

        with tempfile.NamedTemporaryFile(suffix=".mp4", delete=False) as tf:
            tf.write(init_bytes + seg0)
            tp = tf.name
        try:
            pout = subprocess.check_output([
                "ffprobe", "-v", "error", "-select_streams", "v:0",
                "-show_entries", "stream=codec_name,codec_tag_string,width,height", "-of", "json", tp,
            ], stderr=subprocess.DEVNULL)
            st0 = (json.loads(pout).get("streams") or [{}])[0]
        finally:
            os.remove(tp)

        try:
            api_json(f"{base}/api/Files/Hls/Session?session={sid}", method="DELETE", headers=auth_hdr)
        except Exception:
            pass

        return {
            "requestedCodec": vcodec,
            "requestId": sess.get("requestId", ""),
            "playbackRoute": sess.get("playbackRoute", ""),
            "message": sess.get("message", ""),
            "sessionReadyMs": round(session_ms, 1),
            "playlistDirectMs": round(pl_ms, 1),
            "initDirectMs": round(init_ms, 1),
            "firstSegDirectMs": round(seg0_ms, 1),
            "initBytes": len(init_bytes),
            "firstSegBytes": len(seg0),
            "actualCodec": st0.get("codec_name", ""),
            "codecTag": st0.get("codec_tag_string", ""),
            "actualResolution": f"{st0.get('width', 0)}x{st0.get('height', 0)}",
            "timings": sess.get("timings"),
        }

    try:
        a = run_codec("h264")
        b = run_codec("hevc")
        print(json.dumps({"A_h264_mediacodec": a, "B_hevc_mediacodec": b}, indent=2, ensure_ascii=False))
    finally:
        if os.path.exists(sample_path):
            os.remove(sample_path)


if __name__ == "__main__":
    main()
