#!/usr/bin/env python3
"""
Prism Inference Python ASR 内部微服务（标准库零重框架依赖）：
- GET  /internal/health      -> 汇报显存设备、模型加载状态与热词能力
- POST /internal/transcribe  -> 统一转码（ffmpeg -> 16kHz 单声道 WAV）+ FunASR SeACo 动态热词转写

环境变量：
- ASR_PORT=8081
- ASR_HOST=127.0.0.1
- PRISM_PYTHON_ASR_BACKEND=funasr | mock
- PRISM_ASR_WARMUP=1
"""
from __future__ import annotations

import base64
import binascii
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, Tuple

_ASR_DIR = os.path.dirname(os.path.abspath(__file__))
if _ASR_DIR not in sys.path:
    sys.path.insert(0, _ASR_DIR)

from backends.funasr_backend import FunAsrSeacoBackend
from backends.mock_backend import MockAsrBackend


def decode_audio_b64(raw_b64: str) -> bytes:
    cleaned = raw_b64.strip()
    if "," in cleaned and cleaned.lower().startswith("data:"):
        cleaned = cleaned.split(",", 1)[1].strip()
    try:
        return base64.b64decode(cleaned, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("audioBase64 不是合法的 Base64 编码") from exc


def is_16k_mono_pcm_wav(wav_path: str) -> bool:
    try:
        with wave.open(wav_path, "rb") as w:
            return (
                w.getnchannels() == 1
                and w.getframerate() == 16000
                and w.getsampwidth() == 2
                and w.getcomptype() == "NONE"
            )
    except Exception:
        return False


def ensure_16k_mono_wav(raw_bytes: bytes, tmp_dir: str, mime_type: str = "") -> Tuple[str, float]:
    """统一将浏览器 webm / iOS mp4 / 微信 mp3 及非 16k 单声道 WAV 转为 16kHz 单声道 16-bit PCM WAV。"""
    ext = ".bin"
    mt = (mime_type or "").lower()
    if "wav" in mt:
        ext = ".wav"
    elif "webm" in mt:
        ext = ".webm"
    elif "mp4" in mt or "m4a" in mt:
        ext = ".m4a"
    elif "mpeg" in mt or "mp3" in mt:
        ext = ".mp3"
    elif "ogg" in mt:
        ext = ".ogg"

    src_path = os.path.join(tmp_dir, f"in{ext}")
    wav_path = os.path.join(tmp_dir, "norm_16k.wav")
    with open(src_path, "wb") as f:
        f.write(raw_bytes)

    already_16k_mono_wav = ext == ".wav" and raw_bytes[:4] == b"RIFF" and is_16k_mono_pcm_wav(src_path)
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg and not already_16k_mono_wav:
        proc = subprocess.run(
            [
                ffmpeg,
                "-y",
                "-loglevel",
                "error",
                "-i",
                src_path,
                "-ac",
                "1",
                "-ar",
                "16000",
                "-sample_fmt",
                "s16",
                "-f",
                "wav",
                wav_path,
            ],
            capture_output=True,
            timeout=25,
            check=False,
        )
        if proc.returncode != 0 or not os.path.exists(wav_path):
            err = proc.stderr.decode("utf-8", errors="ignore").strip()
            raise RuntimeError(f"音频转码失败：{err or 'ffmpeg exit ' + str(proc.returncode)}")
        target = wav_path
    else:
        target = src_path

    duration_sec = 0.0
    try:
        with wave.open(target, "rb") as w:
            frames = w.getnframes()
            rate = w.getframerate() or 16000
            duration_sec = round(frames / float(rate), 2)
    except Exception:
        duration_sec = 0.0

    max_duration_sec = float(os.environ.get("PRISM_ASR_MAX_DURATION_SEC", "120"))
    if max_duration_sec > 0 and duration_sec > max_duration_sec:
        raise ValueError(f"音频时长 ({duration_sec}s) 超出上限 ({int(max_duration_sec)}s)")

    return target, duration_sec


def create_asr_backend(backend_name: str):
    name = (backend_name or "funasr").strip().lower()
    if name == "mock":
        return MockAsrBackend()
    return FunAsrSeacoBackend()


def create_asr_http_server(host: str = "127.0.0.1", port: int = 8081, backend=None):
    engine = backend or create_asr_backend(os.environ.get("PRISM_PYTHON_ASR_BACKEND", "funasr"))
    infer_lock = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            # 保持结构化安静日志，不泄露路径外噪音
            return

        def _send_json(self, status: int, payload: Dict[str, Any]) -> None:
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self) -> None:
            parsed = urllib.parse.urlsplit(self.path)
            if parsed.path == "/internal/health":
                health = engine.health()
                strict = urllib.parse.parse_qs(parsed.query).get("strict", ["0"])[0] == "1"
                ready = bool(health.get("ready"))
                status = 503 if (strict and not ready) else 200
                self._send_json(status, {"ok": (not strict) or ready, **health})
                return
            self._send_json(404, {"ok": False, "error": "Not Found"})

        def do_POST(self) -> None:
            if urllib.parse.urlsplit(self.path).path != "/internal/transcribe":
                self._send_json(404, {"ok": False, "error": "Not Found"})
                return
            t0 = time.monotonic()
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length <= 0 or length > 20 * 1024 * 1024:
                    self._send_json(400, {"ok": False, "error": "音频请求体为空或超出 20MB 限制"})
                    return
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                audio_b64 = str(body.get("audioBase64") or "").strip()
                if not audio_b64:
                    self._send_json(400, {"ok": False, "error": "缺少 audioBase64"})
                    return
                raw_bytes = decode_audio_b64(audio_b64)
                hotwords = body.get("hotwords") if isinstance(body.get("hotwords"), list) else []
                mime_type = str(body.get("mimeType") or "audio/webm")

                with tempfile.TemporaryDirectory(prefix="prism_asr_") as tmp_dir:
                    wav_path, duration_sec = ensure_16k_mono_wav(raw_bytes, tmp_dir, mime_type)
                    with infer_lock:
                        out = engine.transcribe_wav(wav_path, hotwords=hotwords)

                out["ok"] = True
                out["durationSec"] = duration_sec
                out["elapsedMs"] = int((time.monotonic() - t0) * 1000)
                self._send_json(200, out)
            except (ValueError, json.JSONDecodeError) as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})

    server = ThreadingHTTPServer((host, port), Handler)
    return server, engine


def main() -> None:
    host = os.environ.get("ASR_HOST", "127.0.0.1")
    port = int(os.environ.get("ASR_PORT", "8081"))
    server, engine = create_asr_http_server(host=host, port=port)

    def _run_warmup() -> None:
        try:
            engine.warmup()
            print(json.dumps({"ts": time.time(), "event": "warmup_ready", **engine.health()}), flush=True)
        except Exception as exc:
            print(json.dumps({"ts": time.time(), "event": "warmup_failed", "error": str(exc)}), flush=True)

    if os.environ.get("PRISM_ASR_WARMUP", "1") == "1":
        if os.environ.get("PRISM_ASR_WARMUP_ASYNC", "0") == "1":
            threading.Thread(target=_run_warmup, daemon=True, name="prism-asr-warmup").start()
        else:
            _run_warmup()

    print(
        json.dumps({"ts": time.time(), "event": "asr_listening", "host": host, "port": port, **engine.health()}),
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
