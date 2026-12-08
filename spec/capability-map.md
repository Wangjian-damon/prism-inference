# Capability Map: Prism Enterprise Voice Agent L4 & L5

> **状态**：已对齐范围与演进方向（2026-12-08）
> **目标阶段**：试点可演示 + 可灰度上线（先跑通 1–2 个真实企业业务闭环，再补齐规模化治理）
> **标杆端到端业务闭环（Anchor Scenario）**：
> 「**查数分析**（MCP / 企业数据与报表）→ **语音引导填表/补录**（`FormSchema` CIP 2.0 认知填槽）→ **人工拍板发起审批**（HITL + 声纹/权限护栏）+ **生成跟进待办**（`TodoBoard` 持久化落盘）」
> **关联架构蓝图**：[docs/ENTERPRISE_VOICE_ARCHITECTURE.md](../docs/ENTERPRISE_VOICE_ARCHITECTURE.md)

---

## 1. 模块地图与仓库归属

遵循“**推理算力底座（`prism-inference`）与实时语音编排中枢（`prism-live`）严格解耦、无循环依赖**”原则，L4/L5 + 私有化桥接共拆分为 **8 个可独立验收的稳定模块**：

| Module ID | 层级 | 目标仓库 | 核心职责 | 复用/升级的现有代码接缝 | 依赖（无环） | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `memory-fabric` | **L4** | `prism-live` | 统一跨会话、跨扩展三层长期记忆（语义档案/业务偏好/情节摘要），支持 `PrincipalContext` 隔离、显式授权、TTL、冲突检测、一键遗忘与高敏 PII 硬拦截 | `server/extensions/semanticProfileVault.ts`、`formSchemaEngine.ts`、`extensionHost.ts` | — | ✅ 已落地并过门禁 ([SPEC-memory-fabric.md](./SPEC-memory-fabric.md)) |
| `workflow-orchestrator` | **L4** | `prism-live` | 持久化跨插件多步 DAG / 状态机编排引擎，支持步骤间变量映射、等待语音补录/人工 HITL 挂起、检查点落盘（重启续跑）、失败重试与补偿回滚 | `server/backgroundTaskManager.ts`、`extensionHost.ts`、`src/engine/taskTypes.ts` | `memory-fabric` | ✅ 已落地并过门禁 ([SPEC-workflow-orchestrator.md](./SPEC-workflow-orchestrator.md)) |
| `private-oss-bridge` | **L1↔L2** | `prism-live` + `prism-inference` | 用 `prism-inference/live` V2 SDK 替换 `PrivateOssAdapterStub`，打通 `WS /v2/asr/stream` + SSE LLM + 流式 TTS 与全双工打断，实现 24G GPU 私有化真机闭环 | `prism-live/src/engine/adapters/PrivateOssAdapterStub.ts`、`prism-inference/sdk/prismLiveClient.mjs` | — | ✅ 已落地并跨仓实测通过 ([SPEC-private-oss-bridge.md](./SPEC-private-oss-bridge.md)) |
| `proactive-session-hub` | **L4** | `prism-live` | 长任务优先级排队、跨会话回归自动续报、定时/外部 Webhook 触发主动播报与画布自动联动，以及通话中随时插单/改参 | `server/duplex/proactiveArbiter.ts`、`localDuplexEngine.ts` | `workflow-orchestrator` | ✅ 已落地并过门禁 ([SPEC-proactive-session-hub.md](./SPEC-proactive-session-hub.md)) |
| `identity-voice-policy` | **L5** | `prism-live` | 实名身份（SSO/JWT 角色与部门数据域）+ 3D-Speaker CAM++ 声纹置信度双因子策略引擎（RBAC/ABAC），守卫 `ExtensionHost` 高风险 `confirm-write` | `server/speakerService.ts`、`server/extensions/extensionHost.ts` | — | ✅ 已落地并过门禁 ([SPEC-identity-voice-policy.md](./SPEC-identity-voice-policy.md)) |
| `finops-model-router` | **L5** | `prism-inference` | 推理网关多租户配额、音频分钟数/Token 用量计量、预算熔断与大小模型分级路由（简单引导走私有 4B/8B，复杂推理路由强模型，失败自动降级） | `gateway/rateLimit.mjs`、`gateway/queue.mjs`、`gateway/backends/llmProxy.mjs` | — | ✅ 已落地并过门禁 ([SPEC-finops-model-router.md](./SPEC-finops-model-router.md)) |
| `audit-compliance-ledger` | **L5** | `prism-live` + `prism-inference` | 跨 L1~L4 统一 `traceId` 脱敏审计账本（声纹校验、脱敏工具入参、表单 `provenanceLedger`、工作流状态迁移与 HITL 批准证据），只追加 + 哈希链防篡改 | `gateway/server.mjs` (`auditLog`)、`formSchemaEngine.ts` (`provenanceLedger`) | `identity-voice-policy`, `workflow-orchestrator` | ✅ 已落地并过门禁 ([SPEC-audit-compliance-ledger.md](./SPEC-audit-compliance-ledger.md)) |
| `eval-hotword-flywheel` | **L5** | `prism-inference` + `prism-live` | 脱敏回收 L1 `corrections` 纠偏明细与 L2/L3 人工改写、打断误触、P95 延迟与隐式负反馈，聚类产出候选行业热词与黄金评测用例，审核后热发布 | `gateway/hotwords.mjs`、`prism-live/server/benchmarkService.ts`、`benchmarks/golden-suite.json` | `audit-compliance-ledger`, `finops-model-router` | ✅ 已落地并过门禁 ([SPEC-eval-hotword-flywheel.md](./SPEC-eval-hotword-flywheel.md)) |

---

## 2. 边界共享契约（Boundary Contracts）

为避免跨模块循环依赖，所有模块在边界只依赖以下 4 个最小稳定数据类型（由对应提供方模块 Spec 定义权威 Schema）：

1. **`PrincipalContext`**（消费方：`memory-fabric` / `workflow-orchestrator` / `audit-compliance-ledger`；权威提供方：`identity-voice-policy`，在 L5 上线前由默认单用户 `local-default` 适配器填充）：
   `{ tenantId: string, userId: string, roles: string[], dataScopes: string[], voiceVerified: boolean, voiceScore?: number }`
2. **`TraceContext`**（横切 L1~L4，由会话轮次/工作流启动时生成，透传至 `X-Prism-Trace-Id` 请求头）：
   `{ traceId: string, sessionId: string, workflowRunId?: string, stepId?: string }`
3. **`MemorySnippet`**（由 `memory-fabric` 暴露，供 Fast Brain / Slow Brain / `workflow-orchestrator` 注入上下文）：
   `{ id: string, kind: 'semantic_profile' | 'preference' | 'episodic_summary', scope: string, key: string, value: unknown, displayText: string, confidence: 'verified' | 'inferred', updatedAt: string }`
4. **`WorkflowCheckpoint`**（由 `workflow-orchestrator` 落盘，供 `proactive-session-hub` 续报与 `audit-compliance-ledger` 留痕）：
   `{ runId: string, workflowId: string, status: string, currentStepId: string, contextVars: Record<string, unknown>, pendingInteraction?: unknown, updatedAt: number }`

---

## 3. 分波次演进与构建顺序（Build Order）

严格按依赖拓扑分 3 波推进，每波产出可独立演示与灰度验证的垂直切片：

```text
Wave 1（试点核心闭环 · 当前优先）:
  memory-fabric ──→ workflow-orchestrator ──→ proactive-session-hub
  private-oss-bridge（可与 Wave 1 并行推进，打通 L1 V2 ↔ L2 私有栈）

Wave 2（企业治理与成本可控 · 灰度前必选）:
  identity-voice-policy ──┐
                          ├──→ audit-compliance-ledger
  finops-model-router ────┘

Wave 3（规模化自进化）:
  audit-compliance-ledger + finops-model-router ──→ eval-hotword-flywheel
```

---

## 4. 推进门禁规则

- 每个模块必须按 `SPECIFY → 人工确认 → PLAN → TASKS → IMPLEMENT (TDD)` 闭环推进，不在未批准 Spec 前写业务代码。
- 每个模块 Spec 均存放在本目录，严格按稳定 Module ID 命名：`spec/SPEC-<module-id>.md`。
- 跨仓库改造严禁破坏既有门禁：
  - `prism-inference`：`npm test && npm run test:py`（0 外部 npm 依赖不变）
  - `prism-live`：`npm run typecheck && npm test && npm run bench && npm run build`
