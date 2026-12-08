# Spec: Workflow Orchestrator (`workflow-orchestrator`) — V1

> **所属能力地图**：[spec/capability-map.md](./capability-map.md) · Module ID：`workflow-orchestrator`（L4）
> **前置依赖**：[spec/SPEC-memory-fabric.md](./SPEC-memory-fabric.md)（已批准）
> **目标实现仓库**：`../prism-live`（`/Users/macbook/Documents/prism-live`）
> **状态**：Approved（2026-12-08 已确认全部 2 项设计决策，可进入 Phase 2 Plan 与实现）

---

## Assumptions（前置假设，请先核对）

1. **V1 以“确定性声明式模板 + 受控动态参数映射”为核心，不让 LLM 自由发明无边界 DAG 拓扑**：试点业务（财务/订单/审批/填表）强调可预测、可审计、可回滚。V1 支持注册结构化 `WorkflowDefinition`（内置 1 条标杆模板 + 可扩展 JSON/TS 注册），由 Fast/Slow Brain 匹配意图并填充启动参数，执行引擎严格按状态机推进。
2. **断点持久化延续 `0o600` 原子落盘 JSON（零外部 DB 依赖）**：单机试点/灰度期运行实例存入 `data/workflows/<tenantId>/<userId>.json`；服务重启后处于 `awaiting_voice_input` / `awaiting_confirmation` 的流程可无损恢复，处于 `running` 中断的幂等只读步骤自动标为 `interrupted_recoverable` 等待用户一键续跑（绝不静默重放非幂等写步骤）。
3. **非阻塞双轨体验不变**：所有耗时步骤在后台异步推进，绝不阻塞 Fast Brain 的实时全双工通话；只有遇到 `awaiting_voice_input`（表单缺必填项/冲突待确认）或 `awaiting_confirmation`（高风险审批拍板）时，才通过现有 `ProactiveSpeechArbiter`（`WHEN_IDLE`）播报引导并联动右侧画布。
4. **完全向下兼容既有 `BackgroundTaskManager`**：单步调研/算账任务仍走 `BackgroundTaskManager`（且 `WorkflowOrchestrator` 的 `slow_task` 节点可直接调用 `BackgroundTaskManager` 或 `ExtensionHost.executeSlowTool`），现有 `taskUpdate` 事件与前端卡片保持零破坏。

---

## 1. Objective（目标与标杆业务闭环）

把 `prism-live` 从“单次后台任务（`BackgroundTaskManager`）”升级为 **跨 L3 插件的持久化多步工作流状态机**，跑通选定的标杆企业业务闭环：

### 标杆闭环：`anomaly-order-intake-approval`（异常订单分析 → 补录填表 → 拍板审批 → 生成待办）

用户一句话：“**帮我查一下上季度华南异常订单，把最紧急那笔补录进异常处理申请表，准备好审批单，办完记得加待办跟进。**”

引擎按以下 **5 个声明式状态节点** 串行 + 挂起续跑执行：

1. **Step 1 · `analyze_data`（`slow_tool` / `mcp` / `read`）**：
   - 自动注入 `memory-fabric` 中的业务口径偏好（例如“华南区按不含税万元统计、高亮超 30 天未回款”），调用 MCP / Slow Brain 查数工具并调用 `evaluate_custom_calculator` 确定性精算汇总，输出结构化 `outputs.findings`（如 `{ customerName, orderId, overdueDays, amountWan }`）与对比报表。
2. **Step 2 · `prefill_form`（`extension_fast_tool` / `write`）**：
   - 合并 Step 1 的 `outputs.findings` 与 `memory-fabric` 已授权 `semantic_profile`（经办人姓名、部门、电话），调用 `FormSchemaExtension` 的 `open_form_schema` + `fill_form_fields` 自动落槽；
   - 检测表单是否仍有**未填必填项 / 待确认推演 / 人工主权项**（如审批原因补充、勾选确认）。
3. **Step 3 · `voice_slot_completion`（`await_form_ready` / `interactive_suspend`）**：
   - 若表单尚未齐全，工作流进入 **`awaiting_voice_input`** 挂起状态，检查点立即落盘，并由 `WHEN_IDLE` 播报：“异常数据已经带进申请表了，还差‘处理方案说明’和你的确认，直接口述给我或者在右边点选就行。”
   - 用户在后续语音轮次中通过正常 `fill_form_fields` / `resolve_form_hypotheses` 补齐缺失项后，引擎监听 `FormSchemaStore` 状态变更（或用户说“补齐了，继续走审批”），自动唤醒工作流进入 Step 4！
4. **Step 4 · `hitl_approval_gate`（`human_confirm` / `confirm-write`）**：
   - 汇总完整审批摘要（金额、客户、证据来源、表单填写快照），进入 **`awaiting_confirmation`** 挂起态，向右侧画布推送 `confirm_sheet`，播报关键风险点等待主角拍板；
   - 若未来启用声纹锁，仅 `speakerCanApprove === true` 或界面点击确认才放行；若用户拒绝/取消，触发已执行步骤的可选补偿动作并标记 `cancelled`。
5. **Step 5 · `submit_and_followup`（`composite_write` / `write`）**：
   - 确认通过后正式提交表单/审批单（调用 `submit_form` 或外部 MCP 审批工具），并自动调用 `TodoBoardExtension` 写入跟进待办（如“P0 · 跟进深圳星辰科技 48.5 万回款复核”）；
   - 向 `memory-fabric` 沉淀一条脱敏 `episodic_summary`，通过 `WHEN_IDLE` 播报最终收口结果。

---

## 2. Tech Stack

- **Runtime & Language**：Node.js 22 ESM + TypeScript `5.8.2`（`../prism-live`）
- **Server / Realtime**：Express `5.1.0` + `ws` `8.23.1` + React `19.0.0`
- **Testing & Benchmark**：Vitest `3.0.7` + `BenchmarkService` (`benchmarks/golden-suite.json`)
- **External Dependencies**：**0 新增 npm 依赖**

---

## 3. Commands（运行于 `../prism-live`）

```bash
npm run typecheck
npm test
npm run bench
npm run build
```

---

## 4. Project Structure（`../prism-live`）

```text
server/
  workflow/
    types.ts                     # WorkflowDefinition, WorkflowStepSpec, WorkflowRunRecord, WorkflowCheckpoint, WorkflowEvent
    templateResolver.ts          # 确定性变量路径解析器（{{input.x}} / {{memory.y}} / {{steps.s1.output.z}}，严禁 eval）
    workflowStore.ts             # 按 PrincipalContext 隔离的 0o600 原子持久化检查点仓库
    workflowEngine.ts            # 状态机驱动器（执行、挂起、唤醒、重试、取消、补偿、共享黑板摘要）
    builtinWorkflows.ts          # 标杆内置模板：anomaly-order-intake-approval（含可注入 mock/MCP 数据源适配器）
    workflowExtension.ts         # 注册到 ExtensionHost 的 Fast Brain 工具（start_workflow / resume_workflow / approve_workflow / cancel_workflow / list_workflows）
  extensions/
    extensionHost.ts             # 注入 WorkflowEngine；监听表单状态变化回流给 awaiting_voice_input 流程
  localDuplexEngine.ts           # 将 WorkflowEngine 黑板注入 Fast Brain Prompt，并将 workflowUpdate / surface 推送给前端
  index.ts                       # 新增 REST API：GET /api/workflows, POST /api/workflows/start, POST /api/workflows/:runId/approve, POST /api/workflows/:runId/resume, POST /api/workflows/:runId/cancel
src/
  engine/
    taskTypes.ts                 # 扩展 WorkflowRunSnapshot 类型供画布展示步骤进度条与挂起操作按钮
    types.ts                     # EngineEvent 新增 { type: 'workflowUpdate'; workflow: WorkflowRunSnapshot }
tests/
  workflowEngine.test.ts         # 单元测试（变量解析零 eval、状态迁移、挂起/重启恢复、重试、取消与补偿）
  workflowAnchorE2E.test.ts      # 标杆闭环全链路集成测试（记忆偏好 + 查数 + 表单预填 + 挂起语音补录 + HITL 拒绝/通过 + Todo 落盘 + 情节记忆沉淀）
benchmarks/
  golden-suite.json              # 新增 workflowCases（写门禁阻断、无 eval 模板解析、重启不重放写步骤）
```

---

## 5. Domain Model & Code Style（状态机与零 `eval` 变量映射）

严格遵守 `AGENTS.md` 硬不变量：**禁止 `eval` / `new Function`**，步骤间变量映射通过纯白名单路径求值器 `resolveTemplateValue()` 完成。

```ts
// server/workflow/types.ts
export type WorkflowRunStatus =
  | 'queued'
  | 'running'
  | 'awaiting_voice_input'
  | 'awaiting_confirmation'
  | 'interrupted_recoverable'
  | 'completed'
  | 'cancelled'
  | 'failed';

export type WorkflowStepKind =
  | 'slow_tool'           // 调用 ExtensionHost.executeSlowTool / MCP 慢工具
  | 'fast_tool'           // 调用 ExtensionHost.executeFastTool（如 open_form_schema / fill_form_fields / add_todo）
  | 'await_form_ready'    // 检查当前 FormSchema 必填/冲突是否就绪，未就绪则挂起为 awaiting_voice_input
  | 'human_confirm';      // 挂起为 awaiting_confirmation，推送 confirm_sheet 等待显式拍板

export interface WorkflowStepSpec {
  id: string;
  label: string;
  kind: WorkflowStepKind;
  permission: 'read' | 'write' | 'confirm-write';
  toolName?: string;
  /** 支持 {{input.foo}} / {{memory.bar}} / {{steps.step1.output.baz}} 确定性引用 */
  argsTemplate?: Record<string, unknown>;
  maxRetries?: number; // 仅对 read 步骤生效；write 步骤默认 0，禁止自动盲重试
  confirmPromptTemplate?: string;
  compensationTool?: {
    toolName: string;
    argsTemplate: Record<string, unknown>;
  };
}

export interface WorkflowCheckpoint {
  runId: string;
  workflowId: string;
  workflowTitle: string;
  traceId: string;
  principalKey: string;
  status: WorkflowRunStatus;
  currentStepIndex: number;
  input: Record<string, unknown>;
  stepStates: Array<{
    stepId: string;
    label: string;
    status: 'pending' | 'running' | 'waiting' | 'done' | 'failed' | 'cancelled' | 'compensated';
    attempts: number;
    output?: Record<string, unknown>;
    error?: string;
    startedAt?: number;
    completedAt?: number;
  }>;
  pendingPrompt?: string;
  voiceSummary?: string;
  createdAt: number;
  updatedAt: number;
}
```

### 关键安全与可靠性规则

1. **重启恢复幂等保护（Crash-Safe Recovery）**：
   - `WorkflowEngine` 启动时扫描检查点：
     - `awaiting_voice_input` / `awaiting_confirmation` → 保持原等待态并暴露在共享黑板与画布中，用户说话或点击即可无缝续跑；
     - `running`（因进程崩溃中断）→ 统一转为 `interrupted_recoverable`；若中断节点为 `read` 允许用户确认后重试，若为 `write` 明确提示可能已部分执行，**绝不在重启时静默自动重放写操作**。
2. **写操作零自动盲重试 & 取消补偿**：
   - 仅 `permission === 'read'` 的步骤支持 `maxRetries`（默认最多 2 次退避重试）；`write` / `confirm-write` 默认 `maxRetries = 0`。
   - 用户在 `awaiting_confirmation` 拒绝或主动取消流程时，按逆序执行已完成步骤声明的 `compensationTool`（例如撤销临时草稿标记）并记录状态为 `compensated`。
3. **黑板与播报协同**：
   - `WorkflowEngine.getSharedBlackboardPrompt()` 注入正在进行或等待确认的工作流摘要（`<= 400` 汉字），让 Fast Brain 在通话中随时准确回答“刚才那个审批流程到哪一步了？”。

---

## 6. Testing Strategy

| 层级 | 测试位置 | 覆盖重点 |
| :--- | :--- | :--- |
| **单元测试** | `tests/workflowEngine.test.ts` | 零 `eval` 模板解析（含防原型链污染 `__proto__`/`constructor`）；正常 5 步推进；`await_form_ready` 挂起与唤醒；`human_confirm` 声纹/权限拒绝拦截与通过；read 重试 vs write 零盲重试；进程重启恢复（新实例化 `WorkflowEngine` 读取旧检查点续跑）；取消与逆序补偿。 |
| **标杆 E2E 集成测试** | `tests/workflowAnchorE2E.test.ts` | 完整串联 `MemoryFabricStore` + `ExtensionHost`（`FormSchemaStore` + `TodoBoardStore` + 模拟 MCP 查数工具）+ `WorkflowEngine`：验证“记住华南口径 → 一句话发起异常订单流程 → 自动查数带入表单 → 挂起等语音补录缺失项 → 补录后自动进审批确认 → 拍板后提交并写入 TodoBoard + 沉淀情节记忆”全链路通过。 |
| **黄金门禁** | `benchmarks/golden-suite.json` | 新增 `workflowCases`：未拍板写门禁 100% 阻断、原型链路径注入 100% 阻断、重启后 `running` 写步骤 100% 转 `interrupted_recoverable` 不静默重放。 |

---

## 7. Boundaries

- **Always**：检查点文件权限 `0o600` 原子落盘；所有写步骤前必须校验 `permission` 与审批态；每次步骤完成即刷新检查点并广播 `workflowUpdate`。
- **Ask First**：新增内置工作流模板之外的任意自由代码执行节点；允许 LLM 在运行时动态修改已定义好的高风险 `confirm-write` 节点跳过确认；引入外部队列/数据库中间件。
- **Never**：在模板求值器中使用 `eval` / `Function`；在重启恢复时静默自动重放 `write`/`confirm-write` 节点；在检查点文件中落盘高敏 PII（沿用 `memory-fabric` 的脱敏掩码器过滤 `output` 摘要）。

---

## 8. Success Criteria

1. 标杆 5 步闭环 `tests/workflowAnchorE2E.test.ts` 全链路通过（含挂起等待语音补录、重启实例化恢复、人工拍板放行与拒签取消两条分支）。
2. 从用户口述“帮我把刚才那笔异常订单走填表审批”到触发 Step 1 + 推送画布进度卡片响应耗时 `< 150ms`（不阻塞实时语音通话）。
3. 进程重启后，`awaiting_voice_input` 与 `awaiting_confirmation` 流程 100% 无损续跑；中断中的 `write` 步骤 100% 转为 `interrupted_recoverable`。
4. `../prism-live` 全量 `npm run typecheck && npm test && npm run bench && npm run build` 全部通过。

---

## 9. Out of Scope (Deferred to V2)

- **并行扇出/汇聚（Parallel Fan-Out / Join DAG）与可视化拖拽流程编排器**：V1 聚焦线性 + 条件分支 + 挂起续跑，已完全覆盖标杆业务闭环；复杂并行审批流在 V2 扩展。
- **分布式定时调度器与跨机 Worker 集群**：V1 由单机事件驱动 + 下一模块 `proactive-session-hub` 承接定时回访；多机高可用队列待 V2/L5 规模化阶段引入。
- **自动从自然语言编译任意新 WorkflowDefinition**：V1 仅支持注册审定模板 + 动态参数填充，确保试点可控与合规。

---

## 10. Resolved Decisions（已确认决策记录）

1. **表单补齐后的唤醒方式**：采用**方案 A**——当工作流挂起在 Step 3（`awaiting_voice_input`）且用户补齐表单必填项、无未裁决冲突后，**自动唤醒推进到 Step 4**（弹出审批确认卡片并由 `WHEN_IDLE` 语音播报待拍板）。
2. **标杆闭环 Step 1 的默认数据源**：**优先调用已注册的真实企业 MCP 查数工具**；未配置 MCP 时明确提示，仅在显式开启演示开关时回退到 `fixtures/` 脱敏数据集（严格遵守无 Mock 泄漏红线）。
