#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""LWT Remote Transcode Worker (standard library only).

Standalone HTTP worker: runs inside the LWT `remote-transcode` plugin container
AND directly in Android/Termux (`python3 worker.py --host 127.0.0.1 --port 18120 ...`).

Security model:
  * Every /v1/* request requires a constant-time verified secret header
    (`X-LWT-Internal-Secret` or `X-RT-Token`).
  * Source URLs must be http/https, contain no credentials, and match the
    `--allow-host` whitelist. Loopback/link-local/metadata addresses are denied
    unless `--allow-loopback` is explicitly given (tests/local dev only).
  * Only fixed presets are accepted; no arbitrary ffmpeg arguments, filters,
    protocols or file paths from clients.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import math
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, urlparse, urlsplit

PROTOCOL_VERSION = 1
MAX_BODY_BYTES = 64 * 1024
DEFAULT_SEGMENT_SECONDS = 4
DEFAULT_PLAYBACK_TICKET_TTL = 1800
MAX_PLAYBACK_TICKET_TTL = 7200
MIN_PLAYBACK_TICKET_TTL = 60


def issue_playback_ticket(secret: str, sid: str, ttl_sec: int = DEFAULT_PLAYBACK_TICKET_TTL):
    ttl = max(MIN_PLAYBACK_TICKET_TTL, min(int(ttl_sec or DEFAULT_PLAYBACK_TICKET_TTL), MAX_PLAYBACK_TICKET_TTL))
    exp = int(time.time()) + ttl
    payload = "sid=%s&exp=%d&scope=hls_read" % (sid, exp)
    payload_b64 = base64.urlsafe_b64encode(payload.encode("utf-8")).decode("ascii").rstrip("=")
    sig = hmac.new(secret.encode("utf-8"), payload_b64.encode("ascii"), hashlib.sha256).digest()
    sig_b64 = base64.urlsafe_b64encode(sig).decode("ascii").rstrip("=")
    return "%s.%s" % (payload_b64, sig_b64), exp


def verify_playback_ticket(secret: str, ticket: str, expected_sid: str) -> bool:
    if not secret or not ticket or not expected_sid or "." not in ticket:
        return False
    parts = ticket.split(".", 1)
    if len(parts) != 2 or not parts[0] or not parts[1]:
        return False
    payload_b64, sig_b64 = parts
    expected_sig = hmac.new(secret.encode("utf-8"), payload_b64.encode("ascii"), hashlib.sha256).digest()
    expected_sig_b64 = base64.urlsafe_b64encode(expected_sig).decode("ascii").rstrip("=")
    if not hmac.compare_digest(sig_b64, expected_sig_b64):
        return False
    try:
        pad = "=" * ((4 - len(payload_b64) % 4) % 4)
        payload = base64.urlsafe_b64decode(payload_b64 + pad).decode("utf-8")
        qs = parse_qs(payload, strict_parsing=True)
        sid = (qs.get("sid") or [""])[0]
        scope = (qs.get("scope") or [""])[0]
        exp = int((qs.get("exp") or ["0"])[0])
    except Exception:
        return False
    if scope != "hls_read" or sid != expected_sid:
        return False
    return exp >= int(time.time())


def _rewrite_m3u8_with_ticket(data: bytes, ticket: str) -> bytes:
    if not ticket:
        return data
    q_ticket = quote(ticket, safe="._-")
    out_lines = []
    for raw_line in data.decode("utf-8", errors="ignore").splitlines():
        line = raw_line.strip()
        if line.startswith("#EXT-X-MAP:") and 'URI="' in line:
            def _map_uri(m):
                u = m.group(1)
                if not u.startswith("segments/") and not u.startswith("/") and "://" not in u:
                    u = "segments/" + u
                return 'URI="%s%spt=%s"' % (u, "&" if "?" in u else "?", q_ticket)
            out_lines.append(re.sub(r'URI="([^"]+)"', _map_uri, raw_line))
        elif line and not line.startswith("#") and ("segments/" in line or line.endswith((".ts", ".m4s", ".mp4"))):
            sep = "&" if "?" in line else "?"
            out_lines.append("%s%spt=%s" % (line, sep, q_ticket))
        else:
            out_lines.append(raw_line)
    return ("\n".join(out_lines) + "\n").encode("utf-8")


RESOLUTION_CAPS = {
    "original": (None, None),
    "1080p": (1920, 1080),
    "720p": (1280, 720),
    "480p": (854, 480),
}
BITRATE_MULTIPLIERS = {
    "auto": 1.0,
    "saver": 0.7,
    "balanced": 1.0,
    "high": 1.6,
    "extreme": 2.4,
}


def compute_video_target(src_info, preset_cfg, resolution_cap="", bitrate_tier="auto"):
    cap = str(resolution_cap or "").strip().lower()
    tier = str(bitrate_tier or "auto").strip().lower()
    if tier not in BITRATE_MULTIPLIERS:
        tier = "auto"
    if cap in RESOLUTION_CAPS:
        w, h = RESOLUTION_CAPS[cap]
    else:
        w, h = preset_cfg.get("width"), preset_cfg.get("height")
    src_h = int((src_info or {}).get("video_height") or 0)
    eff_h = src_h if (h is None) else (min(src_h, h) if src_h > 0 else h)
    if eff_h >= 2000:
        base_kbps = 10000
    elif eff_h >= 1000:
        base_kbps = 5000
    elif eff_h >= 680:
        base_kbps = 2500
    else:
        base_kbps = 1200
    target_kbps = int(round(base_kbps * BITRATE_MULTIPLIERS[tier]))
    src_bps = int((src_info or {}).get("bit_rate") or 0)
    if src_bps > 0:
        max_from_src = max(800, int(round((src_bps / 1000.0) * 1.15)))
        target_kbps = min(target_kbps, max_from_src)
    target_kbps = max(600, min(target_kbps, 20000))
    return w, h, "%dk" % target_kbps, "%dk" % (target_kbps * 2)

# Fixed, restricted presets. Clients pass only the preset id.
PRESETS = {
    "remux": {
        "mode": "hls", "video": "copy", "audio": "copy",
        "description": "Remux H.264<=1080p + AAC without re-encoding",
    },
    "remux-audio": {
        "mode": "hls", "video": "copy", "audio": "aac",
        "audio_bitrate": "128k", "description": "Video copy, AAC audio",
    },
    "smooth": {
        "mode": "hls", "video": "h264", "width": 1280, "height": 720,
        "fps": 30, "video_bitrate": "2500k", "audio": "aac", "audio_bitrate": "128k",
        "description": "HLS 720p/30fps H.264 + AAC",
    },
    "hd": {
        "mode": "hls", "video": "h264", "width": 1920, "height": 1080,
        "fps": 30, "video_bitrate": "5000k", "audio": "aac", "audio_bitrate": "160k",
        "description": "HLS 1080p/30fps H.264 + AAC",
    },
    "mp4-h264": {
        "mode": "mp4", "video": "h264", "width": 1280, "height": 720,
        "fps": 30, "video_bitrate": "2500k", "audio": "aac", "audio_bitrate": "128k",
        "description": "MP4 H.264 720p + AAC (faststart)",
    },
    "mp4-h264-hd": {
        "mode": "mp4", "video": "h264", "width": 1920, "height": 1080,
        "fps": 30, "video_bitrate": "5000k", "audio": "aac", "audio_bitrate": "160k",
        "description": "MP4 H.264 1080p + AAC (faststart)",
    },
    "mp4-remux": {
        "mode": "mp4", "video": "copy", "audio": "copy",
        "description": "MP4 remux without re-encoding",
    },
}

HLS_PRESETS = ("remux", "remux-audio", "smooth", "hd")
MP4_PRESETS = ("mp4-h264", "mp4-h264-hd", "mp4-remux")

# Format adaptation probes (decoders / filters) and compatibility constants.
HW_VIDEO_DECODER_SUFFIXES = (
    "_mediacodec", "_vaapi", "_cuvid", "_qsv", "_d3d11va", "_videotoolbox", "_v4l2m2m",
)
HW_VIDEO_DECODER_CODECS = ("h264", "hevc", "vp9", "av1", "mpeg2", "vc1", "mjpeg")
SOFTWARE_VIDEO_DECODERS = ("h264", "hevc", "vp9", "av1", "mpeg2video", "mpeg4", "vc1", "mjpeg")
RELEVANT_FILTERS = (
    "format", "scale", "fps", "zscale", "tonemap", "colorspace",
    "hwupload", "hwdownload", "scale_vaapi", "libplacebo",
)
HDR_TRANSFERS = ("smpte2084", "arib-std-b67")
COPY_SAFE_PIX_FMTS = ("", "yuv420p", "yuvj420p", "nv12", "nv21")

SEGMENT_RE = re.compile(r"^(?:(?:s[12]_)?init\.mp4|(?:s[12]_)?seg_\d{5}\.(?:ts|m4s))$")


def build_ramp_segment_times(steady_sec: int = 4, max_duration: int = 7200) -> str:
    # 1+2+4 指数递增：第1片1s、第2片2s(累计3s)，之后每4s一片 -> 1,3,7,11,15...
    pts = [1, 3]
    t = 3
    step = max(2, int(steady_sec or 4))
    limit = max(60, min(int(max_duration or 7200), 14400))
    while t < limit:
        t += step
        pts.append(t)
    return ",".join(str(x) for x in pts)


def merge_two_stage_m3u8(s1_text: str, s2_text: str = "") -> str:
    def _parse(txt, prefix):
        header_ver = "7"
        target_dur = 1
        body = []
        ended = False
        for raw in (txt or "").splitlines():
            line = raw.strip()
            if not line:
                continue
            if line.startswith("#EXT-X-VERSION:"):
                header_ver = line.split(":", 1)[1].strip() or header_ver
            elif line.startswith("#EXT-X-TARGETDURATION:"):
                try:
                    target_dur = max(target_dur, int(line.split(":", 1)[1].strip()))
                except ValueError:
                    pass
            elif line == "#EXT-X-ENDLIST":
                ended = True
            elif line.startswith("#EXTM3U") or line.startswith("#EXT-X-MEDIA-SEQUENCE") or line.startswith("#EXT-X-PLAYLIST-TYPE") or line.startswith("#EXT-X-INDEPENDENT-SEGMENTS"):
                continue
            elif line.startswith("#EXT-X-MAP:") and 'URI="' in line:
                body.append(re.sub(r'URI="(?:segments/)?([^"]+)"', lambda m: 'URI="segments/%s%s"' % (prefix, m.group(1)), line))
            elif not line.startswith("#"):
                fname = line.split("segments/", 1)[1] if line.startswith("segments/") else line
                body.append("segments/%s%s" % (prefix, fname))
            else:
                body.append(line)
        return header_ver, target_dur, body, ended

    v1, d1, b1, e1 = _parse(s1_text, "s1_")
    v2, d2, b2, e2 = _parse(s2_text, "s2_") if s2_text else ("7", 4, [], False)
    out = [
        "#EXTM3U",
        "#EXT-X-VERSION:%s" % max(int(v1) if v1.isdigit() else 7, int(v2) if v2.isdigit() else 7),
        "#EXT-X-TARGETDURATION:%d" % max(d1, d2, 4),
        "#EXT-X-MEDIA-SEQUENCE:0",
        "#EXT-X-PLAYLIST-TYPE:EVENT",
        "#EXT-X-INDEPENDENT-SEGMENTS",
    ]
    out.extend(b1)
    if e1 and b2:
        out.append("#EXT-X-DISCONTINUITY")
        out.extend(b2)
        if e2:
            out.append("#EXT-X-ENDLIST")
    elif e1 and not s2_text:
        # Stage2 尚未就绪时暂不写 ENDLIST，保持 EVENT 增长态
        pass
    return "\n".join(out) + "\n"
ID_RE = re.compile(r"^[0-9a-f]{12,32}$")


class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str = ""):
        super().__init__(message or code)
        self.status = status
        self.code = code
        self.message = message or code


# --------------------------------------------------------------------------- #
# URL / SSRF validation
# --------------------------------------------------------------------------- #

def _ip_is_forbidden(ip: str, allow_loopback: bool) -> bool:
    import ipaddress
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return True
    if addr.is_unspecified or addr.is_multicast or addr.is_reserved:
        return True
    if addr.is_link_local:
        return True
    # IPv4 cloud metadata endpoint
    if addr.version == 4 and str(addr) == "169.254.169.254":
        return True
    if allow_loopback and (addr.is_loopback or addr.is_private):
        return False
    if addr.is_private or addr.is_loopback:
        return True
    return False


def validate_source_url(raw: str, allow_hosts, allow_loopback: bool = False) -> str:
    """Validate and return normalized source URL. Raises ApiError(400/403)."""
    if not isinstance(raw, str) or not raw or len(raw) > 8192:
        raise ApiError(400, "invalid_source_url", "source_url is required")
    if any(ord(c) < 0x20 for c in raw):
        raise ApiError(400, "invalid_source_url", "control characters not allowed")
    try:
        parts = urlsplit(raw)
    except Exception:
        raise ApiError(400, "invalid_source_url", "unparseable URL")
    if parts.scheme not in ("http", "https"):
        raise ApiError(403, "source_scheme_denied", "only http/https sources are allowed")
    if not parts.hostname or parts.username or parts.password:
        raise ApiError(403, "source_credentials_denied", "credentials/hostless URL rejected")
    if parts.fragment:
        raise ApiError(400, "invalid_source_url", "fragment not allowed")
    host = parts.hostname.lower().rstrip(".")
    port = parts.port or (443 if parts.scheme == "https" else 80)
    host_port = "%s:%d" % (host if ":" not in host else "[%s]" % host, port)
    allowed = set()
    for entry in (allow_hosts or []):
        entry = str(entry).strip().lower()
        if entry:
            allowed.add(entry)
    if host_port not in allowed and host not in allowed:
        raise ApiError(403, "source_host_denied", "source host is not in allowlist")
    # Resolve and reject forbidden IPs (SSRF). If resolution fails, reject.
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError:
        raise ApiError(403, "source_host_unresolvable", "source host cannot be resolved")
    for info in infos:
        ip = info[4][0]
        if _ip_is_forbidden(ip, allow_loopback):
            raise ApiError(403, "source_ip_denied", "resolved source address is not allowed")
    return raw


# --------------------------------------------------------------------------- #
# FFmpeg helpers
# --------------------------------------------------------------------------- #

def _run_capture(cmd, timeout=15, env=None):
    try:
        p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                           timeout=timeout, env=env)
        return p.returncode, p.stdout.decode("utf-8", "replace"), p.stderr.decode("utf-8", "replace")
    except (OSError, subprocess.TimeoutExpired):
        return 127, "", ""


class Capabilities:
    """Probes ffmpeg / ffprobe / MediaCodec with real short trial encodes (cached)."""

    def __init__(self, ffmpeg_bin: str, ffprobe_bin: str, work_dir: str, ttl: float = 300.0):
        self.ffmpeg_bin = ffmpeg_bin
        self.ffprobe_bin = ffprobe_bin
        self.work_dir = work_dir
        self.ttl = ttl
        self._lock = threading.Lock()
        self._cached = None
        self._cached_at = 0.0
        self._battery_cached = None
        self._battery_at = 0.0
        self._battery_lock = threading.Lock()

    def battery(self):
        """Lightweight read-only battery/thermal probe (Termux only, cached 60s).

        Returns None when termux-battery-status is unavailable or fails. Never raises.
        Marks draining=True when percentage < 20 or temperature > 45.
        """
        with self._battery_lock:
            now = time.time()
            if self._battery_cached is not None and now - self._battery_at < 60.0:
                return self._battery_cached
            self._battery_at = now
            cmd = shutil.which("termux-battery-status")
            if not cmd:
                self._battery_cached = None
                return None
            rc, out, _ = _run_capture([cmd], timeout=2)
            if rc != 0 or not out:
                self._battery_cached = None
                return None
            try:
                data = json.loads(out)
                percentage = float(data.get("percentage"))
                temp = data.get("temperature")
                temperature = float(temp) if temp is not None else None
                draining = percentage < 20.0 or (temperature is not None and temperature > 45.0)
                info = {"percentage": percentage, "draining": draining}
                if temperature is not None:
                    info["temperature"] = temperature
                self._battery_cached = info
                return info
            except Exception:
                self._battery_cached = None
                return None

    def _probe_uncached(self) -> dict:
        caps = {
            "protocolVersion": PROTOCOL_VERSION,
            "ffmpeg": {"available": False, "version": "", "path": self.ffmpeg_bin},
            "ffprobe": {"available": False},
            "encoders": {"h264": [], "hevc": [], "audio": []},
            "decoders": [],
            "softwareDecoders": [],
            "decoderDetails": {"hardware": [], "software": []},
            "filters": [],
            "filterSupport": {name: False for name in RELEVANT_FILTERS},
            "hwaccels": [],
            "audioEncoder": "aac",
            "mediaCodec": {"requested": False, "available": False, "encoders": {}, "fallback": "libx264", "reason": ""},
            "hardware": {"backend": "none", "encoder": "", "device": "", "available": False, "fallback": "libx264", "reason": ""},
            "presets": sorted(PRESETS.keys()),
            "hlsPresets": list(HLS_PRESETS),
            "mp4Presets": list(MP4_PRESETS),
        }
        rc, out, err = _run_capture([self.ffmpeg_bin, "-hide_banner", "-version"], timeout=5)
        if rc != 0:
            caps["ffmpeg"]["reason"] = "ffmpeg not executable"
            return caps
        caps["ffmpeg"]["available"] = True
        first = (out or err).splitlines()[0] if (out or err) else ""
        caps["ffmpeg"]["version"] = first.strip()
        rc, out, _ = _run_capture([self.ffmpeg_bin, "-hide_banner", "-encoders"], timeout=8)
        enc_video, enc_audio = [], []
        hw_suffixes = ("_mediacodec", "_vaapi", "_qsv", "_nvenc")
        for line in out.splitlines():
            m = re.match(r"^\s*[VAS][.F][.S][.X][.B][.D]\s+(\S+)", line)
            if m:
                name = m.group(1)
                if any(name.endswith(sfx) for sfx in hw_suffixes) or name.startswith("libx26") or name in ("h264", "hevc", "mpeg4", "vp9", "av1"):
                    enc_video.append(name)
                elif name in ("aac", "aac_at", "libfdk_aac", "mp3", "libopus"):
                    enc_audio.append(name)
        caps["encoders"]["h264"] = [e for e in enc_video if "264" in e]
        caps["encoders"]["hevc"] = [e for e in enc_video if "265" in e or "hevc" in e]
        caps["encoders"]["audio"] = enc_audio
        # Device decoders: probe compiled decoders (hardware backends + software codecs).
        decoders = []
        software_decoders = []
        rc, out, _ = _run_capture([self.ffmpeg_bin, "-hide_banner", "-decoders"], timeout=8)
        if rc == 0:
            all_decoders = []
            for line in out.splitlines():
                m = re.match(r"^\s*[VAS][.F][.S][.X][.B][.D]\s+(\S+)", line)
                if m and m.group(1) not in all_decoders:
                    all_decoders.append(m.group(1))
            for name in all_decoders:
                if any(name.endswith(sfx) for sfx in HW_VIDEO_DECODER_SUFFIXES) and any(
                        codec in name for codec in HW_VIDEO_DECODER_CODECS):
                    decoders.append(name)
                if name in SOFTWARE_VIDEO_DECODERS:
                    software_decoders.append(name)
        caps["decoders"] = sorted(set(decoders))
        caps["softwareDecoders"] = sorted(set(software_decoders))
        caps["decoderDetails"] = {"hardware": caps["decoders"], "software": caps["softwareDecoders"]}
        # Filter probing: only advertise/use filters that this ffmpeg actually compiled in.
        filter_names = set()
        rc, out, _ = _run_capture([self.ffmpeg_bin, "-hide_banner", "-filters"], timeout=8)
        if rc == 0:
            for line in out.splitlines():
                parts = line.split()
                if len(parts) >= 2 and re.match(r"^[A-Za-z0-9_.|]+$", parts[0]) and \
                        all(c in ".TSCABNV|321" for c in parts[0]) and \
                        re.match(r"^[A-Za-z0-9_]+$", parts[1]):
                    filter_names.add(parts[1])
        caps["filters"] = [name for name in RELEVANT_FILTERS if name in filter_names]
        caps["filterSupport"] = {name: (name in filter_names) for name in RELEVANT_FILTERS}
        caps["hwaccels"] = []
        rc, out, _ = _run_capture([self.ffmpeg_bin, "-hide_banner", "-hwaccels"], timeout=5)
        if rc == 0:
            caps["hwaccels"] = [x.strip() for x in out.splitlines()[1:] if x.strip()]
        # Audio encoder lib: prefer native aac, then libfdk_aac
        audio_enc = "aac" if "aac" in enc_audio else (enc_audio[0] if enc_audio else "aac")
        caps["audioEncoder"] = audio_enc
        trial_dir = os.path.join(self.work_dir, "_probe")
        os.makedirs(trial_dir, exist_ok=True)
        # 1. MediaCodec real trial encode (Android/Termux fast path)
        if "h264_mediacodec" in enc_video:
            caps["mediaCodec"]["requested"] = True
            out_file = os.path.join(trial_dir, "mc_%s.mp4" % uuid.uuid4().hex[:8])
            cmd = [self.ffmpeg_bin, "-hide_banner", "-y", "-f", "lavfi",
                   "-i", "testsrc2=size=640x360:rate=30:duration=1",
                   "-c:v", "h264_mediacodec", "-b:v", "1500k", "-g", "30", "-pix_fmt", "yuv420p",
                   "-an", "-movflags", "+faststart", out_file]
            rc, _, err = _run_capture(cmd, timeout=20)
            ok = rc == 0 and os.path.isfile(out_file) and os.path.getsize(out_file) > 0
            try:
                os.remove(out_file)
            except OSError:
                pass
            caps["mediaCodec"]["available"] = ok
            caps["mediaCodec"]["encoders"] = {"h264": "h264_mediacodec" if ok else "", "hevc": ""}
            if ok:
                caps["hardware"] = {"backend": "mediacodec", "encoder": "h264_mediacodec", "device": "", "available": True, "fallback": "libx264", "reason": ""}
                # 试探 h264_mediacodec 单进程直出 HLS（省去双进程 pipe 拷贝开销）
                dm_dir = os.path.join(trial_dir, "dm_%s" % uuid.uuid4().hex[:8])
                os.makedirs(dm_dir, exist_ok=True)
                dm_cmd = [self.ffmpeg_bin, "-hide_banner", "-y", "-f", "lavfi",
                          "-i", "testsrc2=size=640x360:rate=30:duration=2",
                          "-c:v", "h264_mediacodec", "-b:v", "1500k", "-g", "30", "-pix_fmt", "yuv420p", "-an",
                          "-f", "hls", "-hls_time", "1", "-hls_flags", "independent_segments",
                          "-hls_segment_filename", os.path.join(dm_dir, "seg_%05d.ts"),
                          os.path.join(dm_dir, "index.m3u8")]
                drc, _, _ = _run_capture(dm_cmd, timeout=5)
                dm_ok = False
                if drc == 0 and os.path.isfile(os.path.join(dm_dir, "index.m3u8")):
                    segs = [fn for fn in os.listdir(dm_dir) if fn.startswith("seg_") and fn.endswith(".ts") and os.path.getsize(os.path.join(dm_dir, fn)) > 1000]
                    dm_ok = len(segs) >= 2
                shutil.rmtree(dm_dir, ignore_errors=True)
                caps["mediaCodec"]["directMux"] = dm_ok
            else:
                caps["mediaCodec"]["reason"] = "trial encode failed"
                caps["mediaCodec"]["directMux"] = False
            if "hevc_mediacodec" in enc_video:
                hevc_out = os.path.join(trial_dir, "mc_hevc_%s.mp4" % uuid.uuid4().hex[:8])
                hcmd = [self.ffmpeg_bin, "-hide_banner", "-y", "-f", "lavfi",
                        "-i", "testsrc2=size=640x360:rate=30:duration=1",
                        "-c:v", "hevc_mediacodec", "-b:v", "1200k", "-g", "30", "-pix_fmt", "yuv420p",
                        "-tag:v", "hvc1", "-an", "-movflags", "+faststart", hevc_out]
                hrc, _, _ = _run_capture(hcmd, timeout=20)
                hok = hrc == 0 and os.path.isfile(hevc_out) and os.path.getsize(hevc_out) > 0
                try:
                    os.remove(hevc_out)
                except OSError:
                    pass
                if hok:
                    caps["mediaCodec"]["encoders"]["hevc"] = "hevc_mediacodec"
        else:
            caps["mediaCodec"]["reason"] = "h264_mediacodec not compiled in"
        # 2. Linux GPU hardware encoders (nvenc -> vaapi -> qsv) if MediaCodec not active
        if not caps["hardware"]["available"]:
            vaapi_dev = os.environ.get("RT_VAAPI_DEVICE", "/dev/dri/renderD128")
            candidates = []
            if "h264_nvenc" in enc_video:
                candidates.append(("nvenc", "h264_nvenc", "", [
                    self.ffmpeg_bin, "-hide_banner", "-y", "-f", "lavfi",
                    "-i", "testsrc2=size=640x360:rate=30:duration=1",
                    "-c:v", "h264_nvenc", "-b:v", "1500k", "-pix_fmt", "yuv420p", "-an", "-f", "mp4",
                ]))
            if "h264_vaapi" in enc_video and os.path.exists(vaapi_dev):
                candidates.append(("vaapi", "h264_vaapi", vaapi_dev, [
                    self.ffmpeg_bin, "-hide_banner", "-y", "-vaapi_device", vaapi_dev, "-f", "lavfi",
                    "-i", "testsrc2=size=640x360:rate=30:duration=1",
                    "-vf", "format=nv12,hwupload", "-c:v", "h264_vaapi", "-b:v", "1500k", "-an", "-f", "mp4",
                ]))
            if "h264_qsv" in enc_video and os.path.exists(vaapi_dev):
                candidates.append(("qsv", "h264_qsv", vaapi_dev, [
                    self.ffmpeg_bin, "-hide_banner", "-y", "-f", "lavfi",
                    "-i", "testsrc2=size=640x360:rate=30:duration=1",
                    "-c:v", "h264_qsv", "-b:v", "1500k", "-pix_fmt", "nv12", "-an", "-f", "mp4",
                ]))
            reasons = []
            for backend, enc_name, dev_path, base_cmd in candidates:
                out_file = os.path.join(trial_dir, "hw_%s_%s.mp4" % (backend, uuid.uuid4().hex[:8]))
                rc, _, _ = _run_capture(base_cmd + [out_file], timeout=15)
                ok = rc == 0 and os.path.isfile(out_file) and os.path.getsize(out_file) > 0
                try:
                    os.remove(out_file)
                except OSError:
                    pass
                if ok:
                    caps["hardware"] = {"backend": backend, "encoder": enc_name, "device": dev_path, "available": True, "fallback": "libx264", "reason": ""}
                    break
                reasons.append("%s trial encode failed" % enc_name)
            if not caps["hardware"]["available"]:
                caps["hardware"]["reason"] = "; ".join(reasons) if reasons else "no usable hardware encoder detected"
        # GPU 缩放能力默认标记（Android Termux 无头环境 Vulkan/OpenCL 不可用时零阻塞直接回退 fast_bilinear）
        caps["gpuScale"] = {"available": False, "filter": "fast_bilinear"}
        rc, _, _ = _run_capture([self.ffprobe_bin, "-version"], timeout=5)
        caps["ffprobe"]["available"] = rc == 0
        caps["directPlayback"] = {
            "supported": True,
            "corsEnabled": True,
            "ticketScheme": "hmac-sha256-v1",
        }
        sig_payload = json.dumps({
            "encoders": caps.get("encoders"),
            "decoders": caps.get("decoders"),
            "mediaCodec": caps.get("mediaCodec"),
            "hardware": caps.get("hardware"),
            "filterSupport": caps.get("filterSupport"),
            "directPlayback": caps.get("directPlayback"),
        }, sort_keys=True, separators=(",", ":")).encode("utf-8")
        caps["capabilityHash"] = hashlib.sha256(sig_payload).hexdigest()[:12]
        return caps

    def get(self, refresh: bool = False) -> dict:
        with self._lock:
            now = time.time()
            if not refresh and self._cached is not None and now - self._cached_at < self.ttl:
                return self._cached
            self._cached = self._probe_uncached()
            self._cached_at = time.time()
            return self._cached


def _pid_alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _kill_process_group(proc, grace=1.5):
    if proc is None or proc.poll() is not None:
        return
    try:
        pgid = os.getpgid(proc.pid)
        try:
            os.killpg(pgid, signal.SIGCONT)
        except OSError:
            pass
        os.killpg(pgid, signal.SIGTERM)
    except OSError:
        try:
            proc.terminate()
        except OSError:
            return
    deadline = time.time() + grace
    while time.time() < deadline:
        if proc.poll() is not None:
            return
        time.sleep(0.05)
    try:
        os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
    except OSError:
        try:
            proc.kill()
        except OSError:
            pass
    try:
        proc.wait(timeout=1)
    except Exception:
        pass


def _spawn(cmd, cwd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, env=None):
    return subprocess.Popen(cmd, cwd=cwd, stdin=subprocess.DEVNULL,
                            stdout=stdout, stderr=stderr,
                            start_new_session=True, env=env)


# --------------------------------------------------------------------------- #
# Session / Job managers
# --------------------------------------------------------------------------- #

class HlsSession:
    def __init__(self, sid, directory, source_url, preset, start, segment_seconds, audio_index=None):
        self.audio_index = audio_index
        self.audio_encoder = ""
        self.source_info = {}
        self.adaptive_filters = []
        self.hdr_tonemap = False
        self.ten_bit = False
        self.format_route = ""
        self.id = sid
        self.dir = directory
        self.source_url = source_url
        self.preset = preset
        self.start = start
        self.segment_seconds = segment_seconds
        self.proc = None
        self.encoder = ""
        self.decoder = ""
        self.fallback_reason = ""
        self.created_at = time.time()
        self.created_mono = time.monotonic()
        self.last_access = time.time()
        self.finished = False
        self.returncode = None
        self.error = ""
        self.last_served_seg = -1
        self.paused = False
        self.mux = None
        self.cancelled = threading.Event()
        self.ready_event = threading.Event()
        self.progress = {}
        self.timings = {}
        self.attempts = []
        self.client_id = ""
        self._lock = threading.Lock()


class Job:
    def __init__(self, jid, directory, source_url, preset):
        self.id = jid
        self.dir = directory
        self.source_url = source_url
        self.preset = preset
        self.output_name = "output.mp4" if PRESETS[preset]["video"] != "copy" or preset == "mp4-remux" else "output.mp4"
        self.proc = None
        self.state = "queued"
        self.progress = 0.0
        self.out_time_ms = 0
        self.duration_ms = 0
        self.speed = ""
        self.encoder = ""
        self.fallback_reason = ""
        self.error = ""
        self.created_at = time.time()
        self.started_at = 0.0
        self.finished_at = 0.0
        self.size = 0
        self._lock = threading.Lock()

    def snapshot(self):
        with self._lock:
            elapsed = 0.0
            if self.started_at:
                elapsed = (self.finished_at or time.time()) - self.started_at
            return {
                "id": self.id, "state": self.state,
                "preset": self.preset, "encoder": self.encoder,
                "audioEncoder": getattr(self, "audio_encoder", ""),
                "paused": False,
                "fallbackReason": self.fallback_reason,
                "progress": round(self.progress, 4),
                "outTimeMs": self.out_time_ms,
                "durationMs": self.duration_ms,
                "speed": self.speed,
                "processedBytes": self.size,
                "elapsedSeconds": round(elapsed, 3),
                "error": self.error,
                "createdAt": self.created_at,
                "downloadUrl": "/v1/jobs/%s/download" % self.id if self.state == "completed" else None,
            }


class Manager:
    def __init__(self, opts):
        self.opts = opts
        self.work_dir = os.path.abspath(opts.work_dir)
        os.makedirs(os.path.join(self.work_dir, "hls"), exist_ok=True)
        os.makedirs(os.path.join(self.work_dir, "jobs"), exist_ok=True)
        self.caps = Capabilities(opts.ffmpeg_bin, opts.ffprobe_bin, self.work_dir)
        self._lock = threading.RLock()
        self.cooldown = {}
        self.sessions = {}
        self.jobs = {}
        self._stop = threading.Event()
        self._janitor = threading.Thread(target=self._janitor_loop, daemon=True)
        self._janitor.start()

    # ---------------- URL validation ----------------
    def validate_url(self, raw):
        return validate_source_url(raw, self.opts.allow_hosts, self.opts.allow_loopback)

    def encode_plan(self, preset, allow_transcode=True, prefer_hw=True):
        """Return (video_encoder, audio_encoder, params, used_hw, fallback_reason)."""
        p = PRESETS[preset]
        caps = self.caps.get()
        if p["video"] == "copy":
            return "copy", ("copy" if p["audio"] == "copy" else self._audio_enc(caps)), "copy", False, ""
        if not allow_transcode:
            raise ApiError(403, "transcode_disabled", "transcode not allowed for this request")
        hw = caps.get("hardware") or {}
        if hw.get("available") and hw.get("encoder") and prefer_hw:
            return hw["encoder"], self._audio_enc(caps), "hw", True, ""
        if caps["mediaCodec"]["available"] and prefer_hw:
            # Android MediaCodec parameters: bitrate based, explicit GOP; no CRF/preset.
            return "h264_mediacodec", self._audio_enc(caps), "hw", True, ""
        return "libx264", self._audio_enc(caps), "sw", False, (
            hw.get("reason") or caps["mediaCodec"].get("reason") or "hardware encoder unavailable")

    def _cooldown_seconds(self, shape):
        now = time.monotonic()
        with self._lock:
            remaining = [v - now for (key, _), v in self.cooldown.items() if key == shape and v > now]
        return int(max(remaining)) if remaining else 0

    def _audio_enc(self, caps):
        return caps.get("audioEncoder") or "aac"

    # ---------------- HLS ----------------
    def create_hls(self, body):
        request_started = time.monotonic()
        url = self.validate_url(body.get("source_url"))
        start = body.get("start", body.get("start_time", 0))
        try:
            start = float(start)
            if "start_time" in body and float(body["start_time"]) != start:
                raise ApiError(400, "invalid_start", "conflicting start aliases")
        except (TypeError, ValueError, OverflowError):
            raise ApiError(400, "invalid_start", "start must be a number")
        if not math.isfinite(start) or start < 0 or start > 24 * 3600:
            raise ApiError(400, "invalid_start", "start out of range")
        preset = body.get("preset") or "remux"
        if preset not in PRSETS_OK:
            raise ApiError(400, "invalid_preset", "unknown preset")
        p = PRESETS[preset]
        if p["mode"] != "hls":
            raise ApiError(400, "invalid_preset", "preset is not an HLS preset")
        allow_remux = bool(body.get("allow_remux", True))
        allow_transcode = bool(body.get("allow_transcode", True))
        if p["video"] == "copy" and not allow_remux:
            raise ApiError(403, "remux_disabled", "remux not allowed for this request")
        replace = body.get("replace")
        segment_seconds = int(body.get("segment_seconds", DEFAULT_SEGMENT_SECONDS))
        if segment_seconds not in (1, 2, 4, 6):
            raise ApiError(400, "invalid_segment_seconds", "segment_seconds must be 1, 2, 4 or 6")
        sid = uuid.uuid4().hex[:16]
        directory = os.path.join(self.work_dir, "hls", sid)
        audio_index = self._parse_audio_index(body)
        sess = HlsSession(sid, directory, url, preset, start, segment_seconds, audio_index)
        raw_init_seg = body.get("init_segment_seconds")
        try:
            init_seg = int(raw_init_seg) if raw_init_seg is not None else segment_seconds
        except (TypeError, ValueError):
            init_seg = segment_seconds
        sess.init_segment_seconds = init_seg if init_seg in (1, 2, 4, 6) else segment_seconds
        container = str(body.get("container") or "mpegts").strip().lower()
        target_vcodec = str(body.get("video_codec") or "h264").strip().lower()
        sess.target_video_codec = "hevc" if target_vcodec == "hevc" else "h264"
        sess.container = "fmp4" if (container == "fmp4" or sess.target_video_codec == "hevc") else "mpegts"
        raw_seg_mode = str(body.get("segment_mode") or "fixed").strip().lower()
        if raw_seg_mode == "ramp_segment" and sess.container == "fmp4":
            raw_seg_mode = "ramp_two_stage"
        sess.segment_mode = raw_seg_mode if raw_seg_mode in ("fixed", "ramp_segment", "ramp_two_stage") else "fixed"
        sess.stage2_proc = None
        sess.stage2_started = False
        res_cap = str(body.get("resolution_cap") or "").strip().lower()
        sess.resolution_cap = res_cap if res_cap in RESOLUTION_CAPS else ""
        b_tier = str(body.get("bitrate_tier") or "auto").strip().lower()
        sess.bitrate_tier = b_tier if b_tier in BITRATE_MULTIPLIERS else "auto"
        hw_pol = str(body.get("hardware_policy") or "auto").strip().lower()
        sess.hardware_policy = hw_pol if hw_pol in ("auto", "hw_encode_only", "software") else "auto"
        try:
            th_sec = int(body.get("throttle_ahead_seconds") or 60)
        except (TypeError, ValueError):
            th_sec = 60
        sess.throttle_ahead_seconds = max(12, min(th_sec, 180))
        sess.playback_ticket = ""
        sess.playback_ticket_expires_at = 0
        if bool(body.get("issue_playback_ticket", False)) and self.opts.secret:
            try:
                pt_ttl = int(body.get("playback_ticket_ttl", DEFAULT_PLAYBACK_TICKET_TTL))
            except (TypeError, ValueError):
                pt_ttl = DEFAULT_PLAYBACK_TICKET_TTL
            pt, pt_exp = issue_playback_ticket(self.opts.secret, sid, pt_ttl)
            sess.playback_ticket = pt
            sess.playback_ticket_expires_at = pt_exp
        sess.timings["validateMs"] = int((time.monotonic() - request_started) * 1000)
        prefer_hw = bool(body.get("prefer_hw", True)) and (sess.hardware_policy != "software")
        caps_started = time.monotonic()
        self.caps.get()
        sess.timings["capsMs"] = int((time.monotonic() - caps_started) * 1000)
        plan_started = time.monotonic()
        plan_v, plan_a, kind, used_hw, fb_reason = self.encode_plan(preset, allow_transcode, prefer_hw)
        sess.timings["planMs"] = int((time.monotonic() - plan_started) * 1000)
        probe_started = time.monotonic()
        hint = body.get("source_probe_hint")
        if isinstance(hint, dict) and str(hint.get("video_codec") or "").strip():
            src_info = {
                "video_codec": str(hint.get("video_codec") or "").lower(),
                "video_width": int(hint.get("video_width") or 0),
                "video_height": int(hint.get("video_height") or 0),
                "pix_fmt": str(hint.get("pix_fmt") or "").lower(),
                "color_transfer": str(hint.get("color_transfer") or "").lower(),
                "color_primaries": str(hint.get("color_primaries") or "").lower(),
                "audio_codec": str(hint.get("audio_codec") or "").lower(),
                "audio_channels": int(hint.get("audio_channels") or 2),
                "audio_streams": list(hint.get("audio_streams") or []),
                "bit_rate": int(hint.get("bit_rate") or 0),
                "shape": (int(hint.get("video_width") or 0), int(hint.get("video_height") or 0), ""),
            }
        else:
            src_info = self._probe_source_info(url)
        sess.timings["sourceProbeMs"] = int((time.monotonic() - probe_started) * 1000)
        audio_track = self._audio_track(src_info, audio_index)
        sess.source_info = src_info
        sess.audio_index = None if audio_index is None else audio_index
        sess.audio_track = audio_track
        # Format-aware routing: incompatible remux (HDR10/HLG, 10-bit, non-H.264, >1080p)
        # is rerouted to transcode when allowed instead of producing broken output.
        fmt_reason = ""
        if plan_v == "copy":
            ok_copy, fmt_reason = self._video_copy_compatible("hls", src_info, preset)
            if not ok_copy:
                if not allow_transcode:
                    raise ApiError(403, "transcode_disabled",
                                   "source requires transcode (%s)" % fmt_reason)
                t_preset = "hd" if (int(src_info.get("video_height") or 0) > 720 or
                                    int(src_info.get("video_width") or 0) > 1280) else "smooth"
                plan_v, plan_a, kind, used_hw, fb_reason = self.encode_plan(t_preset, True, prefer_hw)
                sess.preset = t_preset
                sess.format_route = "transcode:%s" % fmt_reason

        if plan_a == "copy" and audio_track.get("codec") and (
                audio_track["codec"] != "aac" or audio_track["channels"] > 2):
            plan_a = "aac"
        if plan_a != "copy" and audio_track.get("codec") == "aac" and int(audio_track.get("channels") or 2) <= 2:
            plan_a = "copy"
        caps = self.caps.get()
        if sess.target_video_codec == "hevc" and plan_v != "copy":
            mc_hevc = ((caps.get("mediaCodec") or {}).get("encoders") or {}).get("hevc") or ""
            hevc_encs = (caps.get("encoders") or {}).get("hevc") or []
            if prefer_hw and mc_hevc:
                plan_v = mc_hevc
                used_hw = True
            elif "libx265" in hevc_encs:
                plan_v = "libx265"
                used_hw = False
        hw_decoder = self._choose_hw_decoder(
            caps, src_info,
            prefer_hw and used_hw and sess.hardware_policy == "auto" and plan_v not in ("copy", "libx264", "libx265"))
        tw, th, t_bitrate, t_bufsize = compute_video_target(src_info, PRESETS[sess.preset], sess.resolution_cap, sess.bitrate_tier)
        sess.target_width = tw
        sess.target_height = th
        sess.target_bitrate = t_bitrate
        sess.target_bufsize = t_bufsize
        sess.audio_encoder = plan_a
        sess.ten_bit = self._is_10bit(src_info)
        filters = caps.get("filterSupport") or {}
        sess.hdr_tonemap = self._is_hdr(src_info) and bool(filters.get("zscale") and filters.get("tonemap"))
        if self._is_hdr(src_info) and not sess.hdr_tonemap:
            raise ApiError(415, "hdr_filters_missing", "HDR requires zscale and tonemap")
        sess.shape = (src_info.get("video_codec"), src_info.get("shape"), preset)
        sess.decoder = hw_decoder
        sess.fallback_reason = fb_reason if prefer_hw else ""
        if replace:
            try:
                self.delete_hls(replace)
            except ApiError as e:
                if e.status != 404:
                    raise
        # Multi-client isolation: only preempt sessions from the same client_id,
        # then evict the least-recently-used session when the concurrency cap is reached.
        client_id = str(body.get("client_id") or "").strip()[:128]
        sess.client_id = client_id
        max_sessions = max(1, int(getattr(self.opts, "max_hls_sessions", 2) or 2))
        victims = []
        with self._lock:
            for other_sid, other in list(self.sessions.items()):
                if other.client_id == client_id:
                    victims.append(self.sessions.pop(other_sid))
            while len(self.sessions) >= max_sessions:
                oldest_sid = min(self.sessions.keys(), key=lambda k: self.sessions[k].last_access)
                victims.append(self.sessions.pop(oldest_sid))
        for victim in victims:
            self._terminate_session(victim)
        os.makedirs(directory, exist_ok=True)
        with self._lock:
            self.sessions[sid] = sess
        sess.timings["routeMs"] = int((time.monotonic() - probe_started) * 1000)
        self._start_hls(sess, plan_v, plan_a, kind)
        sess.last_access = time.time()
        sess.timings["createMs"] = int((time.monotonic() - request_started) * 1000)
        return self._hls_snapshot(sess)

    def _probe_source_info(self, source_url):
        """Single 4s ffprobe: codecs, audio tracks, pixel format and HDR signalling."""
        info = {"video_codec": "", "audio_codec": "", "audio_channels": 0,
                "video_width": 0, "video_height": 0, "pix_fmt": "",
                "color_transfer": "", "color_primaries": "", "audio_streams": []}
        if not self.opts.ffprobe_bin:
            return info
        cmd = [self.opts.ffprobe_bin, "-v", "error",
               "-show_entries",
               "stream=codec_type,codec_name,channels,width,height,r_frame_rate,pix_fmt,color_transfer,color_primaries,profile",
               "-of", "json"]
        if self.opts.source_header:
            cmd += ["-headers", self.opts.source_header]
        cmd += [source_url]
        rc, out, _ = _run_capture(cmd, timeout=4)
        if rc != 0 or not out:
            return info
        try:
            streams = json.loads(out).get("streams") or []
            for st in streams:
                ctype = st.get("codec_type")
                if ctype == "video" and not info["video_codec"]:
                    info["shape"] = tuple(st.get(k) for k in ("width", "height", "r_frame_rate"))
                    info["video_codec"] = str(st.get("codec_name") or "").lower()
                    for key in ("width", "height"):
                        try:
                            info["video_" + key] = int(st.get(key) or 0)
                        except (TypeError, ValueError):
                            pass
                    info["pix_fmt"] = str(st.get("pix_fmt") or "").lower()
                    info["color_transfer"] = str(st.get("color_transfer") or "").lower()
                    info["color_primaries"] = str(st.get("color_primaries") or "").lower()
                elif ctype == "audio":
                    try:
                        channels = int(st.get("channels") or 2)
                    except (TypeError, ValueError):
                        channels = 2
                    track = {"order": len(info["audio_streams"]),
                             "codec": str(st.get("codec_name") or "").lower(),
                             "channels": channels}
                    info["audio_streams"].append(track)
                    if not info["audio_codec"]:
                        info["audio_codec"] = track["codec"]
                        info["audio_channels"] = channels
        except Exception:
            return info
        return info

    def _audio_track(self, src_info, audio_index):
        streams = src_info.get("audio_streams") or []
        if audio_index is not None:
            if audio_index < 0 or audio_index >= len(streams):
                raise ApiError(400, "audio_track_not_found", "audio_index out of range")
            track = streams[audio_index]
            return track
        if streams:
            return streams[0]
        return {"codec": src_info.get("audio_codec") or "", "channels": src_info.get("audio_channels") or 0}

    @staticmethod
    def _parse_audio_index(body):
        raw = body.get("audio_index")
        if raw is None or raw == "":
            return None
        if isinstance(raw, bool):
            raise ApiError(400, "invalid_audio_index", "audio_index must be a non-negative integer")
        try:
            idx = int(raw)
        except (TypeError, ValueError):
            raise ApiError(400, "invalid_audio_index", "audio_index must be a non-negative integer")
        if idx < 0 or str(raw).strip() != str(idx):
            raise ApiError(400, "invalid_audio_index", "audio_index must be a non-negative integer")
        return idx

    @staticmethod
    def _is_10bit(src_info):
        pix = str(src_info.get("pix_fmt") or "").lower()
        return any(tok in pix for tok in ("10le", "10be", "12le", "12be", "16", "p010", "p016", "y210", "y410"))

    @staticmethod
    def _is_hdr(src_info):
        return str(src_info.get("color_transfer") or "").lower() in HDR_TRANSFERS

    def _video_copy_compatible(self, mode, src_info, preset):
        vcodec = str(src_info.get("video_codec") or "").lower()
        pix = str(src_info.get("pix_fmt") or "").lower()
        if self._is_hdr(src_info):
            return False, "hdr_requires_tonemap"
        if pix and pix not in COPY_SAFE_PIX_FMTS:
            return False, "10bit_requires_sdr_conversion" if self._is_10bit(src_info) else "pix_fmt_incompatible"
        allowed = ("h264",) if mode == "hls" else ("h264", "hevc", "av1", "vp9", "mpeg4")
        if vcodec and vcodec not in allowed:
            return False, "codec_%s_not_compatible" % vcodec
        if mode == "hls":
            width = int(src_info.get("video_width") or 0)
            height = int(src_info.get("video_height") or 0)
            if max(width, height) > 1920:
                return False, "resolution_gt_1080p"
        return True, ""

    def _adaptive_filter_parts(self, src_info, width=None, height=None, hw=False, transcode=True):
        """Build format adaptation filter chain (HDR10/HLG -> SDR BT.709, 10-bit -> yuv420p)."""
        caps = self.caps.get()
        fs = caps.get("filterSupport") or {}
        parts = []
        hdr = self._is_hdr(src_info)
        ten_bit = self._is_10bit(src_info)
        if transcode:
            if hdr and fs.get("zscale") and fs.get("tonemap"):
                parts.append("zscale=t=linear:npl=100,format=gbrpf32le,"
                             "zscale=p=bt709,tonemap=tonemap=hable:desat=0,"
                             "zscale=t=bt709:m=bt709:r=tv,format=yuv420p")
            elif ten_bit or hdr:
                parts.append("format=yuv420p")
            if width:
                parts.append("scale='min(%d,iw)':'min(%d,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2"
                             % (width, height))
            if hw:
                parts.append("format=nv12,hwupload")
        return parts

    def _choose_hw_decoder(self, caps, src_info, prefer_hw=True):
        if not prefer_hw:
            return ""
        vcodec = str(src_info.get("video_codec") or "").lower()
        if vcodec not in HW_VIDEO_DECODER_CODECS:
            return ""
        decoders = caps.get("decoders") or []
        backend = (caps.get("hardware") or {}).get("encoder", "")
        for suffix in HW_VIDEO_DECODER_SUFFIXES:
            if backend and suffix != ("_cuvid" if backend.endswith("_nvenc") else "_" + backend.split("_")[-1]):
                continue
            candidate = "%s%s" % (vcodec, suffix)
            if candidate in decoders:
                return candidate
        return ""

    def _update_throttle(self, sess):
        if sess.finished or sess.proc is None or sess.proc.poll() is not None or not hasattr(signal, "SIGSTOP"):
            return
        try:
            max_seg = -1
            for name in os.listdir(sess.dir):
                if name.startswith("seg_") and (name.endswith(".ts") or name.endswith(".m4s")):
                    try:
                        stem = name[4:].split(".", 1)[0]
                        n = int(stem)
                        if n > max_seg:
                            max_seg = n
                    except ValueError:
                        pass
            if max_seg < 0:
                return
            ahead = max_seg - max(0, sess.last_served_seg)
            th_sec = int(getattr(sess, "throttle_ahead_seconds", 60) or 60)
            pause_segs = max(4, int(round(th_sec / max(1, sess.segment_seconds))))
            resume_segs = max(2, pause_segs // 2)
            pgid = os.getpgid(sess.proc.pid)
            if ahead >= pause_segs and not sess.paused:
                os.killpg(pgid, signal.SIGSTOP)
                sess.paused = True
            elif ahead <= resume_segs and sess.paused:
                os.killpg(pgid, signal.SIGCONT)
                sess.paused = False
        except OSError:
            pass

    def _hls_cmd(self, sess, video_enc, audio_enc, stage=0):
        p = PRESETS[sess.preset]
        o = self.opts
        cmd = [o.ffmpeg_bin, "-hide_banner", "-y", "-nostdin", "-loglevel", "error"]
        # HTTP input hardening: no redirects/protocol explosion, timeouts, clean timestamps
        cmd += ["-fflags", "+genpts", "-avoid_negative_ts", "make_zero", "-rw_timeout", "%d" % (o.io_timeout_seconds * 1000000)]
        if o.source_header:
            # optional extra header for platform resource ticket (never logged)
            cmd += ["-headers", o.source_header]
        if video_enc == "h264_vaapi":
            vaapi_dev = (self.caps.get().get("hardware") or {}).get("device") or os.environ.get("RT_VAAPI_DEVICE", "/dev/dri/renderD128")
            cmd += ["-vaapi_device", vaapi_dev]
        hw_decoder = sess.decoder
        if hw_decoder and video_enc != "copy":
            cmd += ["-c:v", hw_decoder]
        eff_start = sess.start + (2.0 if stage == 2 else 0.0)
        if eff_start > 0:
            cmd += ["-ss", ("%.3f" % eff_start)]
        cmd += ["-probesize", "512k", "-analyzeduration", "500000", "-i", sess.source_url]
        if stage == 1:
            cmd += ["-t", "2"]
        cmd += ["-map", "0:v:0", "-map", "0:a:%d" % sess.audio_index if sess.audio_index is not None else "0:a:0?"]
        seg_mode = getattr(sess, "segment_mode", "fixed")
        eff_seg_sec = 2 if stage == 1 else (4 if stage == 2 else sess.segment_seconds)
        if video_enc == "copy":
            cmd += ["-c:v", "copy"]
        else:
            cmd += ["-c:v", video_enc]
            fps = p.get("fps", 30)
            tw = getattr(sess, "target_width", p.get("width"))
            th = getattr(sess, "target_height", p.get("height"))
            t_br = getattr(sess, "target_bitrate", p.get("video_bitrate", "2500k"))
            t_buf = getattr(sess, "target_bufsize", "5000k")
            vf_parts = ["fps=%d" % fps] if tw else []
            vf_parts += self._adaptive_filter_parts(
                getattr(sess, "source_info", {}) or {},
                tw, th,
                hw=(video_enc == "h264_vaapi"),
                transcode=True,
            )
            if video_enc == "libx264":
                cmd += ["-preset", "ultrafast", "-profile:v", "main", "-level", "4.1", "-crf", "26", "-maxrate", t_br, "-bufsize", t_buf, "-pix_fmt", "yuv420p"]
            elif video_enc == "libx265":
                cmd += ["-preset", "ultrafast", "-crf", "28", "-maxrate", t_br, "-bufsize", t_buf, "-pix_fmt", "yuv420p", "-tag:v", "hvc1"]
            elif video_enc == "hevc_mediacodec":
                cmd += ["-b:v", t_br, "-maxrate", t_br, "-bufsize", t_buf, "-pix_fmt", "yuv420p", "-bf", "0", "-tag:v", "hvc1"]
            elif video_enc == "h264_vaapi":
                cmd += ["-b:v", t_br, "-maxrate", t_br, "-bufsize", t_buf]
            else:  # h264_mediacodec / h264_nvenc / h264_qsv
                cmd += ["-b:v", t_br, "-maxrate", t_br, "-bufsize", t_buf, "-pix_fmt", "yuv420p"]
            if vf_parts:
                cmd += ["-sws_flags", "fast_bilinear", "-vf", ",".join(vf_parts)]
            if tw or video_enc == "hevc_mediacodec":
                cmd += ["-r", str(fps)]
            init_seg_for_gop = int(getattr(sess, "init_segment_seconds", eff_seg_sec) or eff_seg_sec)
            gop_sec = 1 if (seg_mode == "ramp_segment" or stage == 1) else (
                min(init_seg_for_gop, 2) if (video_enc == "hevc_mediacodec" or init_seg_for_gop < eff_seg_sec) else eff_seg_sec
            )
            cmd += ["-g", str(int(fps * gop_sec)),
                    "-keyint_min", str(int(fps * gop_sec)),
                    "-sc_threshold", "0",
                    "-force_key_frames", "expr:gte(t,n_forced*%d)" % gop_sec]
        if audio_enc == "copy":
            cmd += ["-c:a", "copy"]
        else:
            cmd += ["-c:a", audio_enc if audio_enc != "aac" else "aac", "-ac", "2", "-ar", "44100", "-b:a", p.get("audio_bitrate", "128k")]
            if getattr(sess, "audio_index", None) is not None:
                cmd += ["-af", "aformat=channel_layouts=stereo"]
        out_dir = os.path.join(sess.dir, "s1" if stage == 1 else "s2") if stage in (1, 2) else sess.dir
        os.makedirs(out_dir, exist_ok=True)
        use_fmp4 = getattr(sess, "container", "mpegts") == "fmp4"
        if seg_mode == "ramp_segment" and not use_fmp4 and stage == 0:
            cmd += [
                "-f", "segment",
                "-segment_format", "mpegts",
                "-segment_times", build_ramp_segment_times(4, 7200),
                "-segment_list", os.path.join(out_dir, "index.m3u8"),
                "-segment_list_type", "m3u8",
                "-segment_list_size", "0",
                "-segment_list_entry_prefix", "segments/",
                os.path.join(out_dir, "seg_%05d.ts"),
            ]
            return cmd
        init_seg = 2 if stage == 1 else (4 if stage == 2 else int(getattr(sess, "init_segment_seconds", eff_seg_sec) or eff_seg_sec))
        hls_flags = "independent_segments+temp_file+split_by_time" if init_seg < eff_seg_sec else "independent_segments+temp_file"
        cmd += [
            "-f", "hls",
            "-hls_playlist_type", "event",
            "-hls_init_time", str(init_seg),
            "-hls_time", str(eff_seg_sec),
            "-hls_list_size", "0",
            "-hls_flags", hls_flags,
            "-hls_segment_type", "fmp4" if use_fmp4 else "mpegts",
        ]
        if use_fmp4:
            cmd += [
                "-hls_fmp4_init_filename", "init.mp4",
                "-movflags", "+frag_keyframe+empty_moov+default_base_moof",
            ]
        cmd += [
            "-hls_segment_filename", os.path.join(out_dir, "seg_%05d.m4s" if use_fmp4 else "seg_%05d.ts"),
            "-hls_base_url", "segments/",
            os.path.join(out_dir, "index.m3u8"),
        ]
        return cmd

    def _start_hls(self, sess, video_enc, audio_enc, kind):
        plans = [(sess.decoder, video_enc)]
        if video_enc not in ("copy", "libx264"):
            if sess.decoder:
                plans.extend([("", video_enc), (sess.decoder, "libx264")])
            plans.append(("", "libx264"))
        with self._lock:
            self.cooldown = {k: v for k, v in self.cooldown.items() if v > time.monotonic()}
            available = [pair for pair in plans if (sess.shape, pair) not in self.cooldown]
        if available != plans:
            sess.fallback_reason = "path_cooldown"
        if not available:
            sess.finished, sess.error = True, "paths_cooling_down"
            return
        sess.decoder, sess.encoder = available[0]
        threading.Thread(target=self._watch_hls, args=(sess, available, audio_enc), daemon=True).start()

    @staticmethod
    def _drain(stream, stats, errors):
        with stream:
            for raw in stream:
                if errors:
                    line = raw.lower()
                    if b"read error" in line or b"unknown element" in line:
                        stats["errorClass"] = "input"
                        continue
                    if stats.get("errorClass") in ("input", "http", "timeout"):
                        continue
                    stats["errorClass"] = next((tag for tag in ("mediacodec", "http", "timeout",
                        "decoder", "encoder", "filter", "mux") if tag.encode() in line), "ffmpeg")
                    continue
                key, _, val = raw.decode("ascii", "ignore").strip().partition("=")
                if key in ("frame", "out_time_us") and val.strip().isdigit():
                    value = int(val)
                    if key == "frame" and value > stats.get(key, 0):
                        stats["last"] = time.monotonic()
                        stats.setdefault("firstFrameMs", int((stats["last"] - stats["start"]) * 1000))
                    stats[key] = value
                elif key == "speed" and re.fullmatch(r"[0-9.]+x", val.strip()):
                    stats[key] = val.strip()

    def _playlist_probe(self, sess):
        """Return (first_segment_ready, first_segment_bytes, playlist_has_ts)."""
        try:
            probe_dir = os.path.join(sess.dir, "s1") if getattr(sess, "segment_mode", "fixed") == "ramp_two_stage" else sess.dir
            playlist = os.path.join(probe_dir, "index.m3u8")
            if not os.path.isfile(playlist):
                return False, 0, False
            with open(playlist, "r", encoding="utf-8", errors="ignore") as f:
                pl_txt = f.read()
                if ".ts" not in pl_txt and ".m4s" not in pl_txt:
                    return False, 0, True
            min_seg_bytes = 8192 if getattr(sess, "container", "mpegts") == "fmp4" else 1
            for name in sorted(os.listdir(probe_dir)):
                if name.startswith("seg_") and SEGMENT_RE.match(name):
                    size = os.path.getsize(os.path.join(probe_dir, name))
                    if size >= min_seg_bytes:
                        return True, size, True
        except OSError:
            return False, 0, False
        return False, 0, True

    def _first_segment_ready(self, sess):
        return self._playlist_probe(sess)[0]

    def _watch_hls(self, sess, plans, audio):
        deadline = time.monotonic() + min(24, self.opts.first_segment_timeout)
        # A remote seek may need multiple Range reads before the first frame.
        startup_grace = 18 if sess.start > 0 else 6
        attempt_limit = 21 if sess.start > 0 else 10
        try:
            for index, pair in enumerate(plans):
                now = time.monotonic()
                if index and deadline - now < 4:
                    sess.error = "insufficient_budget"
                    break
                with sess._lock:
                    if sess.cancelled.is_set() or self._stop.is_set():
                        return
                    sess.decoder, sess.encoder = pair
                    stats = sess.progress = {"start": now, "last": now, "encoder": pair[1], "decoder": pair[0]}
                    stage = 1 if getattr(sess, "segment_mode", "fixed") == "ramp_two_stage" else 0
                    cmd = self._hls_cmd(sess, sess.encoder, audio, stage=stage)
                    # Reparse Annex B IDRs before HLS: Android encoders can
                    # omit AV_PKT_FLAG_KEY even when the bitstream has IDRs.
                    sess.mux = None
                    spawn_started = time.monotonic()
                    use_direct_mux = bool(((self.caps.get().get("mediaCodec") or {}).get("directMux")))
                    if sess.encoder == "h264_mediacodec" and not use_direct_mux:
                        split = cmd.index("-f")
                        mux = [cmd[0], "-nostdin", "-loglevel", "error",
                               "-fflags", "+genpts", "-avoid_negative_ts", "make_zero",
                               "-f", "mpegts", "-analyzeduration", "200000", "-probesize", "256k",
                               "-i", "pipe:0", "-c", "copy"] + cmd[split:]
                        proc = sess.proc = _spawn(cmd[:split] + ["-f", "mpegts", "pipe:1"],
                                                  sess.dir, stdout=subprocess.PIPE)
                        try:
                            mux[1:1] = ["-progress", "pipe:1", "-nostats"]
                            sess.mux = subprocess.Popen(mux, cwd=sess.dir, stdin=proc.stdout,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
                        finally:
                            proc.stdout.close()
                        pipes = [(proc.stderr, True), (sess.mux.stderr, True), (sess.mux.stdout, False)]
                    else:
                        cmd[1:1] = ["-progress", "pipe:1", "-nostats"]
                        proc = sess.proc = _spawn(cmd, sess.dir, stdout=subprocess.PIPE)
                        pipes = [(proc.stdout, False), (proc.stderr, True)]
                    stats["spawnMs"] = int((time.monotonic() - spawn_started) * 1000)
                    for stream, errors in pipes:
                        threading.Thread(target=self._drain, args=(stream, stats, errors), daemon=True).start()
                    output = sess.mux or proc
                while not sess.cancelled.is_set() and not self._stop.is_set():
                    exited = output.poll() is not None
                    ready, seg_bytes, playlist_has_ts = self._playlist_probe(sess)
                    if playlist_has_ts and "firstPlaylistMs" not in stats:
                        stats["firstPlaylistMs"] = int((time.monotonic() - now) * 1000)
                    if ready:
                        # 双片微等（上限 250ms）：常规/直通片源顺带等第 2 片落盘，消除起播后第 1 次卡顿；重负载片源超时立即放行
                        wait_2nd_end = time.monotonic() + 0.25
                        probe_dir = os.path.join(sess.dir, "s1") if getattr(sess, "segment_mode", "fixed") == "ramp_two_stage" else sess.dir
                        while time.monotonic() < wait_2nd_end and not sess.cancelled.is_set():
                            try:
                                seg_cnt = sum(1 for fn in os.listdir(probe_dir) if fn.startswith("seg_") and SEGMENT_RE.match(fn) and os.path.getsize(os.path.join(probe_dir, fn)) > 0)
                                if seg_cnt >= 2:
                                    break
                            except OSError:
                                break
                            sess.cancelled.wait(0.04)
                        ready_ms = int((time.monotonic() - now) * 1000)
                        stats.setdefault("firstPlaylistMs", ready_ms)
                        stats["readyMs"] = ready_ms
                        stats["firstSegmentMs"] = ready_ms
                        stats["firstSegmentBytes"] = seg_bytes
                        sess.timings.update({
                            "ffmpegSpawnMs": stats.get("spawnMs", 0),
                            "firstPlaylistMs": stats.get("firstPlaylistMs", 0),
                            "firstSegmentMs": ready_ms,
                            "firstSegmentBytes": seg_bytes,
                            "attemptMs": ready_ms,
                        })
                        if stats.get("firstFrameMs") is not None:
                            sess.timings["firstFrameMs"] = stats.get("firstFrameMs", 0)
                        sess.ready_event.set()
                        sess.returncode = output.wait()
                        # 串行硬件接力：等 Stage1 (0~20s) 完成后再拉起 Stage2，避免双进程争抢 MediaCodec
                        if stage == 1 and not getattr(sess, "stage2_started", False) and not sess.cancelled.is_set() and not self._stop.is_set():
                            sess.stage2_started = True
                            try:
                                s2_cmd = self._hls_cmd(sess, sess.encoder, audio, stage=2)
                                sess.stage2_proc = _spawn(s2_cmd, sess.dir)
                            except Exception:
                                sess.stage2_proc = None
                        return
                    elapsed = time.monotonic() - now
                    if exited:
                        reason = "ffmpeg_exit"
                    elif time.monotonic() - stats["last"] > (6 if stats.get("frame") else startup_grace):
                        reason = "no_progress"
                    elif time.monotonic() >= deadline or (index + 1 < len(plans) and elapsed >= attempt_limit):
                        reason = "no_segment"
                    else:
                        sess.cancelled.wait(0.1)
                        continue
                    break
                else:
                    return
                _kill_process_group(proc, grace=0.35)
                _kill_process_group(sess.mux, grace=0.35)
                if sess.cancelled.is_set() or self._stop.is_set():
                    return
                if self._first_segment_ready(sess) and not exited:
                    # SIGTERM can flush a truncated playlist. Never publish it as complete.
                    reason = "late_flush"
                sess.fallback_reason = reason
                sess.attempts.append(dict(decoder=pair[0], encoder=pair[1], reason=reason,
                    frames=stats.get("frame", 0), errorClass=stats.get("errorClass", ""),
                    spawnMs=stats.get("spawnMs", 0), firstFrameMs=stats.get("firstFrameMs", 0),
                    firstPlaylistMs=stats.get("firstPlaylistMs", 0)))
                # Do not penalize a codec for a slow seek or transport failure.
                if (pair[1] != "copy" and deadline - now >= 6 and
                        stats.get("errorClass") not in ("http", "timeout", "input") and
                        (stats.get("frame") or not sess.start or exited)):
                    with self._lock:
                        if len(self.cooldown) >= 128:
                            self.cooldown.pop(next(iter(self.cooldown)))
                        self.cooldown[(sess.shape, pair)] = time.monotonic() + 120
                with sess._lock:
                    if sess.cancelled.is_set():
                        return
                    self._clean_dir(sess.dir)
                    os.makedirs(sess.dir, exist_ok=True)
            sess.error = sess.error or sess.fallback_reason or "no_segments"
        except OSError:
            sess.error = "io_or_spawn_failed"
        finally:
            _kill_process_group(sess.proc)
            _kill_process_group(sess.mux)
            sess.finished = True
            sess.ready_event.set()

    def _hls_snapshot(self, sess):
        ready = "readyMs" in sess.progress and self._first_segment_ready(sess)
        state = "ready" if ready else ("failed" if (sess.finished and not ready) else "preparing")
        raw_timings = getattr(sess, "timings", {}) or {}
        timing_keys = ("validateMs", "capsMs", "planMs", "sourceProbeMs", "createMs", "ffmpegSpawnMs",
                       "firstFrameMs", "firstPlaylistMs", "firstSegmentMs", "firstSegmentBytes", "attemptMs")
        timings = {key: int(raw_timings.get(key, 0) or 0) for key in timing_keys}
        timings["elapsedMs"] = int((time.time() - sess.created_at) * 1000)
        timings["encoder"] = sess.encoder or ""
        timings["decoder"] = sess.decoder or ""
        snap = {
            "id": sess.id,
            "state": state,
            "preset": sess.preset,
            "start": sess.start,
            "segmentSeconds": sess.segment_seconds,
            "encoder": sess.encoder,
            "decoder": sess.decoder,
            "audioIndex": sess.audio_index,
            "audioEncoder": getattr(sess, "audio_encoder", "") or "",
            "paused": bool(sess.paused),
            "cooldownSeconds": self._cooldown_seconds(getattr(sess, "shape", None)),
            "formatRoute": getattr(sess, "format_route", "") or "",
            "hdrTonemap": bool(getattr(sess, "hdr_tonemap", False)),
            "tenBit": bool(getattr(sess, "ten_bit", False)),
            "progress": {k: v for k, v in sess.progress.copy().items() if k not in ("start", "last")},
            "attempts": list(sess.attempts),
            "fallbackReason": sess.fallback_reason,
            "createdAt": round(sess.created_at, 3),
            "timings": timings,
            "playlistUrl": "/v1/hls/sessions/%s/playlist.m3u8" % sess.id,
            "error": sess.error,
            "expiresInSeconds": self.opts.hls_idle_ttl,
        }
        pt = getattr(sess, "playback_ticket", "")
        if pt:
            snap["playbackTicket"] = pt
            snap["playbackTicketExpiresAt"] = int(getattr(sess, "playback_ticket_expires_at", 0) or 0)
        return snap

    def get_hls(self, sid, touch=True, wait_ready=False, timeout_ms=0):
        with self._lock:
            sess = self.sessions.get(sid)
        if not sess:
            raise ApiError(404, "session_not_found", "session not found")
        if wait_ready and not sess.finished and not sess.ready_event.is_set():
            wait_sec = max(0.1, min(float(timeout_ms or 6000) / 1000.0, 15.0))
            sess.ready_event.wait(wait_sec)
        if touch:
            sess.last_access = time.time()
        return self._hls_snapshot(sess)

    def list_hls(self):
        with self._lock:
            return [self._hls_snapshot(s) for s in self.sessions.values()]

    def hls_file(self, sid, name):
        if not ID_RE.match(sid):
            raise ApiError(400, "invalid_session_id", "invalid session id")
        with self._lock:
            sess = self.sessions.get(sid)
        if not sess:
            raise ApiError(404, "session_not_found", "session not found")
        sess.last_access = time.time()
        if name == "index.m3u8":
            if getattr(sess, "segment_mode", "fixed") == "ramp_two_stage":
                p1 = os.path.join(sess.dir, "s1", "index.m3u8")
                if not os.path.isfile(p1):
                    raise ApiError(404, "playlist_not_ready", "playlist not ready")
                with open(p1, "r", encoding="utf-8", errors="ignore") as f1:
                    s1_txt = f1.read()
                p2 = os.path.join(sess.dir, "s2", "index.m3u8")
                s2_txt = ""
                if os.path.isfile(p2):
                    with open(p2, "r", encoding="utf-8", errors="ignore") as f2:
                        s2_txt = f2.read()
                return "application/vnd.apple.mpegurl", merge_two_stage_m3u8(s1_txt, s2_txt).encode("utf-8")
            path = os.path.join(sess.dir, "index.m3u8")
            if not os.path.isfile(path):
                raise ApiError(404, "playlist_not_ready", "playlist not ready")
            self._update_throttle(sess)
            with open(path, "rb") as f:
                data = f.read()
            return "application/vnd.apple.mpegurl", data
        if not SEGMENT_RE.match(name):
            raise ApiError(400, "invalid_segment", "invalid segment name")
        if name.startswith("s1_"):
            path = os.path.join(sess.dir, "s1", name[3:])
            real_name = name[3:]
        elif name.startswith("s2_"):
            path = os.path.join(sess.dir, "s2", name[3:])
            real_name = name[3:]
        else:
            path = os.path.join(sess.dir, name)
            real_name = name
        if not os.path.isfile(path):
            raise ApiError(404, "segment_not_found", "segment not found")
        if real_name.startswith("seg_") and (real_name.endswith(".ts") or real_name.endswith(".m4s")):
            try:
                sess.last_served_seg = max(sess.last_served_seg, int(real_name[4:].split(".", 1)[0]))
            except ValueError:
                pass
        self._update_throttle(sess)
        ctype = "video/mp4" if real_name == "init.mp4" else ("video/iso.segment" if real_name.endswith(".m4s") else "video/mp2t")
        with open(path, "rb") as f:
            return ctype, f.read()

    def delete_hls(self, sid):
        if not ID_RE.match(str(sid or "")):
            raise ApiError(400, "invalid_session_id", "invalid session id")
        with self._lock:
            sess = self.sessions.pop(sid, None)
        if not sess:
            raise ApiError(404, "session_not_found", "session not found")
        self._terminate_session(sess)
        return {"ok": True, "id": sid}

    def _terminate_session(self, sess):
        sess.cancelled.set()
        with sess._lock:
            _kill_process_group(sess.proc)
            _kill_process_group(sess.mux)
            _kill_process_group(getattr(sess, "stage2_proc", None))
            sess.finished = True
            self._clean_dir(sess.dir)

    def _cancel_all_hls(self):
        with self._lock:
            items = list(self.sessions.values())
            self.sessions.clear()
        for s in items:
            self._terminate_session(s)

    # ---------------- MP4 jobs ----------------
    def create_job(self, body):
        url = self.validate_url(body.get("source_url"))
        preset = body.get("preset") or "mp4-h264"
        if preset not in PRSETS_OK or PRESETS[preset]["mode"] != "mp4":
            raise ApiError(400, "invalid_preset", "unknown or non-MP4 preset")
        running = [j for j in self.jobs.values() if j.state in ("queued", "running")]
        if len(running) >= self.opts.max_jobs:
            raise ApiError(429, "queue_full", "too many active jobs")
        jid = uuid.uuid4().hex[:16]
        directory = os.path.join(self.work_dir, "jobs", jid)
        os.makedirs(directory, exist_ok=True)
        job = Job(jid, directory, url, preset)
        job._allow_hw = bool(body.get("prefer_hw", True))
        with self._lock:
            self.jobs[jid] = job
        threading.Thread(target=self._run_job, args=(job,), daemon=True).start()
        return job.snapshot()

    def _job_cmd(self, job, video_enc, audio_enc, out_path):
        p = PRESETS[job.preset]
        o = self.opts
        cmd = [o.ffmpeg_bin, "-hide_banner", "-y", "-nostdin", "-loglevel", "error",
               "-rw_timeout", "%d" % (o.io_timeout_seconds * 1000000)]
        if o.source_header:
            cmd += ["-headers", o.source_header]
        cmd += ["-i", job.source_url]
        if video_enc == "copy":
            cmd += ["-c:v", "copy"]
        else:
            if video_enc == "h264_vaapi":
                vaapi_dev = (self.caps.get().get("hardware") or {}).get("device") or os.environ.get("RT_VAAPI_DEVICE", "/dev/dri/renderD128")
                idx_i = cmd.index("-i")
                cmd[idx_i:idx_i] = ["-vaapi_device", vaapi_dev]
            cmd += ["-c:v", video_enc]
            fps = p.get("fps", 30)
            vf_parts = []
            if p.get("width"):
                vf_parts.append("scale='min(%d,iw)':'min(%d,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2" % (p["width"], p["height"]))
            if video_enc == "libx264":
                cmd += ["-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p"]
            elif video_enc == "h264_vaapi":
                cmd += ["-b:v", p.get("video_bitrate", "2500k")]
                vf_parts.append("format=nv12,hwupload")
            else:
                cmd += ["-b:v", p.get("video_bitrate", "2500k"), "-pix_fmt", "yuv420p"]
            if vf_parts:
                cmd += ["-sws_flags", "fast_bilinear", "-vf", ",".join(vf_parts)]
            if p.get("width"):
                cmd += ["-r", str(fps)]
            cmd += ["-g", str(int(fps * 2))]
        if audio_enc == "copy":
            cmd += ["-c:a", "copy"]
        else:
            cmd += ["-c:a", "aac", "-b:a", p.get("audio_bitrate", "128k")]
        cmd += ["-progress", "pipe:1", "-nostats", "-movflags", "+faststart", "-f", "mp4", out_path]
        return cmd

    def _run_job(self, job):
        with job._lock:
            job.state = "running"
            job.started_at = time.time()
        p = PRESETS[job.preset]
        caps = self.caps.get()
        if p["video"] == "copy":
            v_enc, a_enc = "copy", ("copy" if p["audio"] == "copy" else self._audio_enc(caps))
        else:
            hw = caps.get("hardware") or {}
            if hw.get("available") and hw.get("encoder") and job._allow_hw:
                v_enc, a_enc = hw["encoder"], self._audio_enc(caps)
            elif caps["mediaCodec"]["available"] and job._allow_hw:
                v_enc, a_enc = "h264_mediacodec", self._audio_enc(caps)
            else:
                v_enc, a_enc = "libx264", self._audio_enc(caps)
                job.fallback_reason = hw.get("reason") or caps["mediaCodec"].get("reason") or ""
        job.encoder = v_enc
        job.audio_encoder = a_enc
        tmp_out = os.path.join(job.dir, "output.tmp.mp4")
        final_out = os.path.join(job.dir, "output.mp4")
        try:
            self._exec_job(job, v_enc, a_enc, tmp_out, final_out)
        except Exception as e:  # pragma: no cover - defensive
            with job._lock:
                job.state = "failed"
                job.error = "internal_error: %s" % e
                job.finished_at = time.time()

    def _exec_job(self, job, v_enc, a_enc, tmp_out, final_out):
        with job._lock:
            if job.state == "cancelling":
                job.state = "cancelled"
                job.finished_at = time.time()
                self._clean_dir(job.dir)
                return
        cmd = self._job_cmd(job, v_enc, a_enc, tmp_out)
        try:
            proc = _spawn(cmd, job.dir, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        except OSError as e:
            with job._lock:
                job.state = "failed"
                job.error = "spawn_failed"
                job.finished_at = time.time()
            return
        job.proc = proc
        with job._lock:
            if job.state == "cancelling":
                _kill_process_group(proc)
        duration_ms = self._probe_duration_ms(job.source_url) if self.opts.ffprobe_bin else 0
        with job._lock:
            job.duration_ms = duration_ms
        last_flush = 0.0
        for raw in proc.stdout:
            line = raw.decode("utf-8", "replace").strip()
            if "=" not in line:
                continue
            k, v = line.split("=", 1)
            if k == "out_time_ms" or k == "out_time_us":
                try:
                    us = int(v)
                except ValueError:
                    continue
                with job._lock:
                    job.out_time_ms = us // 1000
                    if job.duration_ms > 0:
                        job.progress = max(0.0, min(1.0, (us / 1000.0) / job.duration_ms))
            elif k == "speed":
                with job._lock:
                    job.speed = v.strip()
            elif k == "progress" and v.strip() == "end":
                with job._lock:
                    job.progress = 1.0
            now = time.time()
            if now - last_flush > 0.2:
                last_flush = now
                try:
                    with job._lock:
                        job.size = os.path.getsize(tmp_out) if os.path.isfile(tmp_out) else 0
                except OSError:
                    pass
            if job.state == "cancelling":
                _kill_process_group(proc)
                break
        proc.stdout.close()
        rc = proc.wait()
        # Hardware encode failure -> automatic software fallback (only if not cancelled)
        if rc != 0 and v_enc not in ("copy", "libx264") and job.state != "cancelling":
            with job._lock:
                if job.state == "cancelling":
                    job.state = "cancelled"
                    job.finished_at = time.time()
                    self._clean_dir(job.dir)
                    return
            try:
                os.remove(tmp_out)
            except OSError:
                pass
            with job._lock:
                job.fallback_reason = "mediacodec_failed_fallback_x264"
                job.encoder = "libx264"
                job.progress = 0.0
                job.out_time_ms = 0
            proc2 = _spawn(self._job_cmd(job, "libx264", a_enc, tmp_out), job.dir,
                           stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            job.proc = proc2
            for raw in proc2.stdout:
                line = raw.decode("utf-8", "replace").strip()
                if "=" not in line:
                    continue
                k, v = line.split("=", 1)
                if k in ("out_time_ms", "out_time_us"):
                    try:
                        us = int(v)
                    except ValueError:
                        continue
                    with job._lock:
                        job.out_time_ms = us // 1000
                        if job.duration_ms > 0:
                            job.progress = max(0.0, min(1.0, (us / 1000.0) / job.duration_ms))
                elif k == "speed":
                    with job._lock:
                        job.speed = v.strip()
                elif k == "progress" and v.strip() == "end":
                    with job._lock:
                        job.progress = 1.0
                if job.state == "cancelling":
                    _kill_process_group(proc2)
                    break
            proc2.stdout.close()
            rc = proc2.wait()
        with job._lock:
            if job.state == "cancelling":
                job.state = "cancelled"
                job.finished_at = time.time()
                self._clean_dir(job.dir)
                return
            if rc == 0 and os.path.isfile(tmp_out) and os.path.getsize(tmp_out) > 0:
                os.replace(tmp_out, final_out)
                job.state = "completed"
                job.progress = 1.0
                job.size = os.path.getsize(final_out)
                job.finished_at = time.time()
            else:
                job.state = "failed"
                job.error = "ffmpeg_exit_%s" % rc
                job.finished_at = time.time()

    def _probe_duration_ms(self, url):
        try:
            cmd = [self.opts.ffprobe_bin, "-v", "error", "-show_entries", "format=duration",
                   "-of", "default=nw=1:nk=1"]
            if self.opts.source_header:
                cmd += ["-headers", self.opts.source_header]
            cmd += [url]
            rc, out, _ = _run_capture(cmd, timeout=min(8, self.opts.io_timeout_seconds))
            if rc == 0 and out.strip():
                return int(float(out.strip().splitlines()[0]) * 1000)
        except Exception:
            pass
        return 0

    def get_job(self, jid):
        job = self._require_job(jid)
        return job.snapshot()

    def list_jobs(self):
        with self._lock:
            return [j.snapshot() for j in self.jobs.values()]

    def _require_job(self, jid):
        if not ID_RE.match(str(jid or "")):
            raise ApiError(400, "invalid_job_id", "invalid job id")
        with self._lock:
            job = self.jobs.get(jid)
        if not job:
            raise ApiError(404, "job_not_found", "job not found")
        return job

    def cancel_job(self, jid):
        job = self._require_job(jid)
        with job._lock:
            if job.state in ("queued", "running"):
                job.state = "cancelling"
                proc = job.proc
            else:
                proc = None
        if proc is not None:
            _kill_process_group(proc)
        return job.snapshot()

    def delete_job(self, jid):
        job = self._require_job(jid)
        if job.state in ("queued", "running", "cancelling"):
            self.cancel_job(jid)
        with self._lock:
            self.jobs.pop(jid, None)
        _kill_process_group(job.proc)
        self._clean_dir(job.dir)
        return {"ok": True, "id": jid}

    def job_output_path(self, jid):
        job = self._require_job(jid)
        path = os.path.join(job.dir, "output.mp4")
        if job.state != "completed" or not os.path.isfile(path):
            raise ApiError(409, "job_not_ready", "job output not ready")
        return job, path

    # ---------------- cleanup ----------------
    def _clean_dir(self, path):
        try:
            shutil.rmtree(path, ignore_errors=True)
        except Exception:
            pass

    def _janitor_loop(self):
        while not self._stop.wait(1.0):
            try:
                self.cleanup_once()
            except Exception:
                pass

    def cleanup_once(self):
        now = time.time()
        self._expire_sessions(now)
        self._expire_jobs(now)

    def _expire_sessions(self, now):
        expired = []
        with self._lock:
            for sid, sess in list(self.sessions.items()):
                if now - sess.last_access > self.opts.hls_idle_ttl:
                    expired.append(self.sessions.pop(sid))
        for sess in expired:
            self._terminate_session(sess)
        # Remove orphan directories from previous crashes
        hls_root = os.path.join(self.work_dir, "hls")
        if os.path.isdir(hls_root):
            for name in os.listdir(hls_root):
                if not ID_RE.match(name):
                    continue
                with self._lock:
                    active = name in self.sessions
                if active:
                    continue
                full = os.path.join(hls_root, name)
                try:
                    if now - os.path.getmtime(full) > self.opts.hls_idle_ttl:
                        self._clean_dir(full)
                except OSError:
                    pass

    def _expire_jobs(self, now):
        expired = []
        with self._lock:
            for jid, job in list(self.jobs.items()):
                done = job.state in ("completed", "failed", "cancelled")
                ref = job.finished_at or job.created_at
                if done and now - ref > self.opts.job_ttl:
                    expired.append((jid, self.jobs.pop(jid)))
        for _, job in expired:
            self._clean_dir(job.dir)

    def shutdown(self):
        self._stop.set()
        self._cancel_all_hls()
        with self._lock:
            jobs = list(self.jobs.values())
        for j in jobs:
            _kill_process_group(j.proc)


PRSETS_OK = set(PRESETS.keys())


# --------------------------------------------------------------------------- #
# HTTP server
# --------------------------------------------------------------------------- #

def _extract_secret(handler):
    got = handler.headers.get("X-LWT-Internal-Secret") or ""
    if not got:
        auth = handler.headers.get("Authorization") or ""
        if auth.lower().startswith("bearer "):
            got = auth[7:].strip()
    if not got:
        got = handler.headers.get("X-RT-Token") or ""
    return got


class Handler(BaseHTTPRequestHandler):
    server_version = "LWT-RemoteTranscode/1.0"
    protocol_version = "HTTP/1.1"
    manager: Manager = None  # type: ignore

    def log_message(self, fmt, *args):  # silence default logging (no URLs/tokens)
        pass

    def _cors_origin(self):
        origin = (self.headers.get("Origin") or "").strip()
        if not origin:
            return ""
        allowed = getattr(self.manager.opts, "cors_allow_origins", None) or []
        if "*" in allowed:
            return origin
        if origin in allowed:
            return origin
        try:
            u = urlsplit(origin)
            if u.scheme in ("http", "https") and u.netloc:
                netloc = u.netloc.lower()
                host = (u.hostname or "").lower()
                for entry in (self.manager.opts.allow_hosts or []):
                    e = entry.strip().lower()
                    if e == netloc or e == host:
                        return origin
        except Exception:
            pass
        return ""

    def _write_cors_headers(self, origin):
        if not origin:
            return
        self.send_header("Access-Control-Allow-Origin", origin)
        self.send_header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Range")
        self.send_header("Access-Control-Expose-Headers", "Content-Length, Content-Range")
        self.send_header("Vary", "Origin")

    def _send_json(self, status, obj):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        origin = self._cors_origin()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self._write_cors_headers(origin)
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _send_bytes(self, status, ctype, data, cache=False, head_only=False):
        origin = self._cors_origin()
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "private, max-age=3600, immutable" if cache else "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self._write_cors_headers(origin)
        self.end_headers()
        if head_only:
            return
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _authorized(self):
        secret = self.manager.opts.secret
        if not secret:
            return False
        got = _extract_secret(self)
        if not got:
            return False
        return hmac.compare_digest(got.encode("utf-8"), secret.encode("utf-8"))

    def _read_body(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            raise ApiError(400, "invalid_content_length", "invalid content-length")
        if length < 0 or length > MAX_BODY_BYTES:
            raise ApiError(413, "body_too_large", "request body too large")
        raw = self.rfile.read(length) if length else b"{}"
        try:
            body = json.loads(raw.decode("utf-8") or "{}")
        except Exception:
            raise ApiError(400, "invalid_json", "invalid JSON body")
        if not isinstance(body, dict):
            raise ApiError(400, "invalid_json", "JSON object expected")
        return body

    def _dispatch(self, method):
        path = urlsplit(self.path).path
        # Strip optional plugin mount prefix
        for prefix in ("/plugins/remote-transcode",):
            if path.startswith(prefix):
                path = path[len(prefix):] or "/"
        if path == "/health" and method == "GET":
            caps = self.manager.caps.get()
            battery = self.manager.caps.battery()
            resp = {
                "ok": True, "service": "remote-transcode",
                "protocolVersion": PROTOCOL_VERSION,
                "ffmpegAvailable": caps["ffmpeg"]["available"],
                "mediaCodecAvailable": caps["mediaCodec"]["available"],
                "draining": bool(battery and battery.get("draining")),
            }
            if battery is not None:
                resp["battery"] = battery
            return self._send_json(200, resp)
        if not path.startswith("/v1"):
            raise ApiError(404, "not_found", "not found")
        if method == "OPTIONS":
            origin = self._cors_origin()
            self.send_response(204)
            self._write_cors_headers(origin)
            self.send_header("Access-Control-Max-Age", "600")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        hls_media_match = re.match(r"^/v1/hls/sessions/([0-9a-fA-F]{1,32})/(playlist\.m3u8|segments/[^/]+)$", path)
        qs_all = parse_qs(urlparse(self.path).query)
        pt_token = (qs_all.get("pt") or [""])[0].strip()
        via_playback_ticket = False
        if not self._authorized():
            if hls_media_match and method in ("GET", "HEAD") and pt_token:
                req_sid = hls_media_match.group(1).lower()
                if verify_playback_ticket(self.manager.opts.secret, pt_token, req_sid):
                    via_playback_ticket = True
            if not via_playback_ticket:
                self.send_response(401)
                body = json.dumps({"ok": False, "error": "unauthorized"}).encode()
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("WWW-Authenticate", "Bearer")
                self._write_cors_headers(self._cors_origin())
                self.end_headers()
                self.wfile.write(body)
                return
        m = self.manager
        if path == "/v1/capabilities" and method == "GET":
            return self._send_json(200, {"ok": True, **m.caps.get()})
        if path == "/v1/capabilities/refresh" and method == "POST":
            return self._send_json(200, {"ok": True, **m.caps.get(refresh=True)})
        if path == "/v1/hls/sessions" and method == "GET":
            return self._send_json(200, {"ok": True, "sessions": m.list_hls()})
        if path == "/v1/hls/sessions" and method == "POST":
            body = self._read_body()
            return self._send_json(201, {"ok": True, "session": m.create_hls(body)})
        if path == "/v1/hls/session" and method == "POST":
            body = self._read_body()
            return self._send_json(201, {"ok": True, "session": m.create_hls(body)})
        mm = re.match(r"^/v1/hls/sessions/([0-9a-fA-F]{1,32})$", path)
        if mm:
            sid = mm.group(1).lower()
            if method == "GET":
                qs = parse_qs(urlparse(self.path).query)
                wait_ready = (qs.get("wait_ready", ["0"])[0] in ("1", "true", "yes"))
                try:
                    timeout_ms = int(qs.get("timeout_ms", ["6000"])[0])
                except (TypeError, ValueError):
                    timeout_ms = 6000
                return self._send_json(200, {"ok": True, "session": m.get_hls(sid, wait_ready=wait_ready, timeout_ms=timeout_ms)})
            if method == "DELETE":
                return self._send_json(200, m.delete_hls(sid))
        mm = hls_media_match
        if mm and method in ("GET", "HEAD"):
            sid = mm.group(1).lower()
            rest = mm.group(2)
            name = "index.m3u8" if rest == "playlist.m3u8" else rest.split("/", 1)[1]
            ctype, data = m.hls_file(sid, name)
            if name == "index.m3u8" and via_playback_ticket and pt_token:
                data = _rewrite_m3u8_with_ticket(data, pt_token)
            return self._send_bytes(200, ctype, data, cache=(name != "index.m3u8"), head_only=(method == "HEAD"))
        if path == "/v1/jobs" and method == "GET":
            return self._send_json(200, {"ok": True, "jobs": m.list_jobs()})
        if path == "/v1/jobs" and method == "POST":
            body = self._read_body()
            return self._send_json(202, {"ok": True, "job": m.create_job(body)})
        mm = re.match(r"^/v1/jobs/([0-9a-fA-F]{1,32})$", path)
        if mm:
            jid = mm.group(1).lower()
            if method == "GET":
                return self._send_json(200, {"ok": True, "job": m.get_job(jid)})
            if method == "DELETE":
                return self._send_json(200, m.delete_job(jid))
        mm = re.match(r"^/v1/jobs/([0-9a-fA-F]{1,32})/cancel$", path)
        if mm and method == "POST":
            return self._send_json(200, {"ok": True, "job": m.cancel_job(mm.group(1).lower())})
        mm = re.match(r"^/v1/jobs/([0-9a-fA-F]{1,32})/download$", path)
        if mm and method in ("GET", "HEAD"):
            job, file_path = m.job_output_path(mm.group(1).lower())
            size = os.path.getsize(file_path)
            rng = self.headers.get("Range")
            start, end = 0, size - 1
            status = 200
            if rng and rng.startswith("bytes=") and size > 0:
                spec = rng[6:].split(",")[0].strip()
                try:
                    a, b = (spec.split("-", 1) + [""])[:2]
                    if a == "":
                        n = int(b)
                        start, end = max(0, size - n), size - 1
                    else:
                        start = int(a)
                        end = int(b) if b else size - 1
                    if start > end or start >= size:
                        raise ValueError
                    end = min(end, size - 1)
                    status = 206
                except ValueError:
                    self.send_response(416)
                    self.send_header("Content-Range", "bytes */%d" % size)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
            length = end - start + 1 if size else 0
            self.send_response(status)
            self.send_header("Content-Type", "video/mp4")
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Disposition", 'attachment; filename="%s.mp4"' % job.id)
            self.send_header("Content-Length", str(length))
            if status == 206:
                self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
            self.end_headers()
            if method == "HEAD":
                return
            with open(file_path, "rb") as f:
                f.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = f.read(min(65536, remaining))
                    if not chunk:
                        break
                    try:
                        self.wfile.write(chunk)
                    except (BrokenPipeError, ConnectionResetError):
                        break
                    remaining -= len(chunk)
            return
        raise ApiError(404, "not_found", "not found")

    def _handle(self, method):
        try:
            self._dispatch(method)
        except ApiError as e:
            self._send_json(e.status, {"ok": False, "error": e.code, "message": e.message})
        except Exception:
            self._send_json(500, {"ok": False, "error": "internal_error"})

    def do_GET(self):
        self._handle("GET")

    def do_HEAD(self):
        self._handle("HEAD")

    def do_POST(self):
        self._handle("POST")

    def do_DELETE(self):
        self._handle("DELETE")

    def do_OPTIONS(self):
        self._handle("OPTIONS")


def build_server(opts):
    manager = Manager(opts)
    handler = type("BoundHandler", (Handler,), {"manager": manager})
    server = ThreadingHTTPServer((opts.host, opts.port), handler)
    server.daemon_threads = True
    return server, manager


def parse_args(argv=None):
    p = argparse.ArgumentParser(description="LWT remote transcode worker")
    p.add_argument("--host", default=os.environ.get("RT_HOST", "127.0.0.1"))
    p.add_argument("--port", type=int, default=int(os.environ.get("PORT", "18120")))
    p.add_argument("--secret", default=os.environ.get("LWT_INTERNAL_SECRET") or os.environ.get("RT_SECRET", ""))
    p.add_argument("--allow-host", action="append", default=[],
                   help="Allowed source host or host:port (env RT_ALLOW_HOSTS comma separated)")
    p.add_argument("--cors-allow-origin", action="append", default=[],
                   help="Allowed CORS origins for direct playback (env RT_CORS_ALLOW_ORIGINS comma separated)")
    p.add_argument("--allow-loopback", action="store_true", default=os.environ.get("RT_ALLOW_LOOPBACK", "") == "1")
    p.add_argument("--work-dir", default=os.environ.get("RT_WORK_DIR", os.path.join(os.path.dirname(os.path.abspath(__file__)), "run", "work")))
    p.add_argument("--ffmpeg", dest="ffmpeg_bin", default=os.environ.get("RT_FFMPEG_BIN", "ffmpeg"))
    p.add_argument("--ffprobe", dest="ffprobe_bin", default=os.environ.get("RT_FFPROBE_BIN", "ffprobe"))
    p.add_argument("--source-header", default=os.environ.get("RT_SOURCE_HEADER", ""),
                   help="Optional HTTP header line injected for source requests (e.g. Authorization)")
    p.add_argument("--hls-idle-ttl", type=float, default=float(os.environ.get("RT_HLS_IDLE_TTL", "60")))
    p.add_argument("--job-ttl", type=float, default=float(os.environ.get("RT_JOB_TTL", "1800")))
    p.add_argument("--max-jobs", type=int, default=int(os.environ.get("RT_MAX_JOBS", "1")))
    p.add_argument("--max-hls-sessions", type=int,
                   default=int(os.environ.get("RT_MAX_HLS_SESSIONS", "2")))
    p.add_argument("--first-segment-timeout", type=float, default=float(os.environ.get("RT_FIRST_SEGMENT_TIMEOUT", "25")))
    p.add_argument("--io-timeout-seconds", type=int, default=int(os.environ.get("RT_IO_TIMEOUT_SECONDS", "30")))
    opts = p.parse_args(argv)
    opts.max_hls_sessions = max(1, int(opts.max_hls_sessions))
    # Load LWT declarative plugin config.json if present (fallback when RT_* env vars are not set)
    cfg_data = {}
    base_dir = os.path.dirname(os.path.abspath(__file__))
    for cand in (
        os.path.join(os.environ.get("LWT_DATA_DIR", ""), "config.json"),
        os.path.join(os.environ.get("LWT_STORAGE_DIR", ""), "config.json"),
        os.path.join(opts.work_dir, "config.json"),
        os.path.join(base_dir, "config.json"),
        os.path.join(base_dir, "storage", "config.json"),
    ):
        if cand and os.path.isfile(cand):
            try:
                with open(cand, "r", encoding="utf-8") as cf:
                    loaded = json.load(cf)
                if isinstance(loaded, dict):
                    cfg_data = loaded
                    break
            except Exception:
                pass
    env_hosts = [h.strip() for h in os.environ.get("RT_ALLOW_HOSTS", "").split(",") if h.strip()]
    cfg_hosts = [h.strip() for h in str(cfg_data.get("allowHosts") or "").split(",") if h.strip()]
    opts.allow_hosts = list(opts.allow_host or []) + env_hosts + [h for h in cfg_hosts if h not in env_hosts]
    env_cors = [o.strip() for o in os.environ.get("RT_CORS_ALLOW_ORIGINS", "").split(",") if o.strip()]
    cfg_cors = [o.strip() for o in str(cfg_data.get("corsAllowOrigins") or "").split(",") if o.strip()]
    opts.cors_allow_origins = list(opts.cors_allow_origin or []) + env_cors + [o for o in cfg_cors if o not in env_cors]
    if not opts.allow_loopback and cfg_data.get("allowLoopback") is True:
        opts.allow_loopback = True
    if "RT_HLS_IDLE_TTL" not in os.environ and cfg_data.get("hlsIdleTtlSeconds"):
        try:
            opts.hls_idle_ttl = float(cfg_data["hlsIdleTtlSeconds"])
        except (TypeError, ValueError):
            pass
    if "RT_JOB_TTL" not in os.environ and cfg_data.get("jobTtlSeconds"):
        try:
            opts.job_ttl = float(cfg_data["jobTtlSeconds"])
        except (TypeError, ValueError):
            pass
    if "RT_MAX_JOBS" not in os.environ and cfg_data.get("maxJobs"):
        try:
            opts.max_jobs = max(1, int(cfg_data["maxJobs"]))
        except (TypeError, ValueError):
            pass
    return opts


def main(argv=None):
    opts = parse_args(argv)
    if not opts.secret:
        sys.stderr.write("remote-transcode worker: secret is required (--secret or LWT_INTERNAL_SECRET)\n")
        return 2
    if not opts.allow_hosts:
        sys.stderr.write("remote-transcode worker: at least one --allow-host is required\n")
        return 2
    server, manager = build_server(opts)
    threading.Thread(target=manager.caps.get, name="caps-warmup", daemon=True).start()
    sys.stderr.write("remote-transcode worker listening on %s:%d (protocol v%d)\n" % (opts.host, opts.port, PROTOCOL_VERSION))
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        pass
    finally:
        manager.shutdown()
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
