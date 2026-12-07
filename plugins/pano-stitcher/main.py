#!/usr/bin/env python3
"""
pano-stitcher: Asynchronous chunked panorama stitching microservice for LWT.
- Avoids Kestrel 28.6 MiB request body limit via per-tile chunked uploads.
- Avoids 100s gateway timeout via async 202 job queue + polling.
- Normalizes OpenCV Stitcher output to a true 2:1 equirectangular canvas with zenith sky-cap fill.
"""

import argparse
import json
import os
import platform
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

try:
    import cv2
    import numpy as np
    HAS_CV2 = True
    CV2_VERSION = getattr(cv2, "__version__", "unknown")
except Exception as exc:
    cv2 = None
    np = None
    HAS_CV2 = False
    CV2_VERSION = str(exc)

JOB_TTL_SECONDS = 1800
MAX_TILE_BYTES = 20 * 1024 * 1024
STITCH_LOCK = threading.Semaphore(1)


def normalize_to_equirectangular_2_1(stitched, mode: str, out_w: int = 4096):
    """Maps OpenCV Stitcher output onto a true 2:1 equirectangular canvas with zenith sky-cap fill."""
    out_h = out_w // 2
    sh, sw = stitched.shape[:2]
    if sw <= 0 or sh <= 0:
        raise ValueError("empty stitched image")

    # Resize stitched panorama so its width fits out_w (or preserve aspect if narrower)
    scale = out_w / float(sw)
    target_w = out_w
    target_h = max(1, min(out_h, int(round(sh * scale))))
    resized = cv2.resize(stitched, (target_w, target_h), interpolation=cv2.INTER_AREA if scale < 1 else cv2.INTER_LINEAR)

    canvas = np.zeros((out_h, out_w, 3), dtype=np.uint8)
    # DJI BALL covers nadir (-90 deg) up to ~+44 deg, so anchor bottom at nadir and fill zenith sky cap.
    # For partial SECTOR/180 modes, center vertically.
    if mode == "BALL" and target_h < out_h:
        y_offset = out_h - target_h
    else:
        y_offset = max(0, (out_h - target_h) // 2)

    canvas[y_offset:y_offset + target_h, :target_w] = resized

    # Fill uncovered top/bottom bands smoothly from nearest valid border row
    if y_offset > 0:
        top_row = resized[0:1, :, :]
        top_blur = cv2.GaussianBlur(np.repeat(top_row, min(32, y_offset), axis=0), (51, 1), 0)
        canvas[0:y_offset, :] = cv2.resize(top_blur, (out_w, y_offset), interpolation=cv2.INTER_LINEAR)
    if y_offset + target_h < out_h:
        rem = out_h - (y_offset + target_h)
        bot_row = resized[-1:, :, :]
        bot_blur = cv2.GaussianBlur(np.repeat(bot_row, min(32, rem), axis=0), (51, 1), 0)
        canvas[y_offset + target_h:out_h, :] = cv2.resize(bot_blur, (out_w, rem), interpolation=cv2.INTER_LINEAR)

    return canvas


def resolve_stitch_cli(volume_dir: Path):
    """Locate a prebuilt static pano-stitch-cli binary if present."""
    arch = "arm64" if platform.machine().lower() in ("aarch64", "arm64") else "amd64"
    candidates = [
        Path(__file__).resolve().parent / "bin" / f"pano-stitch-cli-linux-{arch}",
        Path(__file__).resolve().parent / "bin" / "pano-stitch-cli",
        volume_dir / "bin" / f"pano-stitch-cli-linux-{arch}",
        volume_dir / "bin" / "pano-stitch-cli",
    ]
    which_bin = shutil.which("pano-stitch-cli")
    if which_bin:
        candidates.append(Path(which_bin))

    for c in candidates:
        if c.is_file() and os.access(c, os.X_OK):
            try:
                proc = subprocess.run([str(c), "--version"], capture_output=True, text=True, timeout=5)
                if proc.returncode == 0:
                    info = json.loads((proc.stdout or "{}").strip())
                    if info.get("ok"):
                        return c, str(info.get("opencv") or "static-cli")
            except Exception:
                continue
    return None, None


class JobManager:
    def __init__(self, volume_dir: Path):
        self.tmp_root = volume_dir / "tmp"
        self.tmp_root.mkdir(parents=True, exist_ok=True)
        self.lock = threading.Lock()
        self.jobs = {}
        self.procs = {}
        self.cli_path, self.cli_version = resolve_stitch_cli(volume_dir)

    def cleanup_expired(self):
        now = time.time()
        expired_ids = []
        with self.lock:
            for jid, j in self.jobs.items():
                if now - j["updatedAt"] > JOB_TTL_SECONDS and j["status"] in ("uploading", "done", "error"):
                    expired_ids.append(jid)
            for jid in expired_ids:
                self.jobs.pop(jid, None)
        for jid in expired_ids:
            shutil.rmtree(self.tmp_root / jid, ignore_errors=True)

    def create_job(self, mode: str, title: str, total_tiles: int, params: dict | None = None):
        self.cleanup_expired()
        jid = f"stitch-{int(time.time())}-{uuid.uuid4().hex[:10]}"
        jdir = self.tmp_root / jid
        (jdir / "tiles").mkdir(parents=True, exist_ok=True)
        now = time.time()
        job = {
            "jobId": jid,
            "mode": (mode or "BALL").upper(),
            "title": title or jid,
            "totalTiles": max(0, int(total_tiles or 0)),
            "params": params if isinstance(params, dict) else {},
            "received": 0,
            "status": "uploading",
            "progress": 0,
            "message": "等待上传瓦片",
            "width": 0,
            "height": 0,
            "dir": jdir,
            "updatedAt": now,
        }
        with self.lock:
            self.jobs[jid] = job
        return self._public_view(job)

    def get_job(self, jid: str):
        with self.lock:
            j = self.jobs.get(jid)
            return self._public_view(j) if j else None

    def add_tile(self, jid: str, filename: str, data: bytes):
        with self.lock:
            j = self.jobs.get(jid)
            if not j:
                return None, "任务不存在"
            if j["status"] != "uploading":
                return None, "任务已进入拼接或结束阶段"
            idx = j["received"]
            safe_name = re.sub(r"[^A-Za-z0-9._-]", "_", os.path.basename(filename or f"tile_{idx:03d}.jpg"))
            tile_path = j["dir"] / "tiles" / f"{idx:04d}_{safe_name}"
        tile_path.write_bytes(data)
        with self.lock:
            j = self.jobs.get(jid)
            if not j:
                return None, "任务已被删除"
            j["received"] += 1
            j["updatedAt"] = time.time()
            return self._public_view(j), None

    def start_job(self, jid: str):
        with self.lock:
            j = self.jobs.get(jid)
            if not j:
                return None, "任务不存在"
            if not self.cli_path and not HAS_CV2:
                return None, f"OpenCV 未安装且未发现静态 CLI: {CV2_VERSION}"
            if j["received"] < 2:
                return None, "至少需要 2 张瓦片才能执行特征拼接"
            if j["status"] in ("queued", "stitching", "done"):
                return self._public_view(j), None
            j["status"] = "queued"
            j["progress"] = 5
            j["message"] = "已加入拼接队列"
            j["updatedAt"] = time.time()
            view = self._public_view(j)

        t = threading.Thread(target=self._run_worker, args=(jid,), daemon=True)
        t.start()
        return view, None

    def _run_worker(self, jid: str):
        with STITCH_LOCK:
            with self.lock:
                j = self.jobs.get(jid)
                if not j:
                    return
                j["status"] = "stitching"
                j["progress"] = 15
                j["message"] = "正在读取瓦片并执行特征点对齐..."
                j["updatedAt"] = time.time()
                tiles_dir = j["dir"] / "tiles"
                mode = j["mode"]
                job_params = dict(j.get("params") or {})
                result_path = j["dir"] / "result.jpg"

            try:
                if self.cli_path:
                    with self.lock:
                        if jid in self.jobs:
                            self.jobs[jid]["progress"] = 35
                            self.jobs[jid]["message"] = "静态 OpenCV CLI 正在执行特征匹配与多频带融合..."
                            self.jobs[jid]["updatedAt"] = time.time()
                    cmd = [
                        str(self.cli_path),
                        "--input-dir", str(tiles_dir),
                        "--output", str(result_path),
                        "--mode", mode,
                    ]
                    cli_flag_map = {
                        "outWidth": "--out-width",
                        "maxTileWidth": "--max-tile-width",
                        "quality": "--quality",
                        "skyBlur": "--sky-blur",
                        "regResol": "--reg-resol",
                        "seamResol": "--seam-resol",
                        "compResol": "--comp-resol",
                        "confThresh": "--conf-thresh",
                        "stitchMode": "--stitch-mode",
                        "finder": "--finder",
                        "nfeatures": "--nfeatures",
                        "warper": "--warper",
                        "waveCorrect": "--wave-correct",
                        "seam": "--seam",
                        "exposure": "--exposure",
                        "blend": "--blend",
                        "blendBands": "--blend-bands",
                        "featherSharpness": "--feather-sharpness",
                        "fallbackDefault": "--fallback-default",
                        "useDjiPose": "--use-dji-pose",
                    }
                    for k, flag in cli_flag_map.items():
                        if k in job_params and job_params[k] is not None:
                            cmd.extend([flag, str(job_params[k])])
                    base_msg = "静态 OpenCV CLI 正在初始化..."
                    with self.lock:
                        if jid in self.jobs:
                            self.jobs[jid]["progress"] = 10
                            self.jobs[jid]["message"] = base_msg
                            self.jobs[jid]["updatedAt"] = time.time()

                    proc = subprocess.Popen(
                        cmd,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                        text=True,
                        bufsize=1,
                    )
                    with self.lock:
                        self.procs[jid] = proc

                    stage_state = {"msg": base_msg, "pct": 10, "last_stage_ts": time.time()}
                    stop_hb = threading.Event()
                    t_start = time.time()

                    def _heartbeat():
                        while not stop_hb.wait(1.5):
                            if proc.poll() is not None:
                                break
                            elapsed = int(time.time() - t_start)
                            if elapsed > 600:
                                proc.kill()
                                break
                            with self.lock:
                                if jid not in self.jobs:
                                    break
                                cur_pct = int(stage_state["pct"])
                                if time.time() - stage_state["last_stage_ts"] > 2.0 and cur_pct < 88:
                                    cur_pct = min(88, cur_pct + 1)
                                    stage_state["pct"] = cur_pct
                                self.jobs[jid]["progress"] = cur_pct
                                self.jobs[jid]["message"] = f"{stage_state['msg']} (已耗时 {elapsed}s)"
                                self.jobs[jid]["updatedAt"] = time.time()

                    hb_thread = threading.Thread(target=_heartbeat, daemon=True)
                    hb_thread.start()

                    meta = None
                    try:
                        if proc.stdout is not None:
                            for raw_line in proc.stdout:
                                line = raw_line.strip()
                                if not line:
                                    continue
                                try:
                                    obj = json.loads(line)
                                except Exception:
                                    continue
                                if "progress" in obj:
                                    pct = max(0, min(99, int(obj.get("progress") or 0)))
                                    msg = str(obj.get("message") or stage_state["msg"])
                                    stage_state["pct"] = pct
                                    stage_state["msg"] = msg
                                    stage_state["last_stage_ts"] = time.time()
                                    elapsed = int(time.time() - t_start)
                                    with self.lock:
                                        if jid in self.jobs:
                                            self.jobs[jid]["progress"] = pct
                                            self.jobs[jid]["message"] = f"{msg} (已耗时 {elapsed}s)" if elapsed >= 2 else msg
                                            self.jobs[jid]["updatedAt"] = time.time()
                                elif "ok" in obj:
                                    meta = obj
                        ret = proc.wait(timeout=15)
                        stderr_txt = proc.stderr.read().strip() if proc.stderr is not None else ""
                    finally:
                        stop_hb.set()
                        with self.lock:
                            self.procs.pop(jid, None)

                    if int(time.time() - t_start) > 600 and ret != 0:
                        raise RuntimeError("pano-stitch-cli 拼接超时 (600s)")
                    if ret != 0:
                        err_msg = stderr_txt or f"exit={ret}"
                        raise RuntimeError(f"pano-stitch-cli 失败: {err_msg}")
                    if meta is None:
                        raise RuntimeError("pano-stitch-cli 未返回有效结果 JSON")
                    ew = int(meta.get("width") or 4096)
                    eh = int(meta.get("height") or 2048)
                else:
                    tile_paths = sorted(tiles_dir.glob("*"))
                    imgs = []
                    for tp in tile_paths:
                        img = cv2.imread(str(tp))
                        if img is not None:
                            # Downscale oversized (>2000px) tiles slightly to keep memory/time bounded
                            h, w = img.shape[:2]
                            if w > 1600:
                                scale = 1600.0 / w
                                img = cv2.resize(img, (1600, max(1, int(h * scale))), interpolation=cv2.INTER_AREA)
                            imgs.append(img)

                    if len(imgs) < 2:
                        raise RuntimeError("有效解码瓦片不足 2 张")

                    with self.lock:
                        if jid in self.jobs:
                            self.jobs[jid]["progress"] = 45
                            self.jobs[jid]["message"] = f"OpenCV 正在执行特征匹配、曝光补偿与多频带融合 ({len(imgs)} 张)..."
                            self.jobs[jid]["updatedAt"] = time.time()

                    stitcher = cv2.Stitcher.create(cv2.Stitcher_PANORAMA)
                    status, pano = stitcher.stitch(imgs)
                    if status != cv2.Stitcher_OK or pano is None:
                        raise RuntimeError(f"OpenCV Stitcher 失败 (status={status})")

                    with self.lock:
                        if jid in self.jobs:
                            self.jobs[jid]["progress"] = 85
                            self.jobs[jid]["message"] = "正在归一化为 2:1 等距柱状投影并补全天顶..."
                            self.jobs[jid]["updatedAt"] = time.time()

                    equirect = normalize_to_equirectangular_2_1(pano, mode, out_w=4096)
                    ok, encoded = cv2.imencode(".jpg", equirect, [int(cv2.IMWRITE_JPEG_QUALITY), 92])
                    if not ok:
                        raise RuntimeError("JPEG 编码失败")
                    result_path.write_bytes(encoded.tobytes())
                    eh, ew = equirect.shape[:2]
                with self.lock:
                    if jid in self.jobs:
                        self.jobs[jid]["status"] = "done"
                        self.jobs[jid]["progress"] = 100
                        self.jobs[jid]["width"] = int(ew)
                        self.jobs[jid]["height"] = int(eh)
                        self.jobs[jid]["message"] = "拼接完成"
                        self.jobs[jid]["updatedAt"] = time.time()
            except Exception as exc:
                with self.lock:
                    if jid in self.jobs:
                        self.jobs[jid]["status"] = "error"
                        self.jobs[jid]["message"] = str(exc)
                        self.jobs[jid]["updatedAt"] = time.time()

    def result_path(self, jid: str):
        with self.lock:
            j = self.jobs.get(jid)
            if not j or j["status"] != "done":
                return None
            p = j["dir"] / "result.jpg"
            return p if p.exists() else None

    def delete_job(self, jid: str):
        with self.lock:
            j = self.jobs.pop(jid, None)
            proc = self.procs.pop(jid, None)
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
            except Exception:
                pass
        if not j:
            return False
        shutil.rmtree(j["dir"], ignore_errors=True)
        return True

    def count_active(self):
        with self.lock:
            return sum(1 for j in self.jobs.values() if j["status"] in ("queued", "stitching"))

    @staticmethod
    def _public_view(j):
        return {
            "jobId": j["jobId"],
            "mode": j["mode"],
            "title": j["title"],
            "totalTiles": j["totalTiles"],
            "received": j["received"],
            "status": j["status"],
            "progress": j["progress"],
            "message": j["message"],
            "width": j["width"],
            "height": j["height"],
        }


def make_handler(manager: JobManager, ui_dir: Path | None):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            pass

        def _send_json(self, status: int, payload: dict):
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _read_body(self, max_bytes: int):
            te = (self.headers.get("Transfer-Encoding") or "").lower()
            if "chunked" in te:
                chunks = []
                total = 0
                while True:
                    line = self.rfile.readline(65536)
                    if not line:
                        break
                    size_str = line.split(b";", 1)[0].strip()
                    if not size_str:
                        continue
                    try:
                        chunk_size = int(size_str, 16)
                    except ValueError:
                        return None
                    if chunk_size == 0:
                        while True:
                            trailer = self.rfile.readline(65536)
                            if not trailer or trailer in (b"\r\n", b"\n"):
                                break
                        break
                    total += chunk_size
                    if total > max_bytes:
                        return None
                    data = self.rfile.read(chunk_size)
                    if len(data) != chunk_size:
                        return None
                    chunks.append(data)
                    self.rfile.readline(65536)
                return b"".join(chunks)

            length = int(self.headers.get("Content-Length") or 0)
            if length < 0 or length > max_bytes:
                return None
            return self.rfile.read(length) if length > 0 else b""

        def do_GET(self):
            parsed = urlparse(self.path)
            path = parsed.path

            if path == "/health":
                self._send_json(200, {
                    "status": "ok",
                    "engine": "static-cli" if manager.cli_path else ("py3-opencv" if HAS_CV2 else "none"),
                    "cliReady": bool(manager.cli_path),
                    "opencv": bool(manager.cli_path or HAS_CV2),
                    "opencvVersion": manager.cli_version or CV2_VERSION,
                    "activeJobs": manager.count_active(),
                })
                return

            m_res = re.fullmatch(r"/api/jobs/([A-Za-z0-9_-]+)/result", path)
            if m_res:
                rp = manager.result_path(m_res.group(1))
                if not rp:
                    self._send_json(404, {"error": "拼接结果不存在或未完成"})
                    return
                data = rp.read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", "image/jpeg")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "private, no-store")
                self.end_headers()
                self.wfile.write(data)
                return

            m_job = re.fullmatch(r"/api/jobs/([A-Za-z0-9_-]+)", path)
            if m_job:
                job = manager.get_job(m_job.group(1))
                if not job:
                    self._send_json(404, {"error": "任务不存在"})
                    return
                self._send_json(200, job)
                return

            if ui_dir and (path == "/" or path == "/index.html"):
                idx = ui_dir / "index.html"
                if idx.exists():
                    data = idx.read_bytes()
                    self.send_response(200)
                    self.send_header("Content-Type", "text/html; charset=utf-8")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return

            self._send_json(404, {"error": "Not found"})

        def do_POST(self):
            parsed = urlparse(self.path)
            path = parsed.path

            if path == "/api/jobs":
                raw = self._read_body(65536)
                if raw is None:
                    self._send_json(413, {"error": "请求体过大"})
                    return
                try:
                    req = json.loads(raw.decode("utf-8") or "{}")
                except Exception:
                    self._send_json(400, {"error": "无效 JSON"})
                    return
                job = manager.create_job(
                    req.get("mode", "BALL"),
                    req.get("title", ""),
                    req.get("totalTiles", 0),
                    req.get("params"),
                )
                self._send_json(201, job)
                return

            m_tile = re.fullmatch(r"/api/jobs/([A-Za-z0-9_-]+)/tiles", path)
            if m_tile:
                data = self._read_body(MAX_TILE_BYTES)
                if data is None or len(data) == 0:
                    self._send_json(400, {"error": "空瓦片或超出单片大小限制"})
                    return
                qs = parse_qs(parsed.query)
                fname = (qs.get("name") or ["tile.jpg"])[0]
                job, err = manager.add_tile(m_tile.group(1), fname, data)
                if err:
                    self._send_json(404 if "不存在" in err else 400, {"error": err})
                    return
                self._send_json(200, job)
                return

            m_run = re.fullmatch(r"/api/jobs/([A-Za-z0-9_-]+)/run", path)
            if m_run:
                job, err = manager.start_job(m_run.group(1))
                if err:
                    code = 404 if "不存在" in err else (503 if "OpenCV" in err else 400)
                    self._send_json(code, {"error": err})
                    return
                self._send_json(202, job)
                return

            self._send_json(404, {"error": "Not found"})

        def do_DELETE(self):
            parsed = urlparse(self.path)
            m_job = re.fullmatch(r"/api/jobs/([A-Za-z0-9_-]+)", parsed.path)
            if m_job:
                ok = manager.delete_job(m_job.group(1))
                if not ok:
                    self._send_json(404, {"error": "任务不存在"})
                    return
                self._send_json(200, {"deleted": True})
                return
            self._send_json(404, {"error": "Not found"})

    return Handler


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--volume-dir", default="")
    parser.add_argument("--state-dir", default="")
    args, _ = parser.parse_known_args()

    port = args.port or int(os.environ.get("PORT") or os.environ.get("LWT_PLUGIN_PORT") or 18097)
    vol_dir = Path(os.environ.get("LWT_VOLUME_DIR") or args.volume_dir or args.state_dir or os.environ.get("LWT_STATE_DIR") or "/tmp/lwt-pano-stitcher")
    code_dir = Path(os.environ.get("LWT_CODE_DIR") or Path(__file__).resolve().parent)
    ui_dir = code_dir / "ui"

    manager = JobManager(vol_dir)
    srv = ThreadingHTTPServer(("127.0.0.1", port), make_handler(manager, ui_dir if ui_dir.is_dir() else None))

    def shutdown_handler(_signum, _frame):
        threading.Thread(target=srv.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, shutdown_handler)
    signal.signal(signal.SIGINT, shutdown_handler)

    print(f"[pano-stitcher] Listening on 127.0.0.1:{port} (OpenCV={HAS_CV2} {CV2_VERSION}, Volume={vol_dir})", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
