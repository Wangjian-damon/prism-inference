# Task List: Wave 1 (`memory-fabric` → `workflow-orchestrator` → `private-oss-bridge`)

> 配套计划：[tasks/plan.md](./plan.md) · 目标代码仓库：`../prism-live`（跨仓联调对象：`prism-inference`）

---

## Phase 1: `memory-fabric`（L4 统一长期记忆织网）

### Task 1: `MemoryFabricStore` 核心存储、`privacyGuard` 与 `tuning.ts` 常数登记（TDD）

**Description:** 在 `../prism-live` 建立三层长期记忆内核（`semantic_profile` / `preference` / `episodic_summary`），实现 `PrincipalContext` 目录白名单隔离、`0o600` 原子持久化、默认不落盘隐私授权与撤权物理删文件、高敏 PII/密钥硬拦截、同键冲突检测、30 天情节 TTL / 200 条 LRU 上限，以及 `<= 600` 字硬预算 `buildPromptContext()`。

**Acceptance criteria:**
- [x] 未授权时任何写入均返回 `blocked_no_consent` 且磁盘不产生文件；撤销授权后立即物理删除该主体 JSON 文件。
- [x] 身份证、银行卡、验证码、密码、`sk-*`/`AIza*` Token 及路径穿越 `../` 主体名 100% 拦截；不同 `tenantId/userId` 零串话。
- [x] 同 `canonicalKey` 偏好新旧值冲突时默认返回 `conflict_detected`，显式 `overwrite: true` 可更新；`buildPromptContext()` 输出严格 `<= 600` 汉字。

**Verification:**
- [x] Tests pass: `cd ../prism-live && npx vitest run tests/memoryFabric.test.ts`
- [x] Typecheck passes: `cd ../prism-live && npm run typecheck`

**Dependencies:** None

**Files likely touched (`../prism-live`):**
- `server/memory/types.ts`
- `server/memory/privacyGuard.ts`
- `server/memory/memoryFabricStore.ts`
- `server/tuning.ts`
- `tests/memoryFabric.test.ts`

**Estimated scope:** Medium (5 files)

---

### Task 2: `memoryExtension` 语音工具与 `FormSchemaStore` / `ExtensionHost` / `BackgroundTaskManager` 联动

**Description:** 注册 `memory-fabric` 内置扩展，为 Fast Brain 提供 `remember_memory`（未授权时采用方案 A 弹 `confirm_sheet` 一步开启并写入）、`list_memories`、`forget_memory`（含 `undoAction` 撤销，全量清空需 `confirm-write`）；将 `FormSchemaStore` 的 11 个语义槽位及授权开关与 `MemoryFabricStore` 双向同步（兼容旧 `.prism-profile-vault.json`），并在 `BackgroundTaskManager` 任务完成时自动沉淀 30 天脱敏 `episodic_summary`。

**Acceptance criteria:**
- [x] 未授权时调用 `remember_memory` 返回 `requiresConfirmation: true` + `confirm_sheet`，确认后自动开启授权并写入偏好。
- [x] `FormSchemaStore` 核验落槽的姓名/公司/电话自动进入 `semantic_profile` 分区，既有 `cognitive-form-intake.test.ts` 100% 通过。
- [x] `BackgroundTaskManager` 任务完成且已授权时自动写入脱敏 `episodic_summary`（含 PII 掩码），跨会话可被检索召回。

**Verification:**
- [x] Tests pass: `cd ../prism-live && npx vitest run tests/memoryIntegration.test.ts tests/cognitive-form-intake.test.ts tests/extension-host.test.ts`
- [x] Typecheck passes: `cd ../prism-live && npm run typecheck`

**Dependencies:** Task 1

**Files likely touched (`../prism-live`):**
- `server/memory/memoryExtension.ts`
- `server/extensions/formSchemaEngine.ts`
- `server/extensions/extensionHost.ts`
- `server/backgroundTaskManager.ts`
- `tests/memoryIntegration.test.ts`

**Estimated scope:** Medium (5 files)

---

### Task 3: Memory REST API、双脑上下文注入与 `golden-suite.json` v1.3 门禁

**Description:** 在 `server/index.ts` 暴露 `/api/memory`、`/api/memory/consent`、`/api/memory/:id`、`/api/memory/clear` 管理接口；在 `localDuplexEngine.ts` 将 `MemoryFabricStore.buildPromptContext()` 注入 Fast Brain 与 Slow Brain 上下文；在 `benchmarks/golden-suite.json` 升级至 `v1.3.0` 并增加 `memoryCases` 确定性门禁。

**Acceptance criteria:**
- [x] REST 接口可查询脱敏记忆列表、切换授权（撤权即删盘）、删除单条与清空全部记忆。
- [x] 语音/文本对话轮次在已授权状态下自动注入匹配偏好与情节摘要，未授权时注入为空字符串。
- [x] `npm run bench` 新增 `memoryCases` 全部通过（高敏拦截、未授权零落盘、跨主体隔离、Prompt 预算不超限）。

**Verification:**
- [x] Tests & bench pass: `cd ../prism-live && npm run typecheck && npm test && npm run bench && npm run build`

**Dependencies:** Task 2

**Files likely touched (`../prism-live`):**
- `server/index.ts`
- `server/localDuplexEngine.ts`
- `server/benchmarkService.ts`
- `benchmarks/golden-suite.json`

**Estimated scope:** Medium (4 files)

---

### Checkpoint 1: `memory-fabric` 模块验收
- [x] `cd ../prism-live && npm run typecheck && npm test && npm run bench && npm run build` 全绿
- [x] 在 `prism-live` 形成干净原子提交（`feat(memory): add L4 MemoryFabric three-layer store and voice tools`）

---

## Phase 2: `workflow-orchestrator`（L4 持久化跨插件工作流引擎）

### Task 4: 零 `eval` `templateResolver`、`WorkflowStore` 检查点与 `WorkflowEngine` 状态机内核（TDD）

**Description:** 实现确定性模板变量路径解析器（支持 `{{input.*}}` / `{{memory.*}}` / `{{steps.<id>.output.*}}`，严格阻断原型链 `__proto__`/`constructor`/`prototype`）、按主体隔离的 `0o600` 原子检查点仓库 `WorkflowStore`，以及 `WorkflowEngine` 状态机（推进、挂起、恢复、重启保护、read 重试 vs write 零盲重试、取消与逆序补偿）。

**Acceptance criteria:**
- [x] 零 `eval`/`Function`，原型链注入路径 100% 拒绝；每次节点状态变化均原子落盘检查点。
- [x] 新实例化 `WorkflowEngine` 读取磁盘检查点时，`awaiting_voice_input`/`awaiting_confirmation` 保持可续跑，`running` 中的 `write` 节点强制转为 `interrupted_recoverable` 绝不静默重放。
- [x] `read` 节点支持按 `maxRetries` 退避重试，`write`/`confirm-write` 零自动重试；拒绝审批或取消时逆序执行 `compensationTool`。

**Verification:**
- [x] Tests pass: `cd ../prism-live && npx vitest run tests/workflowEngine.test.ts`
- [x] Typecheck passes: `cd ../prism-live && npm run typecheck`

**Dependencies:** Task 1

**Files likely touched (`../prism-live`):**
- `server/workflow/types.ts`
- `server/workflow/templateResolver.ts`
- `server/workflow/workflowStore.ts`
- `server/workflow/workflowEngine.ts`
- `tests/workflowEngine.test.ts`

**Estimated scope:** Medium (5 files)

---

### Task 5: 5 步标杆闭环 `anomaly-order-intake-approval`、`workflowExtension` 与表单自动唤醒（E2E）

**Description:** 注册标杆内置工作流 `anomaly-order-intake-approval`（MCP 查数优先，未配置 MCP 时明确提示并仅在显式演示开关下使用 `fixtures/` 脱敏数据 → 合并 `MemoryFabric` 档案预填 `FormSchema` → `await_form_ready` 挂起并在表单必填齐全且零冲突/零待确认推演时自动唤醒进入 Step 4 → `human_confirm` 拍板 → 提交并写 `TodoBoard` + 沉淀情节记忆），并通过 `workflowExtension` 暴露 Fast Brain 控制工具。

**Acceptance criteria:**
- [x] E2E 完整跑通：记住华南口径偏好 → 一句话启动 5 步流程 → 查数带入表单 → 挂起等语音补录 → 补齐后自动唤醒进审批确认 → 拍板后提交并落盘待办 + 写入 `episodic_summary`。
- [x] E2E 覆盖重启续跑分支与审批拒签/取消补偿分支；未开启演示开关且无 MCP 时绝不悄悄注入 Demo Mock 数据。

**Verification:**
- [x] Tests pass: `cd ../prism-live && npx vitest run tests/workflowAnchorE2E.test.ts`
- [x] Typecheck passes: `cd ../prism-live && npm run typecheck`

**Dependencies:** Task 2, Task 4

**Files likely touched (`../prism-live`):**
- `server/workflow/builtinWorkflows.ts`
- `server/workflow/workflowExtension.ts`
- `server/extensions/extensionHost.ts`
- `tests/workflowAnchorE2E.test.ts`

**Estimated scope:** Medium (4 files)

---

### Task 6: Workflow REST/WS、快脑黑板/播报联动、画布状态展示与 `workflowCases` 门禁

**Description:** 在 `server/index.ts` 暴露 `/api/workflows`、`/api/workflows/start`、`/api/workflows/:runId/{approve,resume,cancel}`；在 `localDuplexEngine.ts` 注入工作流黑板（`<= 400` 字）并接入 `WHEN_IDLE` 播报与 `workflowUpdate` WS 事件；更新前端 `taskTypes.ts`/`types.ts`/`TaskBlackboardPanel.tsx` 渲染多步工作流进度与操作按钮，并在 `golden-suite.json` 新增 `workflowCases`。

**Acceptance criteria:**
- [x] 前端画布可实时展示多步工作流进度、挂起提示与“批准 / 续跑 / 取消”操作，且与原有单步任务卡片兼容。
- [x] 快脑可依据共享黑板准确回答流程进度，并在 `WHEN_IDLE` 空隙播报挂起引导与最终收口摘要。
- [x] `npm run bench` 新增 `workflowCases`（写门禁阻断、零 eval 路径安全、重启不重放写步骤）100% 通过。

**Verification:**
- [x] Full gate passes: `cd ../prism-live && npm run typecheck && npm test && npm run bench && npm run build`

**Dependencies:** Task 3, Task 5

**Files likely touched (`../prism-live`):**
- `server/index.ts`
- `server/localDuplexEngine.ts`
- `src/engine/taskTypes.ts`
- `src/engine/types.ts`
- `src/components/TaskBlackboardPanel.tsx`
- `server/benchmarkService.ts`
- `benchmarks/golden-suite.json`

**Estimated scope:** Medium-Large (split REST/WS/Bench vs UI Panel into 2 clean commits during implementation so each commit touches <=4 files)

---

### Checkpoint 2: `workflow-orchestrator` 模块验收
- [x] 标杆 5 步端到端闭环（含语音补齐自动唤醒、重启续跑、审批通过与拒签补偿）全部通过
- [x] `cd ../prism-live && npm run typecheck && npm test && npm run bench && npm run build` 全绿并原子提交

---

## Phase 3: `private-oss-bridge`（L1 ↔ L2 私有化全双工桥接）

### Task 7: 服务端 `PrivateInferenceBridge` 客户端 + `LlmService`/`TtsService` 适配（TDD）

**Description:** 实现 `server/privateInferenceBridge.ts`（`0o600` 托管配置 `data/.prism-inference-config.json`、变更 `baseUrl` 强制清空旧 Key、`/v1/health` 探活、带动态热词的 `WS /v2/asr/stream` 流式客户端、`POST /v2/llm/chat/stream` SSE 与 `POST /v2/tts/synthesize/stream` 24kHz PCM16 直通代理、三段同步 `bargeIn` 中止与 `X-Prism-Trace-Id` 透传），并在 `llmService.ts` / `ttsService.ts` 补齐 `prism-inference` 通道。

**Acceptance criteria:**
- [x] 配置脱敏返回且更改 `baseUrl` 必清旧 `apiKey`；权限严格 `0o600`。
- [x] 测试进程内对接真实 `prism-inference` V2 协议（`WS /v2/asr/stream` + SSE LLM + PCM16 TTS）：验证动态热词（Top 80）、`partial` 预览、`final` 纠偏、`tool_calls`、PCM16 播放帧以及 `bargeIn()` 立即中止上游连接。

**Verification:**
- [x] Tests pass: `cd ../prism-live && npx vitest run tests/privateInferenceBridge.test.ts`
- [x] Typecheck passes: `cd ../prism-live && npm run typecheck`

**Dependencies:** Task 1 (optional hotword source from `MemoryFabric`, graceful fallback if empty)

**Files likely touched (`../prism-live`):**
- `server/privateInferenceBridge.ts`
- `server/llmService.ts`
- `server/ttsService.ts`
- `tests/privateInferenceBridge.test.ts`

**Estimated scope:** Medium (4 files)

---

### Task 8: `localDuplexEngine` `private-oss-stack` 路由切换与 `/api/inference/*` 管理接口

**Description:** 在 `server/index.ts` 暴露 `GET/POST /api/inference/config`、`POST /api/inference/test`（含健康摘要）；在 `localDuplexEngine.ts` 支持 `setup.inferenceMode = 'local' | 'private-oss-stack'`，动态汇集激活 `FormSchema` + `MemoryFabric` 热词注入 `WS /v2/asr/stream`，并将插话打断同步广播至本地缓冲、ASR WS 与上游 LLM/TTS `AbortController`，网关不可达且 `fallbackToLocal: true` 时平滑降级至本机引擎。

**Acceptance criteria:**
- [x] 选择 `private-oss-stack` 时 ASR/LLM/TTS 按子开关路由到 `PrivateInferenceBridge`，且上报真实 `turnMetrics`（`partialAsrFirstMs`/`asrMs`/`llmTtftMs`/`ttsFirstAudioMs`）。
- [x] 网关断开或超时且 `fallbackToLocal: true` 时自动回退本机引擎并推送可恢复提示事件，通话不崩溃。
- [x] 浏览器网络请求与 `/api/inference/config` 响应中永不出现明文 `PRISM_API_KEY`。

**Verification:**
- [x] Tests pass: `cd ../prism-live && npx vitest run tests/privateInferenceBridge.test.ts tests/prism-live.test.ts`
- [x] Typecheck passes: `cd ../prism-live && npm run typecheck`

**Dependencies:** Task 7

**Files likely touched (`../prism-live`):**
- `server/localDuplexEngine.ts`
- `server/index.ts`
- `tests/privateInferenceBridge.test.ts`

**Estimated scope:** Small-Medium (3 files)

---

### Task 9: 升级 `PrivateOssAdapter`、统一设置面板卡片与跨仓真实联调验证

**Description:** 将 `src/engine/adapters/PrivateOssAdapterStub.ts` 升级为可实际运行的 `PrivateOssAdapter`（保留 `PRIVATE_OSS_STACK_BLUEPRINT` 导出兼容），在 `LlmBrainModal.tsx`（或设置弹窗）新增统一“私有推理网关”配置卡片（一次填写 `baseUrl` + `apiKey`，勾选 ASR/LLM/TTS 开关与 `fallbackToLocal`，支持一键测试连通性），并同时拉起真实 `prism-inference`（V2）与 `prism-live` 完成跨仓联调验证。

**Acceptance criteria:**
- [x] UI 选择“私有 24G GPU 栈”可一键配置、测试连通性并直接进入实时对话，不再提示“规划占位符”。
- [x] 同时启动本地 `prism-inference` 网关与 `prism-live` 服务，实测连通性、热词流式 ASR、SSE LLM、PCM16 TTS 与 Barge-in 全绿。

**Verification:**
- [x] Full gate (`prism-live`): `cd ../prism-live && npm run typecheck && npm test && npm run bench && npm run build`
- [x] Full gate (`prism-inference`): `cd /Users/macbook/Documents/prism-inference && npm test && npm run test:py`
- [x] Cross-repo live verification against running `prism-inference` V2 gateway

**Dependencies:** Task 8

**Files likely touched (`../prism-live`):**
- `src/engine/adapters/PrivateOssAdapterStub.ts`
- `src/engine/types.ts`
- `src/hooks/useVoiceStudio.ts`
- `src/components/LlmBrainModal.tsx`

**Estimated scope:** Medium (4 files)

---

### Checkpoint 3: Wave 1 完整验收
- [x] `memory-fabric`、`workflow-orchestrator`、`private-oss-bridge` 全部达成 Spec 验收标准
- [x] 双仓全量门禁通过，更新 `spec/capability-map.md` 状态并向用户汇总交付报告
