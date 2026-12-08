# Prism Inference 表单团队联调交付手册（方案 A：独立推理 API）

本文档面向 **表单前端 / 小程序 / 业务 BFF 对接团队**，用于快速接入 `prism-inference` 私有高精度语音网关并完成端到端联调。

---

## 1. 架构分工与安全约定

```text
  Web H5 / 微信小程序（form-schema UI + FormCore + CognitiveIntakeSession）
         │  推荐经业务 BFF 转发（隐藏长效 PRISM_API_KEY）
         ▼
  业务 BFF / 网关（注入 Authorization: Bearer <PRISM_API_KEY>）
         │  HTTPS
         ▼
  Prism Inference（Cloud Run L4 / 自建 GPU）
   • POST /v1/asr/transcribe   -> 动态表单热词 + FunASR SeACo + 0ms ITN + 6763 字拼音同音纠偏
   • POST /v1/asr/hotwords/from-schema -> 提炼表单高信噪比热词（上限 64 词）
   • GET  /v1/ready            -> 严格就绪探针（未就绪 503，就绪 200）
   • GET  /v1/metrics          -> 队列深度、429 拒绝数、超时与平均耗时
```

> **安全红线**：
> 1. 生产环境 **严禁** 将长效 `PRISM_API_KEY` 直接打包进浏览器前端或小程序源码，应由业务 BFF 在服务端注入 `Authorization: Bearer <PRISM_API_KEY>` 后转发。
> 2. 若确需内网/受控前端直连，请在部署端设置 `PRISM_CORS_ORIGIN` 为精确域名白名单（支持逗号分隔多域名，例如 `https://test-form.example.com,https://form.example.com`）。
> 3. 服务端**严格不落盘**音频、识别明文或密钥，所有临时转码文件均在单次请求结束立即销毁。

---

## 2. 核心接口契约

### 2.1 `POST /v1/asr/transcribe`（核心语音转写，对齐 `SpeechProvider` SPI）

**请求头**：
- `Content-Type: application/json`
- `Authorization: Bearer <PRISM_API_KEY>`（或 `X-API-Key: <PRISM_API_KEY>`）

**请求体**：
```json
{
  "audioBase64": "data:audio/mp4;base64,AAAA...",
  "mimeType": "audio/mp4",
  "language": "zh",
  "partial": false,
  "hotwords": ["按揭房", "华发新城", "专业技术人员"],
  "schema": { "groups": [] }
}
```

字段说明：
- `audioBase64`（必填）：支持纯 Base64 或完整 Data URL（`data:audio/...;base64,...`），单请求上限默认 `16MB`，音频时长上限默认 `120s`；兼容 iOS Safari `audio/mp4`、Android `audio/webm`、微信小程序 `audio/mpeg` / `aac`、任意采样率 `wav`。
- `mimeType`（可选）：未传时自动从 Data URL 头部解析，均无时默认 `audio/webm`。
- `partial`（可选，默认 `false`）：录音中实时预览字幕设为 `true`。**当 GPU 队列忙碌时网关会立即返回 HTTP `200` + `{ "busy": true, "isFinal": false }`，前端遇到 `busy === true` 直接忽略本次预览即可，不会阻塞最终转写。**
- `hotwords` / `schema`（二选一，推荐传 `hotwords` 或首次用 `/v1/asr/hotwords/from-schema` 缓存）：传入后同时作用于 FunASR SeACo 声学解码偏置与网关 0ms 护栏拼音同音纠偏。

**成功响应（HTTP `200`）**：
```json
{
  "ok": true,
  "reqId": "req_a1b2c3d4",
  "text": "我叫林小禾，2021年搬进珠海香洲区华发新城按揭房，手机号13800138000。",
  "rawText": "我叫林小禾，二零二一年搬进珠海，香洲区华发新城，按街坊，手机号一三八零零一三八零零零。",
  "corrections": [
    { "from": "按街坊", "to": "按揭房", "reason": "hotword_homophone_match" }
  ],
  "isFinal": true,
  "durationSec": 14.9,
  "elapsedMs": 482,
  "queueWaitMs": 0,
  "backend": "funasr-seaco:cuda:0",
  "hotwordsApplied": 11
}
```

### 2.2 其他接口

| 路由 | 鉴权 | 用途 |
| :--- | :--- | :--- |
| `GET /v1/health` | 免鉴权 | 探活与后端状态信息 |
| `GET /v1/ready` | 免鉴权 | 严格就绪探针（模型加载未完成或异常时返回 `503`） |
| `GET /v1/metrics` | Bearer | 返回 ASR/LLM 活跃并发、排队深度、429/超时计数、平均耗时 |
| `POST /v1/asr/hotwords/from-schema` | Bearer | 传入 `{ "schema": FormSchema, "extraHotwords": [] }` 返回去重热词表（上限 64） |
| `POST /v1/extract/structured` | Bearer | 可选：结构化 JSON 抽取代理（需配置 `PRISM_LLM_UPSTREAM_URL`） |
| `POST /v1/ocr/recognize` | Bearer | 可选：证件 OCR 代理（需配置 `PRISM_OCR_UPSTREAM_URL`，未配置返回 `501`） |

---

## 3. 错误码与前端处理约定

| HTTP | `code` | 含义 | 建议处理方式 |
| :--- | :--- | :--- | :--- |
| `400` | `MISSING_AUDIO` / `INVALID_JSON` | 参数缺失、非法 Base64 或音频超长 | 提示用户重新录音，不重试 |
| `401` | `UNAUTHORIZED` | 缺少鉴权头 | 检查 BFF 是否注入 `Authorization: Bearer` |
| `403` | `FORBIDDEN` | API Key 无效或已轮换失效 | 更新密钥 |
| `413` | `PAYLOAD_TOO_LARGE` | 音频请求体超过 `16MB` | 提示缩短录音时长或降低码率 |
| `429` | `QUEUE_OVERLOADED` / `RATE_LIMITED` | GPU 队列已满，或单个 API Key 超过每分钟速率上限（默认 `120 req/min`，均附 `Retry-After` 响应头） | 读取 `Retry-After`（秒）退避重试 1~2 次，或提示“当前语音识别繁忙，请稍候” |
| `502` | `ASR_UPSTREAM_ERROR` | 上游推理异常 | 提示重试并携带 `reqId` 反馈排查 |
| `503` | `ASR_UNAVAILABLE` / `AUTH_NOT_CONFIGURED` | 后端未就绪或冷启动中 | Cloud Run 缩容至 0 首次冷启可能需等待探针就绪，退避重试 |
| `504` | `INFERENCE_TIMEOUT` / `ASR_TIMEOUT` | 等待或执行超时（默认 45s） | 提示网络较慢请重试，携带 `reqId` 反馈 |

---

## 4. 快速接入示例

### 4.1 在 `AgentPrismForm`（`@agentprismform/intent-fill`）中接入（Web / 小程序通用）

`@agentprismform/intent-fill` 已内置零依赖 `createPrismSpeechProvider`（自动兼容 `fetch` 与微信小程序 `wx.request`）：

```ts
import {
  createLocalCognitiveTransport,
  createPrismSpeechProvider,
  mountCognitiveIntake,
} from '@agentprismform/intent-fill/ui'

const speech = createPrismSpeechProvider({
  // 生产推荐指向同域 BFF 转发路由（由 BFF 注入 PRISM_API_KEY），无需在前端传 apiKey
  baseUrl: '/api/prism-proxy',
  schema: currentFormSchema,
  hotwords: ['华发新城', '香洲区'], // 可选：补充地名/产品专词
})

// 切换表单时同步刷新热词表（使用 createLocalCognitiveTransport.start() 时也会自动同步）
speech.setFormSchema(nextFormSchema)

const transport = createLocalCognitiveTransport({
  schema: currentFormSchema,
  providers: { speech },
})

mountCognitiveIntake(document.getElementById('root')!, { transport })
```

### 4.2 最小 BFF 转发示例（Node / Express，保护密钥）

可直接复用零依赖内置代理 `@agentprismform/intent-fill/server`（或自行按下方路由转发）：

```js
import { createPrismBffProxy } from '@agentprismform/intent-fill/server'

const prismProxy = createPrismBffProxy({
  baseUrl: process.env.PRISM_BASE_URL,
  apiKey: process.env.PRISM_API_KEY,
})

app.use('/api/prism-proxy', (req, res) => {
  prismProxy.handleNodeRequest(req, res, { stripPrefix: '/api/prism-proxy' })
})
```

或手写最小转发路由：

```js
app.post('/api/prism-proxy/v1/asr/transcribe', async (req, res) => {
  const upstream = await fetch(`${process.env.PRISM_BASE_URL}/v1/asr/transcribe`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.PRISM_API_KEY}`,
    },
    body: JSON.stringify(req.body),
  })
  const retryAfter = upstream.headers.get('retry-after')
  if (retryAfter) res.setHeader('Retry-After', retryAfter)
  res.status(upstream.status).json(await upstream.json())
})
```

### 4.3 本地联调冒烟

```bash
PRISM_ASR_BACKEND=mock PRISM_DEV_OPEN_AUTH=1 npm start
```

---

## 5. 上线后一键冒烟验收

部署拿到公网 HTTPS 地址后，可直接跑内置冒烟脚本（支持带一段真实手机 `.m4a/.mp3/.wav` 录音）：

```bash
PRISM_BASE_URL=https://<你的-cloud-run-url> \
PRISM_API_KEY=<联调密钥> \
npm run smoke -- /path/to/sample.m4a
```
