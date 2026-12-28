#!/usr/bin/env python3
"""
End-to-end real-device acceptance script for MobileTool GPU ZeroCopy node via LWT pfd70.
Closes previous test blind spots:
  1. Goes through LWT pfd70 /api/Files/Hls/Session (full POST + GET polling path, catches playbackTicket loss).
  2. Asserts route == "remote", playbackRoute == "direct", fallbackReason == "" (catches silent fallback to local CPU / 3-Hop proxy).
  3. Fetches init.mp4 + seg_00000.m4s via 2-Hop direct URL (?pt=).
  4. Runs ffprobe -count_frames on concatenated init.mp4 + seg_00000.m4s to check video decoding (catches Annex-B/avcC 0x0 failures).
"""
import json
import os
import re
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.error
import urllib.request

ENV_PATH = Path(__file__).resolve().parents[1] / "env/.env.prodfordev.70"
ADB_SERIAL = os.getenv("LWT_ADB_SERIAL", "")
DEFAULT_VIDEO = "/data/lwt/rd/r755/f/视频/AMV/「iM@S：SS 4K120fps MV」ダンス・ダンス・ダンス spy ver..mkv"


def adb_cmd(*args: str) -> list:
    return ["adb", *(["-s", ADB_SERIAL] if ADB_SERIAL else []), *args]


def get_mobiletool_pid() -> str:
    try:
        return subprocess.check_output(
            adb_cmd("shell", "pidof", "com.csvkse.mobiletool"),
            text=True, timeout=5,
        ).strip()
    except Exception:
        return ""


def load_env(path: Path) -> dict:
    env = {}
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip().strip('"').strip("'")
    return env


def main() -> int:
    video_path = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_VIDEO
    env = load_env(ENV_PATH)
    lwt_base = (os.getenv("LWT_BASE_URL") or env.get("WEB_BASE_URL") or "").rstrip("/")
    if not lwt_base:
        raise SystemExit("Missing base URL: set LWT_BASE_URL or WEB_BASE_URL in env file")

    # 1. Login to target LWT node
    login_req = urllib.request.Request(
        f"{lwt_base}/api/Auth/Login",
        data=json.dumps({"username": "admin", "password": env["WEB_ADMIN_PASSWORD"]}).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(login_req, timeout=10) as r:
        jwt = json.loads(r.read().decode())["token"]

    def lwt_get(path: str, method="GET") -> dict:
        req = urllib.request.Request(f"{lwt_base}{path}", method=method, headers={"Authorization": f"Bearer {jwt}"})
        with urllib.request.urlopen(req, timeout=45) as r:
            return json.loads(r.read().decode())

    with open(os.getenv("LWT_REMOTE_CONFIG", "/app/data/remote-transcode-config.json"), encoding="utf-8") as config:
        nodes = json.load(config)["nodes"]
    worker_url = (os.getenv("LWT_WORKER_URL") or "").rstrip("/")
    if worker_url:
        node = next((n for n in nodes if n["workerUrl"].rstrip("/") == worker_url), None)
    else:
        node_name = os.getenv("LWT_WORKER_NODE", "S8").lower()
        node = next((n for n in nodes if node_name in (n.get("name") or "").lower()), None)
        if node:
            worker_url = node["workerUrl"].rstrip("/")
    if not node or not worker_url:
        raise SystemExit("Missing remote worker: set LWT_WORKER_URL or LWT_WORKER_NODE matching a configured node")
    worker_netloc = urllib.parse.urlsplit(worker_url).netloc

    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args):
            return None

    def worker_status(path):
        req = urllib.request.Request(worker_url + path, headers={"X-LWT-Internal-Secret": node["token"]})
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=5) as response:
            return json.load(response)

    pid_before = get_mobiletool_pid()
    print(f"[0/5] MobileTool PID before test: {pid_before or '(adb unavailable)'}")

    if not pid_before or not __debug__:
        raise RuntimeError("Require live S8 PID and enabled Python assertions")

    if worker_status("/health")["activeSessions"]:
        raise RuntimeError("S8 is busy")
    cases = Path(__file__).resolve().parents[1] / "plugins/remote-transcode/tests/hls-rejections.json"
    for case in json.loads(cases.read_text(encoding="utf-8")):
        req = urllib.request.Request(worker_url + "/v1/hls/sessions",
            data=json.dumps({"source_url": lwt_base + "/api/Files/Download", **case["request"]}).encode(),
            headers={"X-LWT-Internal-Secret": node["token"], "Content-Type": "application/json"})
        try:
            with urllib.request.build_opener(NoRedirect()).open(req, timeout=10):
                raise AssertionError(f"Worker accepted invalid request {case}")
        except urllib.error.HTTPError as error:
            with error:
                assert error.code == case["android"], (case, error.code)
    print("Shared rejection cases passed")
    active_sid = ""

    def run_round(round_no: int, start_sec: float, container: str = "fmp4"):
        nonlocal active_sid
        qs_dict = {
            "path": video_path,
            "viewerGeneration": secrets.token_hex(16),
            "start": start_sec,
            "profile": "hd",
            "allowRemux": "true",
            "allowTranscode": "true",
            "resolutionCap": "1080p",
            "bitrateTier": "balanced",
            "videoCodec": "h264",
            "container": container,
            "segmentStrategy": "balanced",
            "trace": "1",
        }
        qs = urllib.parse.urlencode(qs_dict)
        t0 = time.perf_counter()
        sess = lwt_get(f"/api/Files/Hls/Session?{qs}")
        session_ms = round((time.perf_counter() - t0) * 1000, 1)

        active_sid = sid = sess.get("sessionId") or ""
        playback_route = sess.get("playbackRoute") or ""
        fallback_reason = sess.get("fallbackReason") or ""
        direct_url = sess.get("directPlaylistUrl") or ""

        print(f"[R{round_no} 1/4] Hls/Session ({session_ms} ms): sid={sid}, playbackRoute={playback_route}, fallbackReason={fallback_reason!r}")
        assert sid, "Missing sessionId"
        diag = lwt_get(f"/api/Files/Hls/Diagnostics?sessionId={urllib.parse.quote(sid)}")
        print(f"[R{round_no} 2/4] Diagnostics: route={diag.get('route')}, node={diag.get('node')}, targetNode={diag.get('targetNode')}, enc={diag.get('encoder')}, dec={diag.get('decoder')}, speed={(diag.get('progress') or {}).get('speed')}")
        if diag.get("fallbackReason"):
            print("Fallback:", diag["fallbackReason"])
        assert playback_route == "direct", f"Expected 2-Hop direct playback, got playbackRoute={playback_route!r}, fallbackReason={fallback_reason!r}"
        assert direct_url, "Missing directPlaylistUrl"
        assert urllib.parse.urlsplit(direct_url).netloc == worker_netloc, "Expected remote worker direct URL"
        endpoint = urllib.parse.urlsplit(direct_url).path.removesuffix("/playlist.m3u8")
        assert re.fullmatch(r"/v1/hls/sessions/[a-f0-9]{16}", endpoint), "Unexpected worker endpoint"
        worker = worker_status(endpoint)["session"]
        first_pts = worker["firstVideoPtsUs"]
        print(f"Seek target={start_sec}s, source PTS={first_pts}us, audio={worker['audioEncoder']}")
        assert worker["effectivePlan"]["start"] == start_sec
        assert 0 <= first_pts - start_sec * 1e6 <= 100000, "Seek outside tolerance"
        assert worker["playbackTicket"] == urllib.parse.parse_qs(urllib.parse.urlsplit(direct_url).query)["pt"][0]
        assert diag.get("route") == "remote", f"Expected remote route, got {diag.get('route')!r}"
        assert not diag.get("fallbackReason"), f"Unexpected fallbackReason: {diag.get('fallbackReason')!r}"
        assert diag.get("targetNode"), "Missing targetNode in diagnostics"
        assert diag.get("filePath"), "Missing filePath in diagnostics"

        t1 = time.perf_counter()
        m3u8 = urllib.request.urlopen(direct_url, timeout=10).read().decode()
        m3u8_ms = round((time.perf_counter() - t1) * 1000, 1)
        def fetch_segment(uri):
            url = urllib.parse.urljoin(direct_url, uri)
            assert url.startswith(worker_url + "/"), "Unexpected segment origin"
            with urllib.request.build_opener(NoRedirect()).open(url, timeout=10) as response:
                return response.read()

        segs = [line.strip() for line in m3u8.splitlines() if line.strip() and not line.startswith("#")]
        assert len(segs) >= 1, "Playlist contains no media segments"

        if container == "mpegts":
            assert "#EXT-X-MAP" not in m3u8, "MPEG-TS playlist must not contain EXT-X-MAP"
            assert ".ts" in segs[0], f"Expected .ts segment for mpegts, got {segs[0]}"
            seg0_bytes = fetch_segment(segs[0])
            print(f"[R{round_no} 3/4] 2-Hop Direct Fetch (mpegts): m3u8={m3u8_ms} ms, seg0={len(seg0_bytes)} B")
            assert len(seg0_bytes) > 8192 and len(seg0_bytes) % 188 == 0 and seg0_bytes[0] == 0x47, "Invalid MPEG-TS segment"
            probe_suffix = ".ts"
            probe_payload = seg0_bytes
        else:
            init = re.search(r'^#EXT-X-MAP:URI="([^"]+)"', m3u8, re.M)
            assert init, "Missing initialization map"
            init_bytes = fetch_segment(init.group(1))
            seg0_bytes = fetch_segment(segs[0])
            print(f"[R{round_no} 3/4] 2-Hop Direct Fetch (fmp4): m3u8={m3u8_ms} ms, init={len(init_bytes)} B, seg0={len(seg0_bytes)} B")
            assert len(init_bytes) > 100 and len(seg0_bytes) > 8192, "Init or first segment unexpectedly small"
            probe_suffix = ".mp4"
            probe_payload = init_bytes + seg0_bytes

        with tempfile.NamedTemporaryFile(suffix=probe_suffix, delete=True) as tf:
            tf.write(probe_payload)
            tf.flush()
            probe_out = subprocess.check_output(
                [
                    "ffprobe", "-v", "error",
                    "-show_entries", "stream=codec_name,width,height,pix_fmt,nb_read_frames",
                    "-count_frames", "-of", "json", tf.name,
                ],
                text=True,
            )
        streams = json.loads(probe_out).get("streams") or []
        assert streams, "ffprobe failed to decode any video stream from init.mp4 + seg0.m4s"
        if video_path == DEFAULT_VIDEO:
            assert any(s.get("codec_name") == "aac" and int(s.get("nb_read_frames", 0)) > 0 for s in streams), "No decoded AAC audio"
        st = next(s for s in streams if s.get("codec_name") == "h264")
        frames = int(st.get("nb_read_frames") or 0)
        print(f"[R{round_no} 4/4] Video Decode Check (ffprobe): codec={st.get('codec_name')}, {st.get('width')}x{st.get('height')}, pix_fmt={st.get('pix_fmt')}, frames={frames}")
        assert st.get("codec_name") == "h264", f"Unexpected codec: {st.get('codec_name')}"
        assert int(st.get("width") or 0) > 0 and int(st.get("height") or 0) > 0, "Invalid decoded resolution (0x0)"
        assert frames > 0, "Zero frames decoded"

    container_mode = os.environ.get("LWT_CONTAINER", "fmp4").strip().lower()
    containers = ["fmp4", "mpegts"] if container_mode == "both" else [container_mode]
    rounds = int(os.environ.get("LWT_ROUNDS", "2"))
    if not 2 <= rounds <= 100:
        raise ValueError("LWT_ROUNDS must be 2..100")
    for number in range(1, rounds + 1):
        start = (0, 5, 37.5, 120)[(number - 1) % 4]
        container = containers[(number - 1) % len(containers)]
        if worker_status("/health")["activeSessions"]:
            raise RuntimeError("S8 is busy, refusing to displace another session")
        active_sid = ""
        try:
            run_round(number, start, container)
        finally:
            if active_sid:
                lwt_get("/api/Files/Hls/Session?session=" + urllib.parse.quote(active_sid), "DELETE")
            for _ in range(20 if number == rounds else 2):
                time.sleep(0.5)
                pid = get_mobiletool_pid()
                if pid != pid_before:
                    raise RuntimeError(f"Round {number}: S8 PID changed or unavailable: {pid_before} -> {pid}")
            assert worker_status("/health")["activeSessions"] == 0, "S8 slot still reserved"
            print(f"Round {number} after release: PID={pid}")
            if rounds >= 20:
                memory = subprocess.check_output(
                    adb_cmd("shell", "dumpsys", "meminfo", pid),
                    text=True, timeout=10)
                pss = re.search(r"TOTAL PSS:\s*(\d+)", memory)
                assert pss, "Cannot measure post-release PSS"
                print(f"Round {number} PSS KiB={pss.group(1)}")

    print(f"ALL {rounds}-ROUND + PID STABILITY CHECKS PASSED!")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
