# Implementation Plan: Wave 1 — L4 Core (`memory-fabric`, `workflow-orchestrator`) & `private-oss-bridge`

Source specs:
- [spec/capability-map.md](../spec/capability-map.md)
- [spec/SPEC-memory-fabric.md](../spec/SPEC-memory-fabric.md) (Approved)
- [spec/SPEC-workflow-orchestrator.md](../spec/SPEC-workflow-orchestrator.md) (Approved)
- [spec/SPEC-private-oss-bridge.md](../spec/SPEC-private-oss-bridge.md) (Approved)

## Overview

在 `../prism-live`（当前基线 `666826d`：`39/39` Vitest 通过、`34/34` 黄金基准通过、`typecheck`/`build` 通过）按严格无环依赖顺序分 3 个阶段增量落地 Wave 1 核心能力：
1. **Phase 1 (`memory-fabric`)**：将单用户表单专属 `SemanticProfileVaultStore` 升级为跨扩展三层长期记忆织网（`semantic_profile` / `preference` / `episodic_summary`），严格隐私默认关闭、高敏硬拦截与 `<=600` 字上下文预算；
2. **Phase 2 (`workflow-orchestrator`)**：新增零 `eval`、检查点落盘、支持语音挂起与人工拍板的 5 步标杆跨插件工作流引擎（`anomaly-order-intake-approval`：查数分析 → 表单预填 → 语音补录自动唤醒 → HITL 拍板 → 提交与待办 + 情节记忆沉淀）；
3. **Phase 3 (`private-oss-bridge`)**：通过服务端 BFF 桥接替换 `PrivateOssAdapterStub`，无缝接通 `prism-inference` V2 流式协议（`WS /v2/asr/stream` + SSE LLM + 24kHz PCM16 TTS），实现密钥零下发浏览器、动态热词贯通与三段同步打断。

全程**零新增 npm 依赖**，每个任务均按 TDD（先写失败测试 → 最小实现 → 重构验证）推进，每完成 1 个模块过一次完整门禁检查点。

## Architecture Decisions

- **边界共享契约先行**：在 `server/memory/types.ts` 确立 `PrincipalContext`（默认 `tenantId: 'local', userId: 'default'`），`memory-fabric` 与 `workflow-orchestrator` 均按 `<tenantId>/<userId>` 隔离持久化，L5 `identity-voice-policy` 上线时零数据迁移。
- **老数据与现有测试零破坏**：`FormSchemaStore` 继续对外保留 `apply_profile_vault` / `set_vault_consent` / `clear_vault` 语义；内部同步绑定 `MemoryFabricStore` 的 `semantic_profile` 分区，并支持旧 `.prism-profile-vault.json` 无损迁移。
- **确定性安全优于模型提示词**：PII/密钥拦截（`privacyGuard.ts`）、变量路径解析（`templateResolver.ts` 零 `eval` + 防原型链污染）、写步骤重启保护（`interrupted_recoverable` 零静默盲重放）、变更 `baseUrl` 强制清旧 Key，全部由确定性 TypeScript 代码强保证并纳入 `benchmarks/golden-suite.json` 门禁。
- **服务端 BFF 桥接私有算力**：`PrivateOssAdapter` 复用现有 `/ws/local-duplex` 通道并传 `inferenceMode: 'private-oss-stack'`，由服务端 `PrivateInferenceBridge` 调用 `prism-inference` V2，确保 `PRISM_API_KEY` 永不进入浏览器且免费继承 Silero VAD、CAM++ 声纹锁、扩展宿主与工作流能力。

## Dependency Graph

```text
Task 1 (MemoryFabricStore + privacyGuard)
  └─▶ Task 2 (memoryExtension + Form/Task/Host 联动)
        └─▶ Task 3 (Memory REST + Prompt 注入 + Bench v1.3)
              │
              ▼ [Checkpoint 1: memory-fabric]
Task 4 (templateResolver + WorkflowStore + WorkflowEngine)
  └─▶ Task 5 (5步标杆模板 + workflowExtension + 表单自动唤醒 + E2E)
        └─▶ Task 6 (Workflow REST/WS + 黑板播报 + 画布进度 + Bench)
              │
              ▼ [Checkpoint 2: workflow-orchestrator]
Task 7 (PrivateInferenceBridge 客户端 + LLM/TTS 适配)   ◀── 可在 Checkpoint 1 后独立验证
  └─▶ Task 8 (localDuplexEngine 切换 + /api/inference/* 配置探活)
        └─▶ Task 9 (PrivateOssAdapter + 统一网关设置卡 + 跨仓真机联调)
              │
              ▼ [Checkpoint 3: Wave 1 Complete]
```

## Task List

详细可执行任务与验收/验证步骤见 [tasks/todo.md](./todo.md)：

### Phase 1: `memory-fabric`（目标仓库 `../prism-live`）
- [ ] Task 1: 实现 `MemoryFabricStore` 三层存储、`privacyGuard` 与 `tuning.ts` 常数登记（TDD）
- [ ] Task 2: 实现 `memoryExtension` 语音工具并与 `FormSchemaStore` / `ExtensionHost` / `BackgroundTaskManager` 联动
- [ ] Task 3: 暴露 `/api/memory/*` REST 接口、接入 `localDuplexEngine` 上下文注入并升级 `golden-suite.json` v1.3

### Checkpoint 1: `memory-fabric`
- [ ] `../prism-live` 运行 `npm run typecheck && npm test && npm run bench && npm run build` 全绿
- [ ] 现有 39 项测试与 34 项黄金用例零回归，新增 `memoryCases` 100% 通过

### Phase 2: `workflow-orchestrator`（目标仓库 `../prism-live`）
- [ ] Task 4: 实现零 `eval` `templateResolver`、`WorkflowStore` 原子检查点与 `WorkflowEngine` 状态机内核（TDD）
- [ ] Task 5: 实现 5 步标杆闭环 `anomaly-order-intake-approval`、`workflowExtension` 与表单补齐自动唤醒（E2E）
- [ ] Task 6: 接入 `/api/workflows/*`、`workflowUpdate` 实时推送、快脑黑板/播报联动、画布状态展示与 `workflowCases` 门禁

### Checkpoint 2: `workflow-orchestrator`
- [ ] 标杆 5 步端到端测试全绿（含挂起等待、重启恢复、审批通过与拒签补偿双分支）
- [ ] `../prism-live` 全量门禁 `typecheck + test + bench + build` 全绿

### Phase 3: `private-oss-bridge`（目标仓库 `../prism-live`，联调 `prism-inference`）
- [ ] Task 7: 实现服务端 `PrivateInferenceBridge`（`0o600` 配置、WS 流式 ASR + 动态热词、SSE LLM、PCM16 TTS 与三段打断中止）
- [ ] Task 8: 接入 `localDuplexEngine`（`inferenceMode: 'private-oss-stack'` + `fallbackToLocal` 降级）与 `/api/inference/*` API
- [ ] Task 9: 升级 `PrivateOssAdapterStub` 为可运行 `PrivateOssAdapter`、新增统一私有推理网关设置卡并完成跨仓真网关联调

### Checkpoint 3: Wave 1 Complete
- [ ] 启动真实 `prism-inference` 网关 + `prism-live` 跑通全链路语音/文本/工具/打断验证
- [ ] 双仓门禁全部通过：`prism-live` (`typecheck + test + bench + build`) 与 `prism-inference` (`npm test && npm run test:py`)

## Risks and Mitigations

| Risk | Impact | Mitigation |
| :--- | :--- | :--- |
| `FormSchemaStore` 现有测试依赖 `.prism-profile-vault.json` 独立行为 | High | `MemoryFabricStore` 与 `SemanticProfileVaultStore` 双向同步，保留旧构造函数与文件路径默认兼容，Task 2 跑全量 `cognitive-form-intake.test.ts` 防回归 |
| 快脑 Prompt 注入记忆 + 工作流黑板导致首包延迟上升 | Med | 记忆硬预算 `<= 600` 字、工作流黑板硬预算 `<= 400` 字；未授权或无活跃流程时注入为空字符串，零额外 token |
| 表单字段齐全判断误触发自动唤醒（例如存在未确认推演或冲突） | High | `await_form_ready` 严格检查 `progress.complete === true && conflicts.length === 0 && pendingHypotheses.length === 0`，缺一不可 |
| 私有网关断连或慢响应卡死全双工通话 | High | 所有上游调用带 `timeoutMs` 与 `AbortController`，`fallbackToLocal: true` 默认平滑降级本机引擎并透出状态提示 |
| 两个仓库之间协议字段细节漂移（如 `WS /v2/asr/stream` `start` 帧） | Med | Task 7 协议联调测试直接对接 `prism-inference/gateway/server.mjs` 或逐字段对齐 [docs/V2_STREAMING_PROTOCOL.md](../docs/V2_STREAMING_PROTOCOL.md) |

## Open Questions

无未决阻塞项；Wave 1 三份 Spec 的全部设计决策已确认落盘。待你确认本实施计划后，即从 **Task 1 (`memory-fabric`)** 开始按 TDD 逐步交付。
