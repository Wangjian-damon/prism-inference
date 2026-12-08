"""零依赖模拟后端：供单元测试与 CI 验证 HTTP 协议、热词透传与转码流程。"""
from __future__ import annotations

from typing import Any, Dict, List, Optional


class MockAsrBackend:
    def warmup(self) -> None:
        return None

    def health(self) -> Dict[str, Any]:
        return {
            "ready": True,
            "backend": "python-mock",
            "model": "mock-seaco-v1",
            "device": "cpu",
            "hotwordBiasing": "native-mock",
        }

    def transcribe_wav(self, wav_path: str, hotwords: Optional[List[str]] = None) -> Dict[str, Any]:
        clean_hw = [str(w).strip() for w in (hotwords or []) if str(w).strip()]
        return {
            "text": "我叫林小禾，住在珠海花发新成，按接房，手机号一三八零零一三八零零零",
            "elapsedMs": 5,
            "backend": "python-mock",
            "hotwordsApplied": len(clean_hw),
        }
