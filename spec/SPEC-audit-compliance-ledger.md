# Spec: Audit & Compliance Hash-Chain Ledger (`audit-compliance-ledger`) — V1

> **所属能力地图**：[spec/capability-map.md](./capability-map.md) · Module ID：`audit-compliance-ledger`（L5）
> **前置依赖**：[spec/SPEC-identity-voice-policy.md](./SPEC-identity-voice-policy.md)、[spec/SPEC-workflow-orchestrator.md](./SPEC-workflow-orchestrator.md)
> **目标实现仓库**：`../prism-live`（业务与审批主账本）+ `prism-inference`（L1 推理审计子账本）
> **状态**：Approved（2026-12-08）

---

## Assumptions（前置假设，请先核对）

1. **采用只追加 JSONL + SHA-256 哈希链（零外部数据库依赖）**：每条审计记录以单行 JSON 追加至 `0o600` 文件（`data/audit/ledger.jsonl`），通过 `prevHash -> entryHash` 形成防篡改链；篡改、删行或重排任意历史记录均可被 `verifyChain()` 100% 检出。
2. **全链路强制脱敏（零音频、零明文 PII/密钥）**：复用 `privacyGuard.ts` 的 `redactSensitiveText()` 与字段键名黑名单，审计账本只存脱敏摘要、角色、声纹分数、决策结论、表单 `provenanceLedger` 引用与耗时，绝不落盘原始音频 Base64、身份证/银行卡全文或 API Key。
3. **跨仓库用 `traceId`（`X-Prism-Trace-Id`）无缝串联**：`prism-live` 发起工作流/对话轮次生成 `traceId`，透传给 `prism-inference`；运维或合规审计按单一 `traceId` 即可拼接 L1（ASR/LLM/TTS 档位与热词纠偏统计）+ L2/L3（声纹核验与工具入参）+ L4（工作流每步迁移与 HITL 审批证据）。

---

## 1. Objective（目标）

满足企业内审、金融/政企合规与事后排障要求，建立跨 L1~L4 的 **统一不可篡改脱敏审计账本**：

1. **`prism-live` 业务合规主账本**：
   - 自动记录 4 类核心事件：① `policy.decision`（每次权限/声纹双因子放行或拒绝）；② `tool.executed`（每次 `ExtensionHost` 写工具调用与脱敏入参）；③ `form.submitted`（关联 `receiptId` 与完整 `provenanceLedger` 来源证据）；④ `workflow.transition`（启动、挂起、批准人/声纹置信度、完成或取消补偿）。
   - 提供 `GET /api/audit/events?traceId=&actor=&action=&limit=`（需 `approver`/`admin` 权限，按 `tenantId` 隔离查询）与 `GET /api/audit/verify`（实时校验哈希链完整性并返回 `{ valid, totalEntries, brokenAtSeq }`）。
2. **`prism-inference` L1 推理审计子账本**：
   - 可选配置 `PRISM_AUDIT_LEDGER_PATH` 开启只追加哈希链记录（默认关闭或按需指向 `data/audit/l1-ledger.jsonl`），每次 `/v1/asr/transcribe`、`WS /v2/asr/stream`、`POST /v2/llm/chat/stream`、`POST /v2/tts/synthesize/stream` 均记录 `{ traceId, reqId, tenantId, route, status, tier, elapsedMs, correctionsCount }`（零音频/明文）；
   - 提供鉴权路由 `GET /v1/audit/events` 与 `GET /v1/audit/verify`。

---

## 2. Tech Stack & Commands

- **`../prism-live`**：Node 22 ESM + TypeScript `5.8.2` + Vitest `3.0.7`（0 新增依赖）→ `npm run typecheck && npm test && npm run bench && npm run build`
- **`prism-inference`**：Node 20/22 ESM（0 外部 npm 依赖）→ `npm test && npm run test:py`

---

## 3. Project Structure

```text
../prism-live/
  server/
    audit/
      auditLedger.ts        # 只追加 JSONL SHA-256 哈希链账本（append / query / verifyChain / 自动脱敏）
    extensions/extensionHost.ts  # 写入 policy.decision / tool.executed / form.submitted 审计事件
    workflow/workflowEngine.ts   # 写入 workflow.transition / approval 审计事件
    index.ts                     # 新增 GET /api/audit/events 与 GET /api/audit/verify
  tests/
    auditLedger.test.ts          # 单元测试 + E2E（篡改检测 100%、脱敏扫描 100%、按 traceId 回溯 5 步工作流完整证据链）

prism-inference/
  gateway/
    auditLedger.mjs              # 零依赖 JSONL SHA-256 哈希链账本（与 prism-live 哈希规范一致）
    server.mjs                   # 透传 X-Prism-Trace-Id、写入 L1 推理审计记录、暴露 GET /v1/audit/events & /v1/audit/verify
  tests/
    audit-ledger.test.mjs        # 哈希链防篡改、零 PII/音频泄露、按 traceId 检索测试
```

---

## 4. Code Style & Hash-Chain Specification

为保证 `prism-live` 与 `prism-inference` 账本格式一致、可被同一审计工具验签，定义统一哈希链规范：

```ts
export interface AuditLedgerEntry {
  seq: number;                // 从 1 严格单调递增
  ts: string;                 // ISO-8601 UTC
  traceId: string;
  layer: 'L1_inference' | 'L2_voice' | 'L3_extension' | 'L4_workflow' | 'L5_policy';
  tenantId: string;
  userId: string;
  roles: string[];
  voiceVerified: boolean;
  voiceScore?: number;
  action: string;             // 如 'workflow.approved' | 'policy.denied' | 'l1.llm.stream'
  resource: string;           // 如 'WF-01-ABCD' | 'tool:approve_workflow' | '/v2/llm/chat/stream'
  decision: 'allow' | 'deny' | 'recorded';
  detail: Record<string, unknown>; // 写入前强制递归脱敏
  prevHash: string;           // seq=1 为 'GENESIS'，后续为上一条 entryHash
  entryHash: string;          // sha256(prevHash + '|' + canonicalJson(entryWithoutEntryHash))
}
```

---

## 5. Testing Strategy & Boundaries

- **Tests**：
  - 写入 20 条记录后 `verifyChain()` 返回 `{ valid: true, totalEntries: 20 }`；手动修改第 7 行 JSON 中任意 1 字符或删除第 7 行，`verifyChain()` 精准报告 `{ valid: false, brokenAtSeq: 7 }`；
  - 尝试写入包含身份证号、手机号、`sk-*` 密钥、Base64 音频字段的 `detail`，落盘文件全文正则扫描确认 **0 明文泄漏**；
  - 执行一次完整 5 步标杆工作流后，按单个 `traceId` 查询即可串起启动、预填、语音补齐、声纹/人工审批拍板、提交回执与待办创建全链路。
- **Boundaries**：
  - **Always**：只追加写入（`fs.appendFileSync` + `0o600`）；所有 `detail` 字段写盘前必经脱敏器。
  - **Never**：提供删除或编辑历史审计记录的 API；在审计日志里存储原始音频、身份证/银行卡全文或任何密钥。

---

## 6. Success Criteria

1. 双仓 `verifyChain()` 对合法链 100% 通过、对任意单字节篡改/删行 100% 检出精确行号。
2. 账本文件通过严格脱敏扫描（零明文手机号/证件/银行卡/API Key/音频）。
3. 一次 5 步工作流全链路可按单一 `traceId` 完整回溯。
4. 双仓全量门禁（`prism-live`: `typecheck + test + bench + build`；`prism-inference`: `npm test && npm run test:py`）全绿。

---

## 7. Out of Scope (Deferred to V2)

- 将审计日志实时流式同步至外部 SIEM（Splunk / ELK / SLS）或 WORM 对象存储（S3 Object Lock）。
- 按月自动日志归档切割与冷存加密（V1 单文件满足试点期内数万条记录，保留文件轮转接口）。

---

## 8. Resolved Decisions

1. **默认落盘策略**：`prism-live` 默认开启本机 `data/audit/ledger.jsonl`（`0o600`）；`prism-inference` 默认输出脱敏 stdout 日志，配置 `PRISM_AUDIT_LEDGER_PATH` 后开启磁盘哈希链账本。
