# Prism Enterprise Voice Agent（L1–L5）外部接入与交付指南

本指南面向 **外部业务系统（Web / OA / CRM / 表单系统）、企业后端与内网交付运维**，说明如何在 **5 分钟内** 把 `prism-inference`（L1 私有推理与 FinOps 网关）和 `prism-live`（L2–L5 全双工语音、多步工作流、声纹双因子与合规中台）接入任意现有系统。

---

## 1. 一键部署（客户内网 / GPU 服务器 / 试点验证）

假设 `prism-inference` 与 `prism-live` 位于同一父目录：

```bash
cd prism-inference
cp deploy/.env.enterprise.example deploy/.env.enterprise
# 1) 在 deploy/.env.enterprise 填入强随机密钥（PRISM_API_KEYS / PRISM_LIVE_GATEWAY_KEY / PRISM_AUTH_JWT_SECRET / PRISM_WEBHOOK_SECRET）
# 2) 按需设置 PRISM_ALLOWED_ORIGINS=https://oa.acme.internal,https://crm.acme.internal

# 方式 A：轻量联调 / 云端上游试点
docker compose --env-file deploy/.env.enterprise -f deploy/docker-compose.enterprise.yml up -d --build

# 方式 B：自建 16G/24G NVIDIA GPU 服务器（拉起 FunASR SeACo GPU + 私有 Ollama）
docker compose --env-file deploy/.env.enterprise -f deploy/docker-compose.enterprise.yml --profile gpu-asr --profile llm up -d --build
```

启动后运行**一键健康与合规验链脚本**：

```bash
PRISM_GATEWAY_URL=http://127.0.0.1:8080 \
PRISM_LIVE_URL=http://127.0.0.1:3001 \
PRISM_API_KEY=<你的 gateway key> \
PRISM_AUTH_JWT_SECRET=<你的 jwt secret> \
npm run verify:enterprise
```

> 宿主机数据自动持久化在 Docker 命名卷 `prism_gateway_data`（`/data/audit`、`/data/flywheel`）与 `prism_live_data`（`/app/data/{memory,workflows,proactive,audit,flywheel}`），文件权限 `0o600`。

---

## 2. 场景 A：业务前端 5 行代码嵌入全双工语音助手（Safe `iframe` Widget）

宿主系统（如 OA / CRM / 报销后台）**无需拷贝前端源码**，使用 `prism-live/sdk/embedWidget.ts` 即可在侧边抽屉或指定容器内嵌语音中台：

- **安全机制**：JWT **绝不出现在 URL 查询参数中**；iframe 加载 `/app?embed=1` 并发送 `prism:embed:ready` 后，宿主仅向精确 `targetOrigin` 通过 `postMessage` 注入短期 JWT；iframe 内所有 `/api/*` 请求和 `/ws/local-duplex` 首帧 `setup.authToken` 自动携带该令牌。
- **前提**：在 `prism-live` 的 `PRISM_ALLOWED_ORIGINS` 中把宿主域名加入白名单（如 `https://oa.acme.internal`）。

```ts
import { mountPrismVoiceWidget } from 'prism-live/sdk/embedWidget'

// 1) 从你自己的宿主后端换取当前登录用户的短期 HS256 JWT（不要在浏览器放 jwtSecret）
const { token } = await fetch('/my-backend/prism-session-token').then((r) => r.json())

// 2) 以右侧抽屉形式挂载（支持 mode: 'panel' 嵌到指定 div）
const widget = mountPrismVoiceWidget({
  prismUrl: 'https://voice.acme.internal',
  route: '/app',
  mode: 'drawer',
  jwt: token,
  onReady: () => console.log('Prism Voice Agent ready'),
})

// 可选：从宿主页面按钮直接发起语音/文本指令
widget.sendUtterance('帮我查一下华南区异常订单并准备审批表')
```

---

## 3. 场景 B：企业后端（SSO JWT + 工作流 + MCP + Signed Webhook）

使用零依赖 `prism-live/sdk/prismEnterpriseClient.ts`（Node 20/22 ESM）对接：

```ts
import { createPrismEnterpriseClient } from 'prism-live/sdk/prismEnterpriseClient'

const prism = createPrismEnterpriseClient({
  baseUrl: 'http://prism-live:3001',
  jwtSecret: process.env.PRISM_AUTH_JWT_SECRET!,
  webhookSecret: process.env.PRISM_WEBHOOK_SECRET!,
  principal: {
    tenantId: 'corp_alpha',
    userId: 'alice',
    roles: ['operator', 'approver'],
    dataScopes: ['south-china'],
  },
})

// 1) 为当前登录人签发 10 分钟短期 JWT（返回给前端传给 mountPrismVoiceWidget）
const browserJwt = prism.mintSessionToken()

// 2) 启动跨插件多步工作流
const { run } = await prism.startWorkflow({
  workflowId: 'anomaly-order-intake-approval',
  region: '华南',
})

// 3) 当外部 ERP / 财务系统异步审批完成后，带 HMAC-SHA256 签名回调唤醒挂起工作流
await prism.sendSignedWebhook(run.runId, { approved: true, erpReceipt: 'ERP-2026-0091' })

// 4) 校验全链路哈希链完整性 & 按单 traceId 回溯
const verify = await prism.verifyAuditChain()
const traceEvents = await prism.getAuditEvents({ traceId: run.traceId })
```

### 挂载企业私有数据与业务动作（MCP JSON-RPC 2.0）
无需修改 `prism-live` 代码：将你的 ERP / BI / 工单查询封装为标准 MCP HTTP Server，在 `prism-live` 扩展中心（或 `POST /api/extensions/mcp`）注册端点即可被快慢双脑和 `WorkflowEngine` 统一调度，自动继承 RBAC/ABAC 与声纹双因子护栏。

---

## 4. 场景 C：其他表单/语音应用直连 L1 推理与治理网关（`prism-inference` v1.2）

使用零依赖 `prism-inference/live`（[sdk/prismLiveClient.mjs](../sdk/prismLiveClient.mjs)）或 `prism-inference/sdk`（[sdk/formSchemaSpiClient.mjs](../sdk/formSchemaSpiClient.mjs)）：

```js
import { createPrismLiveClient } from 'prism-inference/live'

const l1 = createPrismLiveClient({
  baseUrl: 'https://inference.acme.internal',
  apiKey: process.env.PRISM_SALES_API_KEY, // 对应网关 PRISM_API_KEYS 中的 sales:<key>
})

// 1) 流式 LLM（指定 fast / reasoning 档位 + 全链路 X-Prism-Trace-Id）
const chat = await l1.streamChat({
  messages: [{ role: 'user', content: '分析华南区超 30 天逾期订单风险' }],
  tier: 'reasoning',
  traceId: 'tr_order_9901',
  onDelta: (chunk) => process.stdout.write(chunk),
})

// 2) L5 成本观测 / 防篡改验链 / 热词飞轮热发布
const usage = await l1.getFinOpsUsage({ tenantId: 'sales' })
const l1Audit = await l1.verifyAuditChain()
const sig = await l1.reportFlywheelSignal({ term: '按揭房', variant: '按街坊', domain: 'credit' })
await l1.approveFlywheelCandidate(sig.candidate.id, { reviewer: 'ops_lead' }) // 零重启热生效
```

---

## 5. 上线前安全与运维检查清单

1. **鉴权闭环**：生产环境务必保持 `PRISM_DEV_OPEN_AUTH=0`（`prism-inference`）与 `PRISM_AUTH_REQUIRED=1`（`prism-live`）。
2. **域名白名单**：`PRISM_ALLOWED_ORIGINS` 仅填写受信任的宿主站点 origin，绝不配置通配符放行未认证跨域 WebSocket。
3. **声纹双因子**：金融/财务审批场景可通过 `POST /api/policy/config` 将 `voice2faMode` 切为 `'strict'`，强制 120s 新鲜度内的本人 CAM++ 声纹 + 显式确认。
4. **周期验链**：建议在定时巡检中每天调用 `GET /v1/audit/verify` 与 `GET /api/audit/verify`，一旦 `valid === false` 立即告警并定位 `brokenAtSeq`。
