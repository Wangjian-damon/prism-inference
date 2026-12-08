# Spec: Evaluation & Hotword Self-Evolution Flywheel (`eval-hotword-flywheel`) — V1

> **所属能力地图**：[spec/capability-map.md](./capability-map.md) · Module ID：`eval-hotword-flywheel`（L5 Wave 3 收官）
> **前置依赖**：[spec/SPEC-audit-compliance-ledger.md](./SPEC-audit-compliance-ledger.md)、[spec/SPEC-finops-model-router.md](./SPEC-finops-model-router.md)
> **目标实现仓库**：`prism-inference`（L1 热词纠偏聚类与热发布）+ `../prism-live`（L2/L3 人工改写与黄金评测用例进化飞轮）
> **状态**：Approved（2026-12-08，`/goal` 授权自动收官）

---

## Assumptions（前置假设）

1. **零新增 npm 依赖**：候选热词聚类、脱敏过滤、审核状态机与黄金回归用例评估完全基于 Node 原生模块实现。
2. **严格人工审核门禁（Human-Approved Hot-Publish）**：系统自动采集脱敏信号并聚合为 `candidate` 候选池，**严禁未经人工 `approve` 自动改写线上热词表或基准评测集**；一旦 `approver`/`admin` 审核通过，新热词与回归用例**零重启热生效**并写入不可篡改的 `audit-compliance-ledger`。
3. **高敏硬阻断**：任何含手机号、身份证、银行卡、密钥（`sk-*`/`AIza*`）或超 6 位纯数字的词汇/文本在进入候选池前即被直接丢弃或脱敏，绝不污染企业公共热词词典与黄金回归集。

---

## 1. Objective（目标）

打通企业级语音 Agent 的 **“线上信号脱敏回收 → 自动聚类成候选资产 → 人工一键审核 → 热发布生效并全量审计”** 自进化飞轮：

1. **`prism-inference` L1 热词自进化引擎（`HotwordFlywheel`）**：
   - 自动回收 `/v1/asr/transcribe` 与 `WS /v2/asr/stream` 产出的 `corrections` 纠偏明细及外部通过 `POST /v1/flywheel/signals` 上报的漏识/手工修正词；
   - 按规范化词条聚类（统计 `hitCount`、`observedVariants`、`tenants`、`domains`、`lastSeenAt`），硬过滤 PII/密钥/长数字；
   - 审核通过（`POST /v1/flywheel/candidates/:id/approve`）后立即合入 `published` 生效热词表，后续 ASR 请求无需重启自动合并生效；驳回（`reject`）后自动抑制重复提名；
   - 支持配置 `PRISM_FLYWHEEL_STATE_PATH` 将候选与已发布词表原子持久化到 `0o600` 文件。
2. **`prism-live` L2/L3 评测与热词进化中枢（`EvalFlywheelStore`）**：
   - 采集脱敏运行期摩擦信号：`form_manual_override`（用户手工修正语音填表值）、`barge_in_false_trigger`（误打断/被拒打断）、`latency_slo_breach`（TTFT/首音超阈）、`asr_correction_feedback`（业务专词误识反馈）；
   - 自动聚类生成两类可审核资产：
     - **`hotword` 候选词**：审核通过后自动注入 `collectDynamicHotwords()`，在 `private-oss-stack` 实时会话中立刻生效；
     - **`golden_case` 候选回归用例**（支持 `eou` / `noise` 确定性回归模板）：审核通过后落盘到 `0o600` 审核集并由 `BenchmarkService` 自动纳入回归评估，持续防止老问题回潮；
   - 暴露 `/api/flywheel/signals`、`/api/flywheel/candidates`、`/api/flywheel/candidates/:id/approve`、`/api/flywheel/candidates/:id/reject`、`/api/flywheel/stats`，审核接口强制 `approver`/`admin` RBAC 权限并写入 `AuditComplianceLedger`。

---

## 2. Tech Stack & Commands

- **`prism-inference`**：Node 20/22 ESM（0 外部依赖）→ `npm test && npm run test:py`
- **`../prism-live`**：Node 22 ESM + TypeScript `5.8.2` + Vitest `3.0.7`（0 新增依赖）→ `npm run typecheck && npm test && npm run bench && npm run build`

---

## 3. Project Structure

```text
prism-inference/
  gateway/
    hotwordFlywheel.mjs         # L1 热词纠偏聚类、PII 过滤、审核热发布与 0o600 原子持久化
    config.mjs                  # 新增 PRISM_FLYWHEEL_STATE_PATH
    server.mjs                  # 自动回收 ASR corrections + 合并 published 热词 + /v1/flywheel/* 路由
  tests/
    hotword-flywheel.test.mjs   # 单测与 HTTP 端到端测试（聚类、PII 硬拦、审核前不生效、审核后热生效、驳回抑制）

../prism-live/
  server/
    flywheel/
      evalFlywheelStore.ts      # L2/L3 摩擦信号脱敏采集、热词/黄金用例候选池、0o600 持久化与审核发布
    extensions/extensionHost.ts # 挂载 EvalFlywheelStore，暴露 getEvalFlywheel()
    privateInferenceBridge.ts   # collectDynamicHotwords() 自动合入已审核热词
    benchmarkService.ts         # 纳入已审核 flywheel 黄金用例 + golden-suite.json flywheelCases
    index.ts                    # 新增 /api/flywheel/* 路由（RBAC + AuditComplianceLedger 留痕）
  benchmarks/
    golden-suite.json           # 新增 flywheelCases（PII 拒入候选池、未审核不热生效门禁）
  tests/
    evalFlywheel.test.ts        # 单测 + API 集成测试（采集聚类、RBAC 审核、热词生效、黄金用例回放、审计留痕）
```

---

## 4. Core Data Contract

```ts
export type FlywheelCandidateKind = 'hotword' | 'golden_case';
export type FlywheelCandidateStatus = 'candidate' | 'approved' | 'rejected';

export interface FlywheelCandidate {
  id: string;
  kind: FlywheelCandidateKind;
  canonicalKey: string;
  term?: string;                   // kind === 'hotword'
  observedVariants?: string[];
  goldenCase?: {
    suiteSection: 'eouCases' | 'noiseCases';
    title: string;
    text: string;
    expectComplete?: boolean;
    expectNoise?: boolean;
  };
  domain: string;
  hitCount: number;
  status: FlywheelCandidateStatus;
  reviewedBy?: string;
  reviewedAt?: string;
  rejectReason?: string;
  createdAt: string;
  updatedAt: string;
}
```

---

## 5. Success Criteria

1. L1 与 L2/L3 飞轮在候选阶段均**绝不自动修改**线上生效热词或黄金基线；审核通过后**零重启热生效**并全量记入哈希链审计账本。
2. 任何含 PII（身份证/手机号/银行卡）或密钥（`sk-*`/`AIza*`）的信号 100% 拦截，绝不进入候选池或已发布热词表。
3. 双仓全量门禁与跨仓 L1→L5 真实端到端联调 100% 通过。
