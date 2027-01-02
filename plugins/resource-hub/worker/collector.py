"""Local-only video collector. Requires a separately enforced egress policy."""
import html
from http.server import BaseHTTPRequestHandler
import ipaddress
import json
import os
from pathlib import Path
import re
import resource
import signal
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urlsplit

VIDEO = re.compile(
    r"https://www\.(?:youtube\.com/watch\?v=[a-zA-Z0-9_-]{11}"
    r"|bilibili\.com/video/BV[a-zA-Z0-9]{10}(?:\?p=[1-9][0-9]{0,3})?"
    r"|douyin\.com/video/[0-9]{1,24})"
)
LANGUAGES = ("ai-zh", "zh-Hans", "zh-CN", "zh", "zh-Hant", "en", "en-US")
MAX_SECONDS = 900
MAX_FILE = 32 << 20


class Error(Exception):
    def __init__(self, status, code):
        self.status, self.code = status, code


def result(lines, language, method, meta=None):
    text = "\n".join(lines).strip()
    if not text:
        raise Error(422, "NO_TRANSCRIPT")
    if len(text.encode()) > 1 << 20:
        raise Error(422, "TEXT_TOO_LARGE")
    if not isinstance(language, str) or not re.fullmatch("[a-zA-Z-]{1,32}", language):
        raise Error(503, "INVALID_LANGUAGE")
    out = dict(text=text, language=language, method=method)
    if meta:
        out.update(meta)
    return out


def checked(path, limit=MAX_FILE):
    if path.is_symlink() or not path.is_file() or not 0 < path.stat().st_size <= limit:
        raise Error(503, "BAD_ARTIFACT")
    return path


def subtitles(path):
    raw = checked(path, 2 << 20).read_text(encoding="utf-8-sig")
    for block in re.split(r"\n[ \t]*\n", raw):
        lines = block.splitlines()
        for i, line in enumerate(lines[:2]):
            cue = re.match(r"((?:\d\d:)?\d\d:\d\d[.,]\d{3})\s+-->", line)
            if cue:
                body = html.unescape(re.sub(r"<[^>]+>", "", " ".join(lines[i+1:]))).strip()
                if body:
                    yield f"[{cue[1].replace(',', '.')}] {body}"
                break


def transcript(data, offset=0):
    for seg in data["segments"]:
        start = int(float(seg["start"]) * 1000)
        if not 0 <= start <= MAX_SECONDS * 1000 or not isinstance(seg["text"], str):
            raise Error(503, "INVALID_TRANSCRIPT")
        if seg["text"].strip():
            start += offset * 1000
        yield f"[{start//3600000:02}:{start//60000%60:02}:{start//1000%60:02}.{start%1000:03}] {seg['text'].strip()}"


class Collector:
    def __init__(self, config):
        self.config = config
        self.duration_limit = config.get("maxDurationSeconds", MAX_SECONDS)
        self.timeout = config.get("timeoutSeconds", 300)
        if not 1 <= self.duration_limit <= 3600 or not 1 <= self.timeout <= 3600:
            raise ValueError("invalid limits")
        self.lock = threading.Lock()

    def tool(self, key):
        path = Path(self.config.get(key, ""))
        if not path.is_absolute() or not path.is_file() or (key != "model" and not os.access(path, os.X_OK)):
            raise Error(503, "MISSING_DEPENDENCY")
        return str(path)

    def proxy(self):
        if self.config.get("egress") == "direct":
            return ""
        value = self.config.get("proxy", "")
        try:
            proxy = urlsplit(value)
            if (self.config.get("egress") == "isolated-allowlist-proxy" and proxy.port
                    and value == f"http://{ipaddress.IPv4Address(proxy.hostname)}:{proxy.port}"):
                return value
        except (ValueError, TypeError):
            pass
        raise Error(503, "EGRESS_NOT_CONFIGURED")

    def cookies(self):
        raw = self.config.get("cookiesFile", "")
        if not raw:
            return ""
        path = Path(raw)
        if not path.is_absolute() or path.is_symlink() or not path.is_file():
            raise Error(503, "MISSING_DEPENDENCY")
        return str(path)

    def invoke(self, args, root, deadline):
        left = deadline - time.monotonic()
        if left <= 0:
            raise Error(503, "TIMEOUT")
        env = {"HOME":str(root), "TMPDIR":str(root), "PATH":"/usr/bin:/bin", "LANG":"C.UTF-8"}
        proxy = self.proxy()
        if proxy:
            env["HTTPS_PROXY"] = proxy
            env["HTTP_PROXY"] = proxy
        with tempfile.TemporaryFile(dir=root) as log:
            proc = subprocess.Popen(args, cwd=root, env=env, start_new_session=True,
                                    stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.DEVNULL)
            try:
                proc.wait(timeout=left)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                proc.wait()
                raise Error(503, "TIMEOUT")
            if proc.returncode:
                raise Error(503, "TOOL_FAILED")
            log.seek(0)
            return log.read(2048).decode("utf-8", "replace").strip()

    def collect(self, req):
        if (not isinstance(req, dict) or not {"url", "allowTranscription"} <= req.keys() <= {"url", "allowTranscription", "allowVisual"}
                or not isinstance(req["url"], str) or not VIDEO.fullmatch(req["url"])
                or type(req["allowTranscription"]) is not bool or type(req.get("allowVisual", False)) is not bool):
            raise Error(400, "INVALID_INPUT")
        if not self.lock.acquire(False):
            raise Error(503, "BUSY")
        try:
            with tempfile.TemporaryDirectory() as directory:
                return self.process(Path(directory), req, time.monotonic() + self.timeout)
        finally:
            self.lock.release()

    def process(self, root, req, deadline):
        proxy = self.proxy()
        cookies = self.cookies()
        base = [self.tool("ytDlp"), "--ignore-config", "--no-plugin-dirs", "--no-cache-dir"]
        if proxy:
            base.extend(["--proxy", proxy])
        if cookies:
            base.extend(["--cookies", cookies])
        base.extend(["--socket-timeout", "10", "--retries", "1", "--no-playlist",
                "--max-filesize", str(MAX_FILE), "--no-progress",
                "--no-js-runtimes", "--downloader", "native", "--fixup", "never"])

        def fetch(*options):
            return self.invoke([*base, *options, "--", req["url"]], root, deadline)

        probe = fetch("--simulate", "--print", "%(duration)s\n%(title)s\n%(uploader)s")
        probe_lines = probe.splitlines()
        duration = probe_lines[0].strip() if probe_lines else ""
        if not re.fullmatch(r"\d{1,6}(?:\.\d+)?", duration) or not 0 < float(duration) <= self.duration_limit:
            raise Error(422, "DURATION_UNSUPPORTED")
        meta = {"durationSeconds": int(float(duration) + 0.5)}
        if len(probe_lines) > 1 and probe_lines[1].strip() and probe_lines[1].strip() != "NA":
            meta["title"] = probe_lines[1].strip()[:200]
        if len(probe_lines) > 2 and probe_lines[2].strip() and probe_lines[2].strip() != "NA":
            meta["uploader"] = probe_lines[2].strip()[:120]
        fetch("--skip-download", "--write-subs", "--write-auto-subs", "--sub-format", "vtt/srt",
              "--sub-langs", ",".join(LANGUAGES), "-o", "media.%(ext)s")
        lines, language, methods = [], "und", []
        for lang in LANGUAGES:
            for ext in ("vtt", "srt"):
                path = root / f"media.{lang}.{ext}"
                if path.exists():
                    lines = list(subtitles(path))
                    if lines:
                        language = lang
                        methods.append("subtitle")
                        break
            if lines:
                break
        seconds = int(float(duration) + .999999)
        if not lines and req["allowTranscription"]:
            ffmpeg, whisper, model = map(self.tool, ("ffmpeg", "whisper", "model"))
            fetch("-f", "bestaudio[protocol=https]/worst[protocol=https]", "-o", "audio.mp4")
            checked(root / "audio.mp4")
            for offset in range(0, seconds, MAX_SECONDS):
                self.invoke([ffmpeg, "-nostdin", "-n", "-protocol_whitelist", "file", "-ss", str(offset),
                             "-i", "audio.mp4", "-t", str(min(MAX_SECONDS, seconds-offset)),
                             "-vn", "-ac", "1", "-ar", "16000", "speech.wav"], root, deadline)
                checked(root / "speech.wav")
                self.invoke([whisper, "speech.wav", "--model", model, "--output_format", "json",
                             "--device", "cpu", "--fp16", "False", "--verbose", "False"], root, deadline)
                data = json.loads(checked(root / "speech.json", 4 << 20).read_bytes())
                lines.extend(transcript(data, offset))
                language = data["language"]
                (root / "speech.wav").unlink()
                (root / "speech.json").unlink()
            if lines:
                methods.append("whisper")
        if req.get("allowVisual"):
            ffmpeg, ocr = map(self.tool, ("ffmpeg", "tesseract"))
            fetch("-f", "worstvideo[protocol=https]/worst[protocol=https]", "-o", "video.mp4")
            checked(root / "video.mp4")
            seen = set()
            for t in range(0, seconds, max(30, (seconds + 29)//30)):
                self.invoke([ffmpeg, "-nostdin", "-n", "-protocol_whitelist", "file", "-ss", str(t),
                             "-i", "video.mp4", "-frames:v", "1", "-vf", "scale=1280:-2", "frame.png"],
                            root, deadline)
                checked(root / "frame.png", 8 << 20)
                self.invoke([ocr, "frame.png", "visual", "-l", "chi_sim+eng", "--psm", "11"], root, deadline)
                path = root / "visual.txt"
                if path.is_symlink() or not path.is_file() or path.stat().st_size > 65536:
                    raise Error(503, "BAD_OCR_OUTPUT")
                text = " ".join(path.read_text(encoding="utf-8").split())
                if text and text not in seen:
                    seen.add(text)
                    lines.append(f"[{t//3600:02}:{t//60%60:02}:{t%60:02}.000] [OCR] {text}")
                path.unlink()
                (root / "frame.png").unlink()
            if seen:
                methods.append("ocr")
                lines.sort(key=lambda line: line[1:line.index("]")].rjust(12, "0"))
        if not lines:
            raise Error(422, "NO_SUBTITLES")
        return result(lines, language, "+".join(methods), meta)


class Handler(BaseHTTPRequestHandler):
    timeout = 10

    def log_message(self, *args):
        pass

    def do_POST(self):
        try:
            if self.path != "/collect":
                raise Error(404, "NOT_FOUND")
            length = self.headers.get("Content-Length", "")
            if not re.fullmatch(r"[0-9]{1,4}", length) or not 0 < int(length) <= 2048 or "Transfer-Encoding" in self.headers:
                raise Error(400, "BAD_LENGTH")
            try:
                req = json.loads(self.rfile.read(int(length)))
            except (ValueError, RecursionError):
                raise Error(400, "BAD_JSON")
            status, data = 200, self.server.collector.collect(req)
        except Error as exc:
            status, data = exc.status, {"error":exc.code}
        except (OSError, TypeError, KeyError, ValueError, RecursionError, OverflowError):
            status, data = 503, {"error":"COLLECTION_FAILED"}
        body = json.dumps(data, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    os.umask(0o077)
    resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_FILE, MAX_FILE))
    config = json.loads(Path(sys.argv[1]).read_bytes())
    with socketserver.ThreadingUnixStreamServer(sys.argv[2], Handler) as server:
        server.collector = Collector(config)
        server.serve_forever()
