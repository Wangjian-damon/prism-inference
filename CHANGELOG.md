# Changelog

All notable changes to `prism-inference` are documented in this file.

## [1.1.0] - 2026-12-06

### Added
- **V2 Real-Time Streaming Protocol (aligned with `prism-live` `private-oss-stack`)**:
  - `WS /v2/asr/stream` powered by a zero-dependency RFC 6455 WebSocket layer (`gateway/ws.mjs`), supporting 16kHz PCM16 streaming frames, non-blocking `partial` previews, guarded 6,763-char pinyin + ITN `final` transcripts, multi-turn reuse, and `barge_in`/`cancel` abort.
  - `POST /v2/llm/chat/stream` (and OpenAI-compatible `POST /v1/chat/completions`) SSE streaming proxy unifying Ollama NDJSON and vLLM/OpenAI SSE with tool calls and immediate barge-in upstream cancellation.
  - `POST /v2/tts/synthesize/stream` (and OpenAI-compatible `POST /v1/audio/speech`) with dedicated `ttsQueue` and pluggable `cosyvoice`, `openai-speech`, and `mock` streaming PCM16 backends (`gateway/backends/ttsClient.mjs`).
  - Python `FunAsrStreamingBackend` (`asr/backends/funasr_streaming_backend.py`) wrapping stateful `paraformer-zh-streaming` sessions.
  - Zero-dependency V2 streaming client SDK (`sdk/prismLiveClient.mjs`, exported as `prism-inference/live`) and protocol spec (`docs/V2_STREAMING_PROTOCOL.md`).
- **GitHub Actions CI** (`.github/workflows/ci.yml`): automated Node 20/22 + Python 3.12 (`ffmpeg`) test matrix, deploy shell validation, and Colab notebook syntax checks.

## [1.0.0] - 2026-12-06

### Added
- **Zero-dependency Node.js inference gateway** (`gateway/`): constant-time multi-key Bearer/X-API-Key authentication, multi-origin CORS whitelist (`Vary: Origin`), per-key sliding-window rate limiting (`PRISM_RATE_LIMIT_PER_MIN`, `429 RATE_LIMITED` + `Retry-After`), bounded GPU concurrency queues (`429 QUEUE_OVERLOADED`), client abort propagation, and redacted JSON audit logging.
- **High-accuracy form-aware ASR & post-processing**:
  - Python FunASR `SeACo-Paraformer-Large` + `FSMN-VAD` + `CT-Punc` microservice (`asr/`) with automatic `ffmpeg` 16kHz mono 16-bit PCM WAV normalization, strict `/internal/health?strict=1` readiness checks, thread-safe async warmup, and audio duration cap.
  - Apple Silicon `mlx-local` worker adapter with single-flight timeout isolation and automatic seekable `.m4a`/`.mp4` pre-transcoding for `pipe:0` compatibility.
  - Zero-dependency GB2312 6,763-character Mandarin pinyin table (`gateway/pinyinTable.mjs`) with guarded hotword homophone correction and enhanced spoken Chinese ITN (paused phone numbers, dates, ID card trailing `X`, percentages, currency amounts, spoken email suffixes).
- **`form-schema` External Provider SPI SDK** (`sdk/formSchemaSpiClient.mjs`): drop-in `createPrismSpeechProvider`, `createPrismOcrProvider`, and `createPrismStructuredExtractor` with Data URL MIME detection, `partial: true` busy fast-skip, and WeChat MiniProgram `wx.request` fallback.
- **Deployment & verification kit**: Artifact Registry Cloud Run NVIDIA L4 script (`deploy/deploy-cloudrun.sh` with `/v1/ready` startup probe and Secret Manager support), self-hosted GPU Docker Compose + Caddy (`deploy/docker-compose.gpu.yml`), turnkey Colab L4/T4 verification notebook (`notebooks/colab_verify_funasr.ipynb`), live smoke test (`scripts/smoke-test.mjs`), form-team handoff guide (`docs/INTEGRATION_HANDOFF.md`), and L1–L5 enterprise voice architecture blueprint (`docs/ENTERPRISE_VOICE_ARCHITECTURE.md`).
