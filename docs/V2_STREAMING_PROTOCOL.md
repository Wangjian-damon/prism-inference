# Prism Inference V2 实时流式协议规范（对接 `prism-live` 24G GPU 私有化栈）

本规范定义 `prism-inference` 在保留全部 V1 无状态接口 100% 向下兼容的基础上，为全双工实时语音中枢 **`prism-live`**（`VoiceEngineAdapter` · `providerId: 'private-oss-stack'`）新增的三条实时流式协议：

---

## 1. 路由总览

| 协议与路由 | 兼容别名 | 作用 | 核心能力 |
| :--- | :--- | :--- | :--- |
| `WS /v2/asr/stream` | — | 实时流式语音识别 | 接收 16kHz PCM16 音频帧 → `partial` 增量预览 → `end` 输出经 **6,763 字拼音护栏 + 增强 ITN** 精修的 `final` 结果；支持 `barge_in` / `cancel` 即时中止 |
| `POST /v2/llm/chat/stream` | `POST /v1/chat/completions` | 实时 SSE 流式对话与 Tool Calling | 统一封装 vLLM / SGLang (`openai`) 与 Ollama (`ollama`) 流式输出为标准 OpenAI SSE；客户端打断断连时毫秒级中止上游 GPU 推理 |
| `POST /v2/tts/synthesize/stream` | `POST /v1/audio/speech` | 实时流式语音合成 | 统一封装 CosyVoice 2 (`cosyvoice`) 与 OpenAI-Speech (`openai-speech`)，流式输出 `24000Hz` PCM16（带 `X-Prism-Sample-Rate`），支持打断立即终止合成 |

所有 V2 路由共享统一鉴权（Bearer / `X-API-Key`，WebSocket 额外支持 `?apiKey=`）、单 Key 滑动窗口限流与有界 GPU 并发队列（`asrQueue` / `llmQueue` / `ttsQueue`）。

---

## 2. `WS /v2/asr/stream` 帧协议

1. **连接建立**：服务端下发 `{"type":"ready","sessionId":"wss_...","backend":"...","sampleRate":16000}`。
2. **开始说话**：客户端发送
   ```json
   {
     "type": "start",
     "sampleRate": 16000,
     "language": "zh",
     "hotwords": ["林小禾", "按揭房", "增值税专票"],
     "schema": { "groups": [] },
     "partialIntervalMs": 600
   }
   ```
   服务端回 `{"type":"started","sessionId":"...","sampleRate":16000,"hotwordCount":3}`。
3. **推流音频**：客户端持续发送 **WebSocket Binary 帧（16kHz 单声道 PCM16LE）**（或文本帧 `{"type":"audio","pcm16Base64":"..."}`）。
4. **增量预览（非阻塞）**：服务端在 GPU 空闲时推送 `{"type":"partial","text":"...","elapsedMs":45,"partialAsrFirstMs":420}`。
5. **话轮结束**：客户端发送 `{"type":"end"}`，服务端执行最终转写 + 拼音热词纠偏 + ITN，推送：
   ```json
   {
     "type": "final",
     "text": "我叫林小禾，按揭房，13800138000",
     "rawText": "我叫林小何，按街坊，一三八零零一三八零零零",
     "corrections": [{"from":"按街坊","to":"按揭房","reason":"hotword_homophone_match"}],
     "durationSec": 3.2,
     "asrMs": 185,
     "partialAsrFirstMs": 420
   }
   ```
   随后自动清空本轮缓冲，可在同一条长连接上直接开始下一轮对话。
6. **随时打断（Barge-in）**：客户端发送 `{"type":"barge_in"}` 或 `{"type":"cancel"}`，服务端立即中止当前未完成推理、清空缓冲并返回 `{"type":"cancelled"}`。

---

## 3. 使用 `sdk/prismLiveClient.mjs` 对接 `prism-live`

```js
import { createPrismLiveClient } from 'prism-inference/live'

const live = createPrismLiveClient({
  baseUrl: 'https://inference.internal.company.com',
  apiKey: process.env.PRISM_API_KEY,
})

// 1. 获取 WebSocket 流式 ASR 地址
const wsUrl = live.buildAsrStreamUrl()

// 2. 流式 LLM（带 AbortController 实现 <300ms 打断）
const ac = new AbortController()
const chat = await live.streamChat({
  messages,
  tools,
  signal: ac.signal,
  onDelta: (token) => feedSentenceBuffer(token),
  onToolCall: (tc) => dispatchNonBlockingPlugin(tc),
})

// 3. 流式 TTS（直接输出 Int16Array 送入 prism-live audioOutput 事件）
await live.streamTts({
  text: sentence,
  voice: '中文女',
  format: 'pcm',
  signal: ac.signal,
  onAudioChunk: ({ pcm16, sampleRate }) => emit({ type: 'audioOutput', pcm16, sampleRate }),
})
```
