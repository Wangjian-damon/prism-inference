# Spec: FinOps & Tiered Model Router (`finops-model-router`) — V1

> **所属能力地图**：[spec/capability-map.md](./capability-map.md) · Module ID：`finops-model-router`（L5）
> **目标实现仓库**：`prism-inference`（`/Users/macbook/Documents/prism-inference`）
> **状态**：Approved（2026-12-08）

---

## Assumptions（前置假设，请先核对）

1. **严格保持 `prism-inference` Node 网关 0 外部 npm 依赖**：所有租户配额计量、预算熔断、分级路由与熔断器均用原生 Node ESM 实现。
2. **100% 向下兼容 V1 / V2 现有配置**：未配置 `PRISM_TENANT_POLICIES_JSON` 时，既有 `PRISM_API_KEYS=k1,k2` 与单模型 `PRISM_LLM_UPSTREAM_URL` 行为完全不变；配置了租户策略或 `fast`/`reasoning` 双档上游后自动开启多租户 FinOps 与智能路由。
3. **支持两种租户绑定方式**：① 推荐在 `PRISM_API_KEYS` 中使用 `tenantId:secretKey` 格式（兼容纯 `secretKey` 默认映射为 `key#N`）；② 通过 `PRISM_TENANT_POLICIES_JSON` 为指定 `tenantId` 绑定独立配额（每分钟请求数、日音频秒数、日 Token 上限、日预算元上限与允许模型档位）。
4. **成本计量为轻量实时内存账本 + 可选按日 JSON 落盘**：试点/灰度期支持单进程实时精准统计并暴露 `GET /v1/finops/usage`（供运维看板与 L5 飞轮消费），V2 再接 Redis/Prometheus 集群汇总。

---

## 1. Objective（目标）

在 L1 私有推理算力底座（`prism-inference`）补齐企业级 **FinOps 成本可控与高可用路由**，兑现架构蓝图中“较全云端商业 API 综合成本降低 **70%–85%+** 且单部门故障不拖垮全公司”的核心承诺：

1. **多租户独立配额与预算熔断**：按部门/租户独立计量 ① ASR 音频秒数、② LLM 输入/输出估算 Token、③ TTS 合成字符数、④ 折算人民币估算成本；任一租户触达分钟限流返回 `429 RATE_LIMITED`，触达日配额返回 `429 TENANT_QUOTA_EXCEEDED`，触达日预算熔断返回 `402 BUDGET_EXCEEDED`（绝不影响其他租户）。
2. **大小模型分级智能路由（Tiered LLM Router）**：
   - `fast` 档（默认私有 24G 卡 4B/8B 量化模型）：承接日常口语引导、短句填槽、简单确认（请求短、无复杂推理标记）；
   - `reasoning` 档（云端强模型或内网大卡 32B/72B）：仅在显式传 `tier: 'reasoning'`、或请求包含多工具复杂编排 / 长上下文（超过阈值字符数）/ 复杂分析信号时按策略路由，且受租户 `allowedTiers` 约束（超预算或无权用 `reasoning` 时可自动降级至 `fast` 档并在响应头标注 `X-Prism-Model-Tier: fast; degraded=budget`）。
3. **上游熔断器（Circuit Breaker）与自动降级**：连续失败 `>= 3` 次（超时或 5xx）自动打开熔断窗口（默认 `30s`），期间流量自动切向降级档位（`reasoning -> fast` 或 `fast -> fallback`），半开探测恢复后自动闭环。

---

## 2. Tech Stack & Commands（`prism-inference`）

- **Stack**：Node.js 20/22 ESM（**0 外部 npm 依赖**）
- **Commands**：`npm test && npm run test:py`

---

## 3. Project Structure（`prism-inference`）

```text
gateway/
  auth.mjs                  # 扩展支持 tenantId:apiKey 解析与 tenantId 归属（100% 兼容纯 apiKey）
  config.mjs                # 新增 finops（tenantPolicies / pricing）与 llmTiers（fast / reasoning / circuitBreaker）配置解析
  finops.mjs                # 租户配额检查、按日音频秒数/Token/TTS 字符/CNY 成本计量、预算熔断与快照导出
  modelRouter.mjs           # 大小模型分级路由器（显式 tier / 启发式复杂度判定 / 租户权限降级 / 熔断器状态机）
  server.mjs                # 接入租户配额前置检查、LLM 路由响应头（X-Prism-Model-Tier / X-Prism-Tenant）、新增 GET /v1/finops/usage
tests/
  finops-router.test.mjs    # 单元测试 + Gateway 集成测试（租户隔离配额、日预算熔断 402、复杂度自动分流、熔断降级恢复、/v1/finops/usage）
```

---

## 4. Code Style & Core Contracts

```js
// gateway/finops.mjs
export function createFinOpsMeter({
  tenantPolicies = {},
  defaultPolicy = { maxReqPerMin: 120, dailyAudioSec: 3600, dailyTokens: 500_000, dailyBudgetCny: 0, allowedTiers: ['fast', 'reasoning'] },
  pricing = { asrPerMinCny: 0.02, llmFastPer1kCny: 0.001, llmReasoningPer1kCny: 0.015, ttsPer1kCharsCny: 0.01 },
} = {}) {
  // checkQuota(tenantId, { kind, estimatedTokens, estimatedAudioSec })
  // recordUsage(tenantId, { kind, audioSec, inputTokens, outputTokens, ttsChars, tier })
  // snapshot(tenantId?)
}

// gateway/modelRouter.mjs
export function createTieredLlmRouter({ fastClient, reasoningClient, circuitBreakerThreshold = 3, openWindowMs = 30_000 }) {
  // resolveRoute({ requestedTier, messages, tools, allowedTiers, preferDegradeOnBudget })
  // -> { tier: 'fast' | 'reasoning', client, degradedReason: string | null }
}
```

---

## 5. Testing Strategy & Boundaries

- **Tests (`tests/finops-router.test.mjs`)**：
  - 租户 A 打满 `dailyAudioSec` 或 `dailyBudgetCny` 返回 `429 TENANT_QUOTA_EXCEEDED` / `402 BUDGET_EXCEEDED`，租户 B 仍 100% 正常通行；
  - 简单口语请求自动路由 `fast` 档（响应头 `X-Prism-Model-Tier: fast`），长上下文/显式 `tier: 'reasoning'` 路由 `reasoning` 档；
  - `reasoning` 上游连续 3 次 502 打开熔断器后，第 4 次请求 `0ms` 直接降级至 `fast` 档并带 `X-Prism-Route-Degraded: circuit_open`，窗口过期后自动半开探测恢复；
  - 既有 29 项 Node 测试 + 7 项 Python 测试零回归。
- **Boundaries**：
  - **Always**：0 第三方 npm 依赖；`GET /v1/finops/usage` 强制鉴权，绝不暴露 API Key 明文。
  - **Never**：因租户策略 JSON 格式错误静默忽略导致无限制放行（非法配置启动时 fail-fast 报错）。

---

## 6. Success Criteria

1. 租户 A/B 独立限流、日配额与日预算熔断互不干扰，`GET /v1/finops/usage` 实时返回精确的音频时长、Token、档位分布与估算成本。
2. 分级路由 + 熔断降级在单测与网关集成测试中 100% 按预期切换并透出 `X-Prism-Model-Tier`。
3. `prism-inference` 全量 `npm test && npm run test:py`（含 Node 20/22 CI 兼容）全绿通过。

---

## 7. Out of Scope (Deferred to V2)

- 跨多实例 Redis 分布式配额计数器与 Prometheus `/metrics` OpenMetrics 导出。
- 账单对账导出与企业内部财务系统自动扣费接口。

---

## 8. Resolved Decisions

1. **租户超预算时的 `reasoning` 路由策略**：当租户无权使用 `reasoning` 或接近预算上限时，**自动平滑降级至私有 `fast` 小模型**并在响应头标记 `X-Prism-Model-Tier: fast; degraded=budget`（或 `tier_policy`）；仅整体硬预算超限时返回 `402 BUDGET_EXCEEDED`。
