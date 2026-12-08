"""
Linux NVIDIA GPU / Google Cloud Run L4 生产主力语音后端：
基于阿里开源工业级 FunASR SeACo-Paraformer-Large + FSMN-VAD + CT-Punc，
原生支持 `hotword` 动态声学热词偏置（将当前 FormSchema 选项与地名实时灌入解码器）。
"""
from __future__ import annotations

import os
import threading
import time
from typing import Any, Dict, List, Optional


DEFAULT_MODEL = os.environ.get(
    "PRISM_FUNASR_MODEL",
    "iic/speech_seaco_paraformer_large_asr_nat-zh-cn-16k-common-vocab8404-pytorch",
)
DEFAULT_VAD = os.environ.get("PRISM_FUNASR_VAD", "fsmn-vad")
DEFAULT_PUNC = os.environ.get("PRISM_FUNASR_PUNC", "ct-punc")


class FunAsrSeacoBackend:
    """支持 CUDA 自动加速与动态表单热词的 FunASR SeACo 推理引擎。"""

    def __init__(
        self,
        model_id: str = DEFAULT_MODEL,
        vad_model: str = DEFAULT_VAD,
        punc_model: str = DEFAULT_PUNC,
        device: Optional[str] = None,
    ) -> None:
        self.model_id = model_id
        self.vad_model = vad_model
        self.punc_model = punc_model
        self.device = device or self._detect_device()
        self._model = None
        self._load_error: Optional[str] = None
        self._loading = False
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
        """启动时预加载权重进显存，避免首条语音请求冷启动超时（线程安全防重复加载）。"""
        if self._model is not None:
            return
        with self._load_lock:
            if self._model is not None:
                return
            self._loading = True
            try:
                from funasr import AutoModel  # type: ignore

                self._model = AutoModel(
                    model=self.model_id,
                    vad_model=self.vad_model,
                    punc_model=self.punc_model,
                    device=self.device,
                    disable_update=True,
                )
                self._load_error = None
            except Exception as exc:
                self._load_error = str(exc)
                raise
            finally:
                self._loading = False

    def health(self) -> Dict[str, Any]:
        return {
            "ready": self._model is not None and self._load_error is None,
            "loading": self._loading,
            "backend": "funasr-seaco",
            "model": self.model_id,
            "device": self.device,
            "hotwordBiasing": "native-seaco",
            **({"error": self._load_error} if self._load_error else {}),
        }

    def transcribe_wav(self, wav_path: str, hotwords: Optional[List[str]] = None) -> Dict[str, Any]:
        if self._model is None:
            self.warmup()
        t0 = time.monotonic()
        clean_hw = [str(w).strip() for w in (hotwords or []) if str(w).strip()]
        hotword_str = " ".join(clean_hw[:64])

        kwargs: Dict[str, Any] = {"input": wav_path, "batch_size_s": 300}
        if hotword_str:
            kwargs["hotword"] = hotword_str

        res = self._model.generate(**kwargs)
        text = ""
        if isinstance(res, list) and len(res) > 0:
            first = res[0]
            if isinstance(first, dict):
                text = str(first.get("text", "")).strip()
            else:
                text = str(first).strip()

        elapsed_ms = int((time.monotonic() - t0) * 1000)
        return {
            "text": text,
            "elapsedMs": elapsed_ms,
            "backend": f"funasr-seaco:{self.device}",
            "hotwordsApplied": len(clean_hw[:64]),
        }
