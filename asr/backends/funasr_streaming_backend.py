"""
V2 实时流式语音识别后端（面向 24GB GPU 承接 prism-live 全双工对话）：
- 增量出字：基于 FunASR `paraformer-zh-streaming`（600ms 步长，有状态 `cache` 增量解码）；
- 句尾精修（可选）：在 `is_final=True` 且存在表单/企业热词时，交由 `FunAsrSeacoBackend` 做声学热词二次精修。
"""
from __future__ import annotations

import os
import threading
from typing import Any, Dict, List, Optional


DEFAULT_STREAMING_MODEL = os.environ.get("PRISM_FUNASR_STREAMING_MODEL", "paraformer-zh-streaming")


class FunAsrStreamingSession:
    """单路流式识别会话状态（持有 FunASR 编码器/解码器增量 cache）。"""

    def __init__(
        self,
        backend: "FunAsrStreamingBackend",
        chunk_size: Optional[List[int]] = None,
        encoder_chunk_look_back: int = 4,
        decoder_chunk_look_back: int = 1,
    ) -> None:
        self._backend = backend
        self.chunk_size = chunk_size or [0, 10, 5]  # 600ms chunk stride
        self.encoder_chunk_look_back = encoder_chunk_look_back
        self.decoder_chunk_look_back = decoder_chunk_look_back
        self.cache: Dict[str, Any] = {}
        self.chunks_text: List[str] = []

    def feed_pcm16(self, pcm16_bytes: bytes, is_final: bool = False) -> Dict[str, Any]:
        """输入 16kHz 单声道 PCM16LE 字节帧，返回增量片段与累计文本。"""
        delta = self._backend.decode_chunk(
            pcm16_bytes=pcm16_bytes,
            cache=self.cache,
            is_final=is_final,
            chunk_size=self.chunk_size,
            encoder_chunk_look_back=self.encoder_chunk_look_back,
            decoder_chunk_look_back=self.decoder_chunk_look_back,
        )
        if delta:
            self.chunks_text.append(delta)
        text = "".join(self.chunks_text).strip()
        if is_final:
            self.reset()
        return {"delta": delta, "text": text, "isFinal": is_final}

    def reset(self) -> None:
        self.cache.clear()
        self.chunks_text.clear()


class FunAsrStreamingBackend:
    """线程安全的 FunASR Streaming 推理引擎封装（支持注入模型以便无 GPU 单测）。"""

    def __init__(self, model_id: str = DEFAULT_STREAMING_MODEL, device: Optional[str] = None, model: Any = None) -> None:
        self.model_id = model_id
        self.device = device or self._detect_device()
        self._model = model
        self._load_error: Optional[str] = None
        self._load_lock = threading.Lock()

    @staticmethod
    def _detect_device() -> str:
        forced = os.environ.get("PRISM_ASR_DEVICE", "").strip()
        if forced:
            return forced
        try:
            import torch  # type: ignore

            if torch.cuda.is_available():
                return "cuda:0"
        except Exception:
            pass
        return "cpu"

    def warmup(self) -> None:
        if self._model is not None:
            return
        with self._load_lock:
            if self._model is not None:
                return
            try:
                from funasr import AutoModel  # type: ignore

                self._model = AutoModel(model=self.model_id, device=self.device, disable_update=True)
                self._load_error = None
            except Exception as exc:
                self._load_error = str(exc)
                raise

    def health(self) -> Dict[str, Any]:
        return {
            "ready": self._model is not None and self._load_error is None,
            "backend": "funasr-streaming",
            "model": self.model_id,
            "device": self.device,
            **({"error": self._load_error} if self._load_error else {}),
        }

    def create_session(self, chunk_size: Optional[List[int]] = None) -> FunAsrStreamingSession:
        return FunAsrStreamingSession(self, chunk_size=chunk_size)

    def decode_chunk(
        self,
        pcm16_bytes: bytes,
        cache: Dict[str, Any],
        is_final: bool,
        chunk_size: List[int],
        encoder_chunk_look_back: int,
        decoder_chunk_look_back: int,
    ) -> str:
        if self._model is None:
            self.warmup()
        if not pcm16_bytes and not is_final:
            return ""
        try:
            import numpy as np  # type: ignore

            speech = np.frombuffer(pcm16_bytes, dtype=np.int16).astype(np.float32) / 32768.0
        except ImportError:
            import array

            samples = array.array("h")
            samples.frombytes(pcm16_bytes)
            speech = [s / 32768.0 for s in samples]

        res = self._model.generate(
            input=speech,
            cache=cache,
            is_final=is_final,
            chunk_size=chunk_size,
            encoder_chunk_look_back=encoder_chunk_look_back,
            decoder_chunk_look_back=decoder_chunk_look_back,
        )
        if isinstance(res, list) and len(res) > 0:
            first = res[0]
            if isinstance(first, dict):
                return str(first.get("text", "")).strip()
            return str(first).strip()
        return ""
