# Spec: Memory Fabric (`memory-fabric`) — V1

> **所属能力地图**：[spec/capability-map.md](./capability-map.md) · Module ID：`memory-fabric`（L4）
> **目标实现仓库**：`../prism-live`（`/Users/macbook/Documents/prism-live`）
> **状态**：Approved（2026-12-08 已确认全部 3 项设计决策，可进入 Phase 2 Plan 与实现）

---

## Assumptions（前置假设，请先核对）

1. **V1 存储引擎采用本机加密/受限权限原子落盘 JSON（`0o600`）**：与现有 `TodoBoardStore`（`data/.prism-todos.json`）和 `SemanticProfileVaultStore`（`data/.prism-profile-vault.json`）保持一致，**不引入 SQLite/Postgres/向量库新外部依赖**，先满足试点灰度与重启不丢；通过 `MemoryStorageDriver` 接口为 V2 切换企业数据库留好接缝。
2. **隐私默认关闭（Privacy-by-Default）不变**：延续 `COGNITIVE_TUNING.vaultConsentDefault = false` 原则——未获用户显式授权前，**禁止**将任何个人档案、偏好或任务情节摘要写入磁盘；用户撤销授权后立即物理删除该主体的持久化文件。
3. **身份隔离先采用轻契约 `PrincipalContext`**：在 L5 `identity-voice-policy` 上线前，本机单人模式自动注入默认主体 `{ tenantId: 'local', userId: 'default', roles: ['operator'], dataScopes: ['*'], voiceVerified: false }`，磁盘按 `data/memory/<tenantId>/<userId>.json` 分目录隔离，未来接 SSO/多租户无需迁移数据结构。
4. **检索采用确定性关键词 + 语义槽位 + 标签路由（零外置 Embedding 依赖）**：V1 记忆条目规模单用户上限 `<= 200` 条，使用领域/标签/槽位/时间衰减综合评分注入上下文，避免引入额外延迟或本地 Embedding 显存开销；严格控制注入快脑 System Prompt 的预算 `<= 600` 汉字（约 300 tokens）。
5. **100% 兼容既有 `SemanticProfileVaultStore` 与 `FormSchemaStore` 行为**：现有 11 个表单语义槽位、CIP 2.0 认知规划与 `benchmarks/golden-suite.json` v1.2 所有用例保持全绿，且老文件 `.prism-profile-vault.json` 在用户已授权时自动无损迁移/双向同步。

---

## 1. Objective（目标与核心用户故事）

将 `prism-live` 当前**仅服务于表单填槽、仅存 11 个字段、仅单用户**的 `SemanticProfileVaultStore` 升级为 **L4 统一跨扩展长期记忆织网（Memory Fabric）**，支撑标杆业务闭环（**查数分析 → 语音引导填表/补录 → 人工拍板发起审批 + 生成跟进待办**）：

### 核心用户故事

1. **跨会话业务口径与偏好记忆（偏好层 `preference`）**：
   - 用户说：“以后我查华南区订单报表，默认按不含税净额统计，金额单位用万元，优先高亮超 30 天未回款客户。”
   - Fast Brain 在 `<50ms` 内调用 `remember_memory` 落库并返回 `toast_pill` 反馈；次日新开会话用户只说“拉一下上季度华南异常订单”，Slow Brain 自动读取该偏好并按不含税万元口径执行，无需重复交代。
2. **跨插件档案复用（语义档案层 `semantic_profile`）**：
   - 用户此前在 `FormSchema` 填过姓名、电话、所在公司与常用对接人（且已开启记忆授权）；今天查出异常订单后说“把这笔异常单补录进客户异常处理申请表”，系统直接把已授权的基础语义档案 + 查数结论一并带入 `FormSchema` 预填，只针对缺失槽位语音引导补录。
3. **历史任务与审批结论延续（情节记忆层 `episodic_summary`）**：
   - 后台查数、审批或待办完成后，`MemoryFabric` 沉淀一条脱敏精简的情节摘要（如“2026-12-08 华南异常订单审计：确认深圳星辰科技 2 笔逾期合计 48.5 万，已发财务复核”）。下次用户追问“上次星辰科技那个事后来怎么定口径的”，快慢双脑能立刻准确接话。
4. **高敏边界与主权可控（隐私与遗忘护栏）**：
   - 身份证号、银行卡号、短信验证码、手写签名、单次贷款金额/密码等高敏或单次交易字段，无论用户是否说“记住”，**强制拦截绝不写入长期记忆**。
   - 用户随时可口头说“把华南报表按不含税统计这条忘掉”或“清空我的记忆”，系统立即删除对应记录并回报确认；撤销总授权时物理删除磁盘文件。

---

## 2. Tech Stack（技术栈与零新增依赖约束）

- **Runtime & Language**：Node.js 22 ESM + TypeScript `5.8.2`（`../prism-live`）
- **Server / Frontend**：Express `5.1.0` + React `19.0.0` + Vite `6.2.0`
- **Testing & Benchmark**：Vitest `3.0.7` + `tsx scripts/run-benchmark.ts`（`BenchmarkService`）
- **External Dependencies**：**0 新增 npm 依赖**（纯 Node `node:fs` / `node:path` / `node:crypto` + TypeScript 实现）

---

## 3. Commands（可执行验证命令，运行于 `../prism-live`）

```bash
# 类型检查
npm run typecheck

# 运行全量单元与集成测试（Vitest）
npm test

# 运行确定性黄金门禁基准（含新增 memory-fabric 评测项）
npm run bench

# 生产构建校验
npm run build

# 启动本地前后端联调 (Web: http://localhost:5173 | API: http://127.0.0.1:3001)
npm run dev
```

---

## 4. Project Structure（目录规划与接缝）

所有实现落在 `/Users/macbook/Documents/prism-live`：

```text
server/
  memory/
    types.ts                  # PrincipalContext, MemoryKind, MemoryRecord, MemoryRecallQuery, MemoryRecallBundle
    privacyGuard.ts           # 高敏 PII / 密钥 / 单次交易字段确定性拦截与脱敏器（复用 semanticProfileVault 规则）
    memoryFabricStore.ts      # MemoryFabricStore（三层记忆 CRUD、TTL 清理、冲突检测、上下文打分与预算截断、0o600 原子落盘）
    memoryExtension.ts        # 暴露 Fast Brain 工具（remember_memory / list_memories / forget_memory）与状态快照
  extensions/
    semanticProfileVault.ts   # 保留对外导出；内部可桥接或委托给 MemoryFabricStore 的 semantic_profile 分区
    formSchemaEngine.ts       # 接受可选 memoryFabric 注入，授权开关与 11 槽位与 MemoryFabric 双向同步
    extensionHost.ts          # 持有 MemoryFabricStore 实例，注册 memoryExtension，向 Fast/Slow Brain 注入统一记忆提示词
  backgroundTaskManager.ts    # 任务完成时按策略写入脱敏 episodic_summary（仅在用户已授权时）
  index.ts                    # 新增 REST API：GET /api/memory, POST /api/memory/consent, DELETE /api/memory/:id, POST /api/memory/clear
src/
  engine/
    extensionTypes.ts         # 扩展 MemoryItemRecord / MemoryWorkspaceSummary 与可选 Surface 类型（或复用 toast_pill / 侧栏状态）
tests/
  memoryFabric.test.ts        # 单元测试（三层 CRUD、授权隔离、PII 拦截、TTL、冲突、预算截断、跨主体隔离）
  memoryIntegration.test.ts   # 集成测试（ExtensionHost + FormSchemaStore + BackgroundTaskManager 联动）
benchmarks/
  golden-suite.json           # 升级至 v1.3.0，新增 memoryCases 确定性门禁
```

---

## 5. Domain Model & Code Style（核心接口与代码风格样例）

遵循 `../prism-live/AGENTS.md` 约定：所有可调常数登记在 `server/tuning.ts` 并注明来源；持久化文件严格 `0o600` 原子 `tmp + rename`；确定性安全规则先于 LLM 判断执行。

```ts
// server/memory/types.ts
export interface PrincipalContext {
  tenantId: string;
  userId: string;
  roles: string[];
  dataScopes: string[];
  voiceVerified: boolean;
  voiceScore?: number;
}

export type MemoryLayer = 'semantic_profile' | 'preference' | 'episodic_summary';

export interface MemoryRecord {
  id: string;
  layer: MemoryLayer;
  /** 业务域标签，如 'bi_report' | 'form' | 'approval' | 'general' */
  domain: string;
  /** 规范化唯一键（用于同键冲突检测与更新），如 'person.name' 或 'report.south_china.tax_mode' */
  canonicalKey: string;
  title: string;
  value: unknown;
  /** 直接可注入 Prompt 与前端展示的脱敏短句（<= 120 字） */
  displayText: string;
  tags: string[];
  source: 'user_explicit' | 'form_verified' | 'task_completed';
  confidence: 'verified' | 'inferred';
  /** ISO 时间戳；null 表示无自动过期（仅用户删除/撤销授权清除） */
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastRecalledAt?: string;
  recallCount: number;
}

export interface MemoryWriteResult {
  ok: boolean;
  action: 'created' | 'updated' | 'blocked_no_consent' | 'blocked_sensitive' | 'conflict_detected';
  record?: MemoryRecord;
  conflictWith?: MemoryRecord;
  reason?: string;
}
```

### 关键行为规则

1. **三层默认 TTL（登记在 `server/tuning.ts`）**：
   - `semantic_profile`：`null`（长期有效，随表单核验更新，受总授权控制）
   - `preference`：`null`（长期有效，同 `canonicalKey` 新旧值不同且来源均为用户显式表达时，若未传 `overwrite: true` 返回 `conflict_detected` 由快脑确认后覆盖）
   - `episodic_summary`：默认 `30 天`（可配置），单主体上限 `100` 条，超出按 LRU（`lastRecalledAt ?? updatedAt`）淘汰；单主体总记忆上限 `200` 条。
2. **高敏拦截（`privacyGuard.ts`）**：
   - 命中 `HIGH_SENSITIVITY_RE`（身份证、银行卡、验证码、签名、协议、密码、API Key/Bearer Token、`sk-*`/`AIza*` 模式）或 `TRANSACTION_SPECIFIC_RE`（仅限 `semantic_profile` 层拦截单次交易额）时，直接拒绝写入并返回 `blocked_sensitive`，**禁止任何静默落盘**。
   - `episodic_summary` 写入前额外执行 PII 掩码（手机号/证件号/银行卡脱敏），确保情节摘要不含明文敏感串。
3. **上下文注入预算（`buildPromptContext(principal, query, options)`）**：
   - 按 `domain` 命中 + `tags`/关键词重合 + `layer` 权重 + 时间新鲜度排序，精选 Top-K 条目拼装为固定结构短块，**硬截断在 `<= 600` 汉字**（不挤占 Fast Brain 首包延迟）。
   - 未开启授权（`consentGranted === false`）时固定返回空字符串，零额外 token 成本。
4. **Fast Brain 内置语音工具（`memoryExtension.ts`）**：
   - `remember_memory`（`permission: 'write'`）：记住用户的业务口径、常用客户、偏好或习惯；若尚未授权，**返回 `confirm_sheet` + 口头二次确认提示**（“要为你开启本机长期记忆并保存这条偏好吗？”），确认后一步开启授权并落盘（绝不未经确认偷写磁盘）。
   - `list_memories`（`permission: 'read'`）：按关键词/层级列出当前已存记忆（返回脱敏摘要），回答“你都记住了我哪些偏好？”。
   - `forget_memory`（`permission: 'write'`）：按 `id` / 关键词 / 范围删除指定记忆，返回 `undoAction` 支持误删撤销；全量清空需 `confirm-write` 二次确认。
5. **任务完成自动沉淀策略**：当总授权 `consentGranted === true` 时，`BackgroundTaskManager`（及后续 `WorkflowOrchestrator`）在任务正常完成后，自动将脱敏后的 `voiceSummary` + 关键非敏感指标写入 `episodic_summary`（TTL 30 天，随时可通过语音或界面删除）。

---

## 6. Testing Strategy（测试与基准门禁）

| 层级 | 测试位置 | 覆盖重点 |
| :--- | :--- | :--- |
| **单元测试** | `tests/memoryFabric.test.ts` | 三层写入/更新/查询；未授权拦截与撤权物理删文件；身份证/银行卡/API Key 强拦截；同键冲突检测与显式覆盖；TTL 过期清理与 200 条上限淘汰；`tenantId/userId` 跨主体严格隔离；Prompt 注入 `<= 600` 字硬预算；老 `.prism-profile-vault.json` 无损兼容。 |
| **集成测试** | `tests/memoryIntegration.test.ts` | 端到端模拟标杆闭环前两步：① 语音记住“华南报表按不含税万元统计”；② 表单授权并填报基础信息；③ 新会话查询上下文同时召回“华南报表口径偏好 + 基础档案 + 历史任务情节摘要”；④ 语音 `forget_memory` 后再次查询确认彻底消失且可撤销。 |
| **黄金基准** | `benchmarks/golden-suite.json`（v1.3）+ `server/benchmarkService.ts` | 新增 `memoryCases`：高敏拦截 100%、未授权零落盘 100%、多主体零串话 100%、Prompt 预算不超限 100%，纳入 `npm run bench` 强制门禁。 |

---

## 7. Boundaries（三层工程红线）

- **Always（必须做到）**：
  - 所有持久化文件权限为 `0o600` 且原子写入（`tmp` + `rename`），且位于 gitignored 的 `data/` 目录。
  - 所有路径拼接对 `tenantId` / `userId` 做严格白名单清洗（仅允许 `[a-zA-Z0-9_-]`），防止路径穿越（Path Traversal）。
  - 每次提交前在 `../prism-live` 运行完整门禁：`npm run typecheck && npm test && npm run bench && npm run build`。
- **Ask First（改动前需确认）**：
  - 引入任何新 npm 依赖（例如未来 V2 切 SQLite / 向量检索库）。
  - 修改 `FormSchemaStore` 对外 REST 响应结构或破坏现有 `golden-suite.json` v1.2 断言。
  - 开启默认自动记忆授权（将 `vaultConsentDefault` 从 `false` 改为 `true`）。
- **Never（绝对禁止）**：
  - 绝不将身份证号、银行卡号、验证码、原始音频、API Key 或明文密码写入长期记忆。
  - 绝不在用户未开启记忆授权时偷偷写盘，或在用户撤销授权后保留残留磁盘文件。
  - 绝不让不同 `tenantId` 或 `userId` 共享同一内存缓存或文件句柄造成记忆串话。

---

## 8. Success Criteria（可量化验收标准）

1. **跨会话偏好召回**：新开会话输入“查一下上季度华南异常订单”时，`buildPromptContext()` 在 `<5ms`（本机内存索引）内命中先前记录的华南报表口径偏好并注入 Slow Brain，输出预算严格 `<= 600` 汉字。
2. **跨扩展档案联动**：在 `FormSchema` 授权落槽的 `person.name` / `org.name` / `contact.phone` 自动进入 `semantic_profile` 层，可被非表单扩展（如审批单/工单/慢脑查数）读取且不影响既有 `apply_profile_vault` 体验。
3. **高敏与授权红线 100% 通过**：`memoryCases` 中所有高敏注入（身份证/银行卡/API Key/验证码）、未授权写盘尝试、路径穿越构造与跨主体隔离测试 **100% 拦截**。
4. **零回归**：`../prism-live` 现有全部测试、`npm run typecheck`、`npm run bench`（v1.3）与 `npm run build` 全部通过。

---

## 9. Out of Scope (Deferred to V2)

- **向量语义检索（Embedding + ANN）**：V1 单用户记忆 `<= 200` 条，确定性标签/关键词/槽位打分更快且零额外显存占用；规模超千条或接入企业知识库时在 V2 通过 `MemoryRetriever` 接口扩展。
- **外部数据库与多实例同步（PostgreSQL / Redis）**：V1 先面向单机试点与灰度，通过 `MemoryStorageDriver` 接口隔离，多节点集群部署时在 V2 替换存储驱动。
- **后台异步 LLM 记忆蒸馏任务**：V1 的 `episodic_summary` 直接复用 `BackgroundTaskRecord.voiceSummary` + 关键指标脱敏生成，避免额外 LLM Token 消耗；V2 再做跨多轮长对话的周期性归纳压缩。
- **团队共享只读记忆空间（Team / Org Shared Memory）**：V1 仅实现 `tenantId + userId` 个人隔离记忆；部门/企业级公共口径词典待 L5 `identity-voice-policy` 定义部门角色与写权限后在 V2 接入。

---

## 10. Resolved Decisions（已确认决策记录）

1. **未授权时口头“记住……”体验**：采用**方案 A**——返回 `confirm_sheet` / 口头二次确认，确认后一步开启本机长期记忆授权并写入该偏好。
2. **后台任务完成后的情节摘要策略**：总授权开启时，默认**自动沉淀 30 天有效期的脱敏 `episodic_summary`**，支持随时语音/界面删除。
3. **Spec 文档存放归属**：所有 L4/L5 总地图与模块 Spec 统一集中存放在 `prism-inference/spec/` 管理，实现仓库在各模块 Spec 中明确标注。
