# Spec: Proactive Session Hub (`proactive-session-hub`) — V1

> **所属能力地图**：[spec/capability-map.md](./capability-map.md) · Module ID：`proactive-session-hub`（L4 收尾）
> **前置依赖**：[spec/SPEC-workflow-orchestrator.md](./SPEC-workflow-orchestrator.md)（已落地）
> **目标实现仓库**：`../prism-live`（`/Users/macbook/Documents/prism-live`）
> **状态**：Approved（2026-12-08）

---

## Assumptions（前置假设，请先核对）

1. **零新增 npm 依赖**：优先级队列、重连续报聚合、HMAC-SHA256 Webhook 验签与防重放均采用 Node 原生 `node:crypto` + TypeScript 实现。
2. **复用现有 `ProactiveSpeechArbiter` 的 `WHEN_IDLE` 静默门槛**：延续 `VOICE_TUNING_SPECS.proactiveIdleQuietMs`（`650ms`）防抢话底线，不打断用户正在说的话。
3. **Webhook 外部回调默认关闭（Fail-Closed）**：仅在配置 `PRISM_WEBHOOK_SECRET` 后启用 `POST /api/workflows/:runId/webhook`，强校验 `X-Prism-Signature`（HMAC-SHA256）+ `X-Prism-Timestamp`（±300s 防重放窗口），未配密钥时返回 `503`。
4. **单机内存调度 + 持久化事件收件箱**：跨会话待播报事件落盘到 `data/proactive/<tenantId>/<userId>.json`（`0o600`），用户关页重连后最多汇总 1 条自然口语简报，绝不连珠炮刷屏播报。

---

## 1. Objective（目标）

补齐 L4 最后一块实时主动协同拼图，把当前“单会话平铺 FIFO 的 `ProactiveSpeechArbiter`”升级为 **多任务优先级仲裁 + 跨会话回归续报 + 外部异步回调唤醒中枢**：

1. **三级播报优先级仲裁（`P0_CONFIRM > P1_WORKFLOW > P2_TASK`）**：高风险审批待拍板与阻塞型工作流优先于普通只读调研汇报；支持同 `runId` 合并去重（同一流程连续状态变更只播报最新一条，避免啰嗦）。
2. **跨会话重连自动续报（Reconnect Catch-Up）**：用户刷新页面或隔天重连 `/ws/local-duplex` 时，中枢扫描未完结的 `awaiting_confirmation` / `awaiting_voice_input` / `interrupted_recoverable` 流程及离线期间完成的异步通知，合并为 1 句自然摘要在问候后（或替代泛泛问候）汇报，并同步向右侧画布推送最新 `workflowUpdate` 卡片。
3. **外部长任务 Webhook 回调唤醒（External Async Callback）**：支持工作流新增 `await_webhook` 步骤（或接收外部 ERP/审批系统回调 `POST /api/workflows/:runId/webhook`），验签通过后自动推进挂起工作流，若用户在线则按 `WHEN_IDLE` 主动播报进展，若离线则写入持久化收件箱等重连续报。

---

## 2. Tech Stack & Commands（`../prism-live`）

- **Stack**：Node 22 ESM、TypeScript `5.8.2`、Express `5.1.0`、`ws` `8.23.1`、Vitest `3.0.7`（**0 新增依赖**）
- **Commands**：`npm run typecheck && npm test && npm run bench && npm run build`

---

## 3. Project Structure（`../prism-live`）

```text
server/
  duplex/
    proactiveArbiter.ts        # 升级支持 priority (0|1|2)、dedupeKey 同任务去重与可选自动关联 surface 联动
    proactiveSessionHub.ts     # 跨会话收件箱 (0o600)、重连聚合摘要生成器、HMAC-SHA256 Webhook 验签与防重放缓存
  workflow/
    types.ts                   # 扩展 WorkflowStepKind += 'await_webhook' 与 WorkflowRunStatus += 'awaiting_external'
    workflowEngine.ts          # 支持 handleWebhookCallback(principal, runId, payload) 推进 awaiting_external 流程
  localDuplexEngine.ts         # handleSetup 接入重连续报摘要与待处理工作流卡片回放
  index.ts                     # 新增 POST /api/workflows/:runId/webhook（HMAC + 防重放）与 GET /api/proactive/inbox
tests/
  proactiveSessionHub.test.ts  # 单元测试（优先级插队、同 ID 去重、重连单句聚合、Webhook 验签/防重放/离线入箱）
```

---

## 4. Code Style & Core Contract

```ts
export type ProactivePriority = 0 | 1 | 2; // 0=P0_CONFIRM, 1=P1_WORKFLOW, 2=P2_TASK

export interface ProactiveNotice {
  id: string;
  dedupeKey: string;
  priority: ProactivePriority;
  spokenText: string;
  workflowRunId?: string;
  createdAt: number;
}

export function verifyWebhookSignature(input: {
  secret: string;
  timestampSec: string;
  rawBody: string;
  signatureHex: string;
  nowMs?: number;
  maxSkewSec?: number; // default 300s
}): { ok: boolean; reason?: string };
```

---

## 5. Testing Strategy & Boundaries

- **Tests (`tests/proactiveSessionHub.test.ts`)**：验证 P0 审批通知严格插队到 P2 调研前；同 `dedupeKey` 连续入队只播报最新文本；离线触发的回调写入 `0o600` 收件箱并在重连时合并为 1 条 `<= 90` 字口语简报后标记已读；篡改签名 / 过期时间戳（>300s）/ 重放同一 nonce 100% 返回 401/403。
- **Boundaries**：
  - **Always**：恒定时间 `crypto.timingSafeEqual` 比对 HMAC 签名；重连简报严格 `<= 1` 句不轰炸用户。
  - **Never**：在未配置 `PRISM_WEBHOOK_SECRET` 时放行无鉴权外部 Webhook；在用户正在讲话时强行插话播报。

---

## 6. Success Criteria

1. P0/P1/P2 优先级仲裁、同 `dedupeKey` 合并去重、跨会话离线入箱与重连单句续报 100% 单元测试通过。
2. 签名正确的外部审批回调可唤醒 `awaiting_external` 工作流并触发 `WHEN_IDLE` 播报；伪造或重放请求 100% 拦截。
3. `../prism-live` 全量 `typecheck + test + bench + build` 零回归通过。

---

## 7. Out of Scope (Deferred to V2)

- 企业 IM（企微/飞书/钉钉）与短信多渠道离线推送网关。
- 基于 Cron 的周期性主动巡检调度器（可后续接外部调度器调用 Webhook）。

---

## 8. Resolved Decisions

1. **重连时的首句播报体验**：当用户重连且存在待确认审批或离线新进展时，**直接用这 1 句进展简报替代默认问候语**，避免重复寒暄。
