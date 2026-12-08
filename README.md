# Prism Inference — 独立私有推理服务与表单感知高精度语音网关

`prism-inference` 是完全独立于 [`form-schema`](../form-schema) 的私有推理基础设施服务，面向 **高准确率表单语音识别 + 统一多模态推理网关** 场景设计，与 `form-schema` 的 `External Provider SPI`（`SpeechProvider` / `DocumentOcrProvider`）100% 协议对齐。

---

## 核心架构

```text
  手机端 / Web / 小程序 (form-schema UI)
                 │  HTTPS + Authorization: Bearer <PRISM_API_KEY>
                 ▼
  ┌───────────────────────────────────────────────────────────┐
  │ Prism Inference Gateway (Node.js ESM · 零第三方 npm 依赖)   │
  │  • Constant-time Bearer 多 Key 鉴权与无缝密钥轮换           │
  │  • 有界 GPU 并发队列 (429 背压 + Retry-After + 超时保护)    │
  │  • FormSchema 动态热词提炼 + 0ms 中文口语 ITN + 同音纠偏    │
  │  • 严格脱敏审计日志（不落盘音频、密钥或真实个人隐私）        │
  └───────────────┬─────────────────────────────┬─────────────┘
                  │                             │
                  ▼                             ▼
   ┌────────────────────────────┐   ┌────────────────────────┐
   │ 高精度语音后端（三处通吃）   │   │ 可选结构化/视觉上游     │
   │ 1. http      FunASR SeACo  │   │ • Ollama / vLLM 代理   │
   │    (Linux CUDA / Cloud Run)│   │ • 外部 OCR SPI 转发    │
   │ 2. mlx-local Apple Silicon │   └────────────────────────┘
   │ 3. mock      自动化测试     │
   └────────────────────────────┘
```

### 为什么语音准确度能逼近云端大模型？
1. **声学层动态热词偏置（SeACo-Paraformer-Large）**：将当前 `FormSchema` 里的全部枚举选项（如 `按揭房`、`公务员`、`本科`）与地名直接注入 FunASR SeACo 解码器热词权重，而非盲目全词表猜测。
2. **多端音频统一规整（ffmpeg）**：自动兼容 iOS Safari `audio/mp4`、Android Chrome `audio/webm`、微信小程序 `mp3/aac`，统一转码为 `16kHz` 单声道 PCM WAV。
3. **0ms 表单域 ITN + 护栏同音纠偏**：将 `一三八零零一三八零零零` → `13800138000`、`二零二一年` → `2021年`、`艾特扣扣点康姆` → `@qq.com`，并仅对激活热词表执行严格同音族纠偏，返回可审计的 `corrections` 明细。

---

## API 契约总览

| 路由 | 鉴权 | 说明 |
| :--- | :--- | :--- |
| `GET /v1/health` | 免鉴权 | 探活与后端状态（加 `?strict=1` 或访问 `GET /v1/ready` 在 ASR 未就绪时返回 `503`，适配 Cloud Run / K8s 启动与就绪探针） |
| `GET /v1/metrics` | Bearer | 返回 ASR / LLM 队列深度、活跃并发、429 拒绝次数、超时次数与平均耗时 |
| `POST /v1/asr/hotwords/from-schema` | Bearer | 输入 `FormSchema`，提炼去重后的高信噪比热词列表（上限 64 词） |
| `POST /v1/asr/transcribe` | Bearer | 完全兼容 `form-schema` `SpeechProvider` SPI，支持直接传 `hotwords` 或 `schema` |
| `POST /v1/extract/structured` | Bearer | 统一封装 Ollama / vLLM OpenAI-Compatible 结构化 JSON 抽取 |
| `POST /v1/ocr/recognize` | Bearer | 对齐 `DocumentOcrProvider` SPI，透传至 `PRISM_OCR_UPSTREAM_URL` |
| `WS /v2/asr/stream` | Bearer / `?apiKey=` | V2 实时 16kHz PCM16 流式语音识别（`partial` 预览 + `final` 拼音/ITN 精修 + `barge_in` 即时打断） |
| `POST /v2/llm/chat/stream` | Bearer | V2 SSE 流式对话与 Tool Calling（兼容 `POST /v1/chat/completions`，统一 Ollama/vLLM 流并支持打断中止） |
| `POST /v2/tts/synthesize/stream` | Bearer | V2 流式语音合成（兼容 `POST /v1/audio/speech`，支持 CosyVoice 2 / OpenAI-Speech 实时 PCM16 输出） |

> V2 实时流式协议与 `prism-live` 私有化对接说明详见 [`docs/V2_STREAMING_PROTOCOL.md`](./docs/V2_STREAMING_PROTOCOL.md)；企业五层语音智能体架构蓝图见 [`docs/ENTERPRISE_VOICE_ARCHITECTURE.md`](./docs/ENTERPRISE_VOICE_ARCHITECTURE.md)；**外部业务系统接入（SDK / iframe 嵌入 / Docker 一体化交付）见 [`docs/INTEGRATION_GUIDE.md`](./docs/INTEGRATION_GUIDE.md)**。

---

## 三种运行与部署方式（同一份代码，零修改切换）

### 方式 0：Google Colab L4 / T4 零配置实测（验证真实音频与热词效果）

直接将 [`notebooks/colab_verify_funasr.ipynb`](./notebooks/colab_verify_funasr.ipynb) 上传到 [Google Colab](https://colab.research.google.com/)，切换 GPU 运行时（Google AI Ultra 可选 L4 24GB，免费版可选 T4 16GB），即可网页直接录音或上传手机 `.m4a/.webm/.mp3`，一键对比 **无热词 Baseline vs SeACo 动态表单热词** 的真实识别准确率、耗时与显存峰值。

### 方式 1：本机 Apple Silicon Mac 开发调试（`mlx-local` 或 `mock`）

```bash
cp .env.example .env
# 如使用 mlx-local，请在 .env 中配置 PRISM_MLX_PYTHON 与 PRISM_MLX_SCRIPT

# 使用本机 Apple Silicon MLX 离线语音（免 Docker、免云端费用）
PRISM_ASR_BACKEND=mlx-local PRISM_DEV_OPEN_AUTH=1 npm start

# 或纯网关联调（无需 GPU/模型）
PRISM_ASR_BACKEND=mock PRISM_DEV_OPEN_AUTH=1 npm start
```

### 方式 2：Google Cloud Run NVIDIA L4 (24GB) 按秒计费部署

适合中小流量或验证期：**闲置自动缩容至 0（零闲置费）+ 官方内置 HTTPS 证书**（直接满足手机端麦克风 HTTPS 要求），可使用 Google AI Ultra 附带的 Google Developer Program 月度额度或新账号试用金按账户政策抵扣。镜像推送至 **Artifact Registry**，启动阶段通过 `/v1/ready` 探针等待显存预热完成后再接流。

```bash
# 推荐：密钥存放在 GCP Secret Manager（避免明文出现在命令行历史与环境变量中）
GCP_PROJECT=your-gcp-project-id \
GCP_REGION=asia-southeast1 \
PRISM_SECRET_NAME=prism-api-keys \
./deploy/deploy-cloudrun.sh

# 或快速验证：直接传入密钥（支持逗号分隔多 Key 无停机轮换）
GCP_PROJECT=your-gcp-project-id \
GCP_REGION=asia-southeast1 \
PRISM_API_KEYS="prism_live_$(openssl rand -hex 24)" \
./deploy/deploy-cloudrun.sh
```

> 提示：若新账户遇到 L4 GPU 配额为 0，可在 GCP Console → IAM & Admin → Quotas 申请 `NVIDIA L4 GPUs` 配额；若主要服务中国大陆移动用户，建议评估跨网延迟后选择方式 3（国内自建 GPU 服务器）。

### 方式 3：自建 Linux NVIDIA GPU 服务器（16G/24G，Docker + Caddy 自动 HTTPS）

适合稳定并发、中国大陆低延迟或全私有内网交付（推荐 RTX 4060 Ti 16G / RTX 4090 / L4 / T4）：

```bash
cp .env.example .env
# 编辑 .env 设置强随机 PRISM_API_KEYS

# 启动 统一推理网关 + FunASR SeACo GPU 服务
docker compose -f deploy/docker-compose.gpu.yml up -d --build

# 如需自动 HTTPS（先复制 deploy/Caddyfile.example -> deploy/Caddyfile 并配置域名）
docker compose -f deploy/docker-compose.gpu.yml --profile https up -d --build

# 如需同机启用私有 Ollama 结构化推理
docker compose -f deploy/docker-compose.gpu.yml --profile llm up -d --build
```

---

## 3 行代码接入 `AgentPrismForm`（`@agentprismform/intent-fill`）

已同时内置在 [`@agentprismform/intent-fill`](https://www.npmjs.com/package/@agentprismform/intent-fill)（`createPrismSpeechProvider` / `createPrismOcrProvider`，兼容浏览器、Node 与微信小程序 `wx.request`，以及零依赖 BFF 代理 `createPrismBffProxy`）与本仓库 [`sdk/formSchemaSpiClient.mjs`](./sdk/formSchemaSpiClient.mjs)：

```js
import { createPrismSpeechProvider } from '@agentprismform/intent-fill/ui' // 或 './sdk/formSchemaSpiClient.mjs'

const speech = createPrismSpeechProvider({
  baseUrl: '/api/prism-proxy', // 生产推荐指向同域业务 BFF，避免在前端暴露长效 PRISM_API_KEY
  schema: currentFormSchema,   // 自动提取表单选项与字段名作为动态热词
})

// 直接传入 mountCognitiveIntake / createLocalCognitiveTransport：
// providers: { speech }
```

业务 BFF 侧（Node / Express）可直接用 5 行代码代理并注入密钥：

```js
import { createPrismBffProxy } from '@agentprismform/intent-fill/server'

const proxy = createPrismBffProxy({
  baseUrl: process.env.PRISM_INFERENCE_URL,
  apiKey: process.env.PRISM_API_KEY,
})
// app.use('/api/prism-proxy', (req, res) => proxy.handleNodeRequest(req, res, { stripPrefix: '/api/prism-proxy' }))
```

完整接口契约、错误码重试约定与 BFF 密钥保护方案见交付手册：[`docs/INTEGRATION_HANDOFF.md`](./docs/INTEGRATION_HANDOFF.md)。

---

## 测试验证

```bash
npm test         # Node 网关全链路测试（鉴权、429 背压、全量 6763 字拼音同音纠偏、ITN、mlx-local m4a 转码、LLM/OCR 代理）
npm run test:py  # Python ASR 微服务测试（严格就绪 503、非 16k/多声道 WAV 重采样、热词透传、时长与异常拦截）

# 部署上线后一键冒烟验证（支持传本地真实 .m4a / .mp3 / .wav）
PRISM_BASE_URL=https://prism-inference-xxxx.a.run.app \
PRISM_API_KEY=prism_live_xxx \
npm run smoke -- /path/to/sample.m4a
```
