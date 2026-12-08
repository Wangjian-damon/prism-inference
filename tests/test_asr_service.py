"""Python ASR 微服务单元测试（零外部依赖，兼容 Python 3.10~3.15）。"""
from __future__ import annotations

import base64
import io
import json
import os
import shutil
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
import wave

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ASR_DIR = os.path.join(ROOT, "asr")
if ASR_DIR not in sys.path:
    sys.path.insert(0, ASR_DIR)

from server import create_asr_http_server, ensure_16k_mono_wav  # noqa: E402
from backends.mock_backend import MockAsrBackend  # noqa: E402
from backends.funasr_streaming_backend import FunAsrStreamingBackend  # noqa: E402


def make_wav_bytes(duration_sec: float = 0.15, sample_rate: int = 16000, channels: int = 1) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(2)
        w.setframerate(sample_rate)
        w.writeframes(b"\x00\x00" * channels * int(sample_rate * duration_sec))
    return buf.getvalue()


def make_wav_base64(duration_sec: float = 0.15, sample_rate: int = 16000, channels: int = 1) -> str:
    return base64.b64encode(make_wav_bytes(duration_sec, sample_rate, channels)).decode("ascii")


class NotReadyBackend(MockAsrBackend):
    def health(self):
        return {
            "ready": False,
            "backend": "not-ready-mock",
            "model": "mock-v1",
            "device": "cpu",
        }


class TestPythonAsrService(unittest.TestCase):
    def setUp(self) -> None:
        self.server, self.engine = create_asr_http_server(
            host="127.0.0.1", port=0, backend=MockAsrBackend()
        )
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def test_health_endpoint(self) -> None:
        with urllib.request.urlopen(f"http://127.0.0.1:{self.port}/internal/health") as resp:
            self.assertEqual(resp.status, 200)
            data = json.loads(resp.read().decode("utf-8"))
            self.assertTrue(data["ok"])
            self.assertTrue(data["ready"])
            self.assertEqual(data["backend"], "python-mock")

    def test_transcribe_wav_and_hotwords(self) -> None:
        payload = json.dumps(
            {
                "audioBase64": make_wav_base64(0.25),
                "mimeType": "audio/wav",
                "hotwords": ["华发新城", "按揭房", "公务员"],
            }
        ).encode("utf-8")
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/internal/transcribe",
            data=payload,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req) as resp:
            self.assertEqual(resp.status, 200)
            data = json.loads(resp.read().decode("utf-8"))
            self.assertTrue(data["ok"])
            self.assertEqual(data["hotwordsApplied"], 3)
            self.assertAlmostEqual(data["durationSec"], 0.25, places=2)
            self.assertIn("林小禾", data["text"])

    def test_missing_audio_returns_400(self) -> None:
        payload = json.dumps({"mimeType": "audio/wav"}).encode("utf-8")
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/internal/transcribe",
            data=payload,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(req)
        try:
            self.assertEqual(ctx.exception.code, 400)
        finally:
            ctx.exception.close()

    def test_strict_health_returns_503_when_not_ready(self) -> None:
        srv, _ = create_asr_http_server(host="127.0.0.1", port=0, backend=NotReadyBackend())
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/internal/health") as resp:
                self.assertEqual(resp.status, 200)
                data = json.loads(resp.read().decode("utf-8"))
                self.assertFalse(data["ready"])

            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(f"http://127.0.0.1:{port}/internal/health?strict=1")
            try:
                self.assertEqual(ctx.exception.code, 503)
            finally:
                ctx.exception.close()
        finally:
            srv.shutdown()
            srv.server_close()

    def test_non_16k_stereo_wav_is_resampled_when_ffmpeg_present(self) -> None:
        if not shutil.which("ffmpeg"):
            self.skipTest("ffmpeg not installed in test environment")
        raw = make_wav_bytes(duration_sec=0.2, sample_rate=44100, channels=2)
        with tempfile.TemporaryDirectory(prefix="prism_test_resample_") as tmp_dir:
            out_path, dur = ensure_16k_mono_wav(raw, tmp_dir, "audio/wav")
            with wave.open(out_path, "rb") as w:
                self.assertEqual(w.getnchannels(), 1)
                self.assertEqual(w.getframerate(), 16000)
                self.assertEqual(w.getsampwidth(), 2)
            self.assertAlmostEqual(dur, 0.2, places=1)

    def test_invalid_base64_and_overlong_audio_return_400(self) -> None:
        bad_payload = json.dumps({"audioBase64": "!!!not_base64!!!", "mimeType": "audio/wav"}).encode("utf-8")
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/internal/transcribe",
            data=bad_payload,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(req)
        try:
            self.assertEqual(ctx.exception.code, 400)
        finally:
            ctx.exception.close()

        prev = os.environ.get("PRISM_ASR_MAX_DURATION_SEC")
        os.environ["PRISM_ASR_MAX_DURATION_SEC"] = "1"
        try:
            long_payload = json.dumps(
                {"audioBase64": make_wav_base64(duration_sec=1.5), "mimeType": "audio/wav"}
            ).encode("utf-8")
            req2 = urllib.request.Request(
                f"http://127.0.0.1:{self.port}/internal/transcribe",
                data=long_payload,
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with self.assertRaises(urllib.error.HTTPError) as ctx2:
                urllib.request.urlopen(req2)
            try:
                self.assertEqual(ctx2.exception.code, 400)
            finally:
                ctx2.exception.close()
        finally:
            if prev is None:
                os.environ.pop("PRISM_ASR_MAX_DURATION_SEC", None)
            else:
                os.environ["PRISM_ASR_MAX_DURATION_SEC"] = prev

    def test_funasr_streaming_session_stateful_chunks_and_reset(self) -> None:
        class StubStreamingModel:
            def generate(self, input, cache, is_final, **kwargs):
                step = cache.get("step", 0) + 1
                cache["step"] = step
                return [{"text": "按揭房" if is_final else f"片段{step}"}]

        backend = FunAsrStreamingBackend(device="cpu", model=StubStreamingModel())
        self.assertTrue(backend.health()["ready"])
        session = backend.create_session()

        r1 = session.feed_pcm16(b"\x00\x00" * 1600, is_final=False)
        self.assertEqual(r1["text"], "片段1")
        self.assertFalse(r1["isFinal"])

        r2 = session.feed_pcm16(b"\x00\x00" * 1600, is_final=True)
        self.assertEqual(r2["text"], "片段1按揭房")
        self.assertTrue(r2["isFinal"])
        self.assertEqual(session.cache, {})


if __name__ == "__main__":
    unittest.main()
