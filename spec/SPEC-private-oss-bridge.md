# Spec: Private OSS Bridge (`private-oss-bridge`) — V1

> **所属能力地图**：[spec/capability-map.md](./capability-map.md) · Module ID：`private-oss-bridge`（L1 ↔ L2 横切桥接）
> **目标实现仓库**：`../prism-live`（主力改动）+ `prism-inference`（按需微调兼容性，保持 0 npm 依赖）
> **状态**：Approved（2026-12-08 已确认全部 2 项设计决策，可进入 Phase 2 Plan 与实现）

---

## Assumptions（前置假设，请先核对）

1. **采用“服务端 BFF 桥接”而非浏览器直连 `prism-inference`**（核心安全与架构决定）：
   - 浏览器仍通过 `LocalDuplexAdapter`（或薄封装 `PrivateOssAdapter`）连向 `prism-live` 本机后端 `/ws/local-duplex`（带 `mode: 'private-oss-stack'`）；
   - 由 **`prism-live` 服务端**使用 `prism-inference/sdk/prismLiveClient.mjs`（或等价零依赖 TypeScript 客户端）对接远端 `prism-inference` 网关的 `WS /v2/asr/stream`、`POST /v2/llm/chat/stream` 与 `POST /v2/tts/synthesize/stream`。
   - **收益**：① `PRISM_API_KEY` 严格留在服务端 `0o600` 配置文件中，绝不暴露给浏览器（严格遵守 `prism-live/AGENTS.md` 硬不变量 #2）；② `private-oss-stack` 免费复用全部 L2~L4 能力（Silero VAD `<120ms` 打断、CAM++ 声纹锁、`ExtensionHost`、`MemoryFabric`、`WorkflowOrchestrator`、`ProactiveSpeechArbiter`），零重复开发！
2. **热词动态贯通 L1**：每次话轮启动 `WS /v2/asr/stream` 时，`prism-live` 服务端自动提取当前激活 `FormSchema` 与 `MemoryFabric` 中的高频专词（上限 80 词）随 `start` 帧下发给 `prism-inference`，让 L1 的 SeACo 声学热词 + 6,763 字全量拼音护栏实时生效。
3. **支持单项独立切换 + 故障自动降级**：允许用户按实际 GPU 就绪进度组合后端（例如先只接远端 FunASR + LLM，TTS 仍用本机 Matcha/Edge；或全栈切至远端 24G GPU 网关）；若远端网关探活失败或推理超时，清晰回报状态并可按策略自动降级回本机 `SenseVoice` / `Ollama` / `Matcha`，演示永不冷场。
4. **保持 `prism-inference` V2 协议 100% 兼容**：不破坏已发布的 `v1.1.0` V2 接口契约（[docs/V2_STREAMING_PROTOCOL.md](../docs/V2_STREAMING_PROTOCOL.md)）；仅在发现跨仓联调细节缺陷时做向后兼容修补。

---

## 1. Objective（目标）

消除 `prism-live` 中 [PrivateOssAdapterStub.ts](file:///Users/macbook/Documents/prism-live/src/engine/adapters/PrivateOssAdapterStub.ts) 的“规划占位符”状态，真正打通 **`prism-live`（L2~L4）↔ `prism-inference`（L1 V2 私有 GPU 推理网关）** 的全双工实时语音链路，使整套系统可以：

1. 在 UI 下拉切换至 **`private-oss-stack`（私有 24G GPU 栈）** 并填入内网 `prism-inference` 地址与 API Key（仅服务端 `0o600` 托管），点击“测试连通性”即可校验 `/v1/health` 与 ASR/LLM/TTS 就绪状态；
2. 完整跑通 **麦克风 16kHz PCM16 → `prism-live` VAD/声纹锁 → `WS /v2/asr/stream`（增量 `partial` + 热词纠偏 `final`）→ `POST /v2/llm/chat/stream`（流式分句 + 原生 Tool Calling）→ `POST /v2/tts/synthesize/stream`（24kHz PCM16 流式下行播放）**；
3. 任意时刻用户插话（Barge-in），`prism-live` 在 `<120ms` 内完成本地音频环缓冲淡出，并同步发送 `WS {"type":"barge_in"}` + `AbortController.abort()` 立即中止 `prism-inference` 上游 LLM 与 TTS GPU 计算，释放显存与队列并发；
4. 端到端记录并上报真实 `turnMetrics`（`partialAsrFirstMs`、`asrMs`、`llmTtftMs`、`ttsFirstAudioMs`）与 `X-Prism-Trace-Id`，无缝对接 L5 `finops-model-router` 与 `eval-hotword-flywheel`。

---

## 2. Tech Stack

- **`../prism-live`**：Node.js 22 ESM、TypeScript `5.8.2`、Express `5.1.0`、`ws` `8.23.1`、React `19.0.0`、Vitest `3.0.7`（**0 新增 npm 依赖**）
- **`prism-inference`**：Node.js 20/22 ESM 原生模块（**0 外部 npm 依赖**）

---

## 3. Commands

```bash
# 在 prism-inference 启动本地 V2 网关（支持 mock 或 real 后端做跨仓联调）
cd /Users/macbook/Documents/prism-inference
PRISM_ASR_BACKEND=mock PRISM_LLM_BACKEND=mock PRISM_TTS_BACKEND=mock PRISM_API_KEYS=dev-bridge-key npm start

# 在 prism-live 运行全量门禁
cd /Users/macbook/Documents/prism-live
npm run typecheck && npm test && npm run bench && npm run build
```

---

## 4. Project Structure

### `../prism-live`（主力改动）

```text
server/
  privateInferenceBridge.ts       # 核心深度模块：管理 .prism-inference-config.json (0o600)、健康探活、WS /v2/asr/stream 长连接客户端、SSE LLM & PCM16 TTS 代理与 Abort 级联
  llmService.ts                   # 新增 'prism-inference' 预设（指向 /v1/chat/completions，复用统一流式与 tool_calls 通道）
  ttsService.ts                   # 新增 'prism-inference' provider（直连 /v2/tts/synthesize/stream 原生 24kHz PCM16 流，零 MP3 转码延迟）
  localDuplexEngine.ts            # 支持 setup.inferenceMode = 'local' | 'private-oss-stack'：当选择 private-oss-stack 时将 ASR/LLM/TTS 切换至 PrivateInferenceBridge，并注入热词与 Trace-Id
  index.ts                        # 新增配置与探活接口：GET/POST /api/inference/config、POST /api/inference/test（严格脱敏 API Key，变更 baseUrl 禁止复用旧密钥）
src/
  engine/
    adapters/
      PrivateOssAdapterStub.ts    # 升级为可实际运行的 PrivateOssAdapter（复用 /ws/local-duplex 通道并传入 inferenceMode: 'private-oss-stack'，保留 PRIVATE_OSS_STACK_BLUEPRINT 常量导出兼容）
    types.ts                      # EngineConnectOptions 可选增加 inferenceMode 字段
  hooks/
    useVoiceStudio.ts             # 接入新 PrivateOssAdapter，展示远端网关就绪状态与降级提示
tests/
  privateInferenceBridge.test.ts  # 跨协议集成测试：在测试内拉起真实 prism-inference createPrismGateway (mock) 与 PrivateInferenceBridge 全链路验证 ASR/LLM/TTS/热词/Barge-in/SSRF/Key 隔离
```

---

## 5. Core Protocol & Code Style

```ts
// server/privateInferenceBridge.ts（核心接口契约）
export interface PrivateInferenceConfig {
  enabled: boolean;
  baseUrl: string;              // 例：http://127.0.0.1:8080 或 https://inference.internal.corp
  apiKey: string;               // 仅服务端 0o600 持久化，对外只返回 maskApiKey()
  asrEnabled: boolean;          // 支持按子能力灰度开关
  llmEnabled: boolean;
  ttsEnabled: boolean;
  llmModel?: string;
  ttsVoice?: string;
  fallbackToLocal: boolean;     // 网关不可用或超时时是否自动降级至本机 SenseVoice/Ollama/Matcha
  timeoutMs: number;            // 默认 8000ms
}

export interface StreamingAsrSession {
  startTurn(opts: {
    sampleRate: 16000;
    hotwords?: string[];
    traceId?: string;
    partialIntervalMs?: number;
  }): void;
  pushPcm16(pcm16: Int16Array): void;
  endTurn(): Promise<{
    text: string;
    rawText?: string;
    corrections?: Array<{ from: string; to: string; reason: string }>;
    asrMs: number;
    partialAsrFirstMs?: number | null;
  }>;
  bargeIn(): void;
  close(): void;
}
```

### 安全与稳定性硬约束

1. **密钥与异构 URL 隔离（继承 `AGENTS.md` 硬不变量 #2）**：
   - 配置文件 `data/.prism-inference-config.json`（或根目录 `.prism-inference-config.json` 并写入 `.gitignore`）权限严格 `0o600`。
   - `GET /api/inference/config` 永不返回明文 `apiKey`，只返回 `hasApiKey` + `apiKeyMasked`。
   - 一旦用户修改 `baseUrl`，**禁止沿用旧 `apiKey`**（防止 SSRF / 凭证泄漏到恶意地址）。
2. **Barge-in 三段同步中止**：
   - 前端 VAD 或手动打断触发时，`localDuplexEngine` 同步执行：① 清空下发音频队列；② 触发当前 LLM/TTS 请求的 `AbortController.abort()`（`prism-inference` 网关已实现 `res.once('close')` 立即中止上游推理）；③ 对活跃 ASR 会话发送 `{"type":"barge_in"}`。
3. **动态热词提炼与防膨胀**：
   - 每轮从当前打开的 `FormSchema`（枚举项/字段名）+ `MemoryFabric`（最近高频业务实体与客户名）合并去重，截取 Top 80 条短词（单条 `2..12` 字）传给 `WS /v2/asr/stream`。

---

## 6. Testing Strategy

| 层级 | 测试位置 | 覆盖重点 |
| :--- | :--- | :--- |
| **桥接配置与安全单测** | `tests/privateInferenceBridge.test.ts` | `0o600` 持久化、脱敏返回、修改 `baseUrl` 强制清空旧 Key、合法 URL 校验（支持显式内网私有地址因为网关部署在内网，同时拒绝非法 scheme）。 |
| **真网关端到端联调测试** | `tests/privateInferenceBridge.test.ts` | 进程内启动真实 HTTP/WS 模拟 `prism-inference` V2 端点（与 `prism-inference` 协议帧 100% 一致），跑通：`start`（带热词）→ binary PCM16 推流 → 收到 `partial` → `end` 收到纠偏 `final` → SSE 流式 LLM（含 `tool_calls`）→ 流式 PCM16 TTS → 中途触发 `bargeIn()` 验证上游连接立即中止 + 网关断开时自动降级本机。 |
| **跨仓实机冒烟** | 手动/脚本联调 | 同时启动 `prism-inference`（mock 或 mlx-local / GPU）与 `prism-live`，在浏览器选择 `private-oss-stack` 实测完整语音对话与打断。 |

---

## 7. Boundaries

- **Always**：服务端全权托管 `apiKey`（`0o600`）；所有向 `prism-inference` 发起的请求透传 `X-Prism-Trace-Id`；保持 `PrivateOssAdapterStub` 导出的 `PRIVATE_OSS_STACK_BLUEPRINT` 兼容不破坏前端引用。
- **Ask First**：修改 `prism-inference` V2 已发布帧格式或 HTTP 路由路径；在浏览器侧引入直接连接远端推理网关的选项。
- **Never**：将 `PRISM_API_KEY` 下发到浏览器 JS 或写入 WebSocket URL query 暴露在前端网络面板中；在修改 `baseUrl` 时偷偷沿用旧密钥；因远端网关不可达导致 `prism-live` 主进程崩溃。

---

## 8. Success Criteria

1. 在 `prism-live` 选择 `private-oss-stack` 并配置本地/内网 `prism-inference` 网关后，测试连通性返回绿色健康状态，且可完整进行语音对话（含 `partial` 字幕、`final` 热词纠偏、SSE LLM 工具调用与 24kHz PCM16 播报）。
2. 插话打断（Barge-in）在 `< 200ms` 内停止播报，且 `prism-inference` 侧对应 LLM/TTS 请求立即收到连接中止信号（服务端队列 `active` 迅速归零）。
3. 当 `prism-inference` 宕机或超时且 `fallbackToLocal: true` 时，自动平滑回退至本机引擎并向 UI 发送可恢复提示，不中断通话。
4. `prism-live` 全量 `npm run typecheck && npm test && npm run bench && npm run build` 与 `prism-inference` 全量 `npm test && npm run test:py` 均 100% 通过。

---

## 9. Out of Scope (Deferred to V2)

- **WebRTC 原生媒体通道直连 GPU 网关**：V1 采用浏览器→`prism-live` WebSocket + 服务端→`prism-inference` WS/HTTP2，内网 RTT 通常 `< 5ms`，架构最简单且零 TURN/STUN 运维成本；公网弱网场景在 V2 评估 WebRTC。
- **多网关负载均衡与健康摘除**：V1 对接单个 `prism-inference` 入口（由内网 Nginx / K8s Service 或 L5 `finops-model-router` 负责上游多卡调度）。

---

## 10. Resolved Decisions（已确认决策记录）

1. **配置入口形态**：在 `prism-live` 设置面板提供**统一“私有推理网关”配置卡片**（填一次 `baseUrl` + `apiKey`，下方可单独勾选启用 ASR / LLM / TTS 子能力）。
2. **网关不可用时的默认兜底**：默认开启 `fallbackToLocal: true`（网关不可达或超时时平滑降级至本机 SenseVoice / Ollama / Matcha 并弹黄条明确提示，同时支持手动关闭用于严格排障）。
