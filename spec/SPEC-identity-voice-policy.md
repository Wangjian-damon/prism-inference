# Spec: Identity & Voiceprint 2FA Policy Engine (`identity-voice-policy`) — V1

> **所属能力地图**：[spec/capability-map.md](./capability-map.md) · Module ID：`identity-voice-policy`（L5）
> **目标实现仓库**：`../prism-live`（`/Users/macbook/Documents/prism-live`）
> **状态**：Approved（2026-12-08）

---

## Assumptions（前置假设，请先核对）

1. **零新增 npm 依赖**：企业实名令牌验证采用标准 HMAC-SHA256 签名 JWT（`HS256`，Node 原生 `node:crypto` + `timingSafeEqual`）；本机未配置 `PRISM_AUTH_JWT_SECRET` 时默认退回 `DEFAULT_LOCAL_PRINCIPAL`（零破坏现有单机演示体验）。
2. **严格复用官方 3D-Speaker CAM++ 参数**：声纹置信度阈值继续读取 `CAMPP_SPECS.defaultThreshold`（`0.6`），绝不拍脑袋另起阈值；高风险双因子声纹校验增加“新鲜度窗口（默认 `120s`）”，防止历史陈旧声纹被后续旁人复用。
3. **RBAC + ABAC 数据域双维度**：内置 4 个清晰角色（`viewer` 只读 / `operator` 读写与填表 / `approver` 可审批拍板 / `admin` 含系统配置与清库），叠加 `dataScopes`（如 `['south-china']` vs `['*']`）做数据域过滤。
4. **双因子策略可按环境开关**：本机默认 `voice2faMode: 'when_enrolled'`（一旦已录主角声纹且处于声纹锁模式，高风险 `confirm-write` 必须通过声纹核验；未录声纹时允许显式人工点击/确认），企业灰度可配 `voice2faMode: 'strict'` 强制要求声纹 + 显式确认。

---

## 1. Objective（目标）

为 `prism-live` 建立统一的 **实名身份 + 声纹双因子权限策略引擎（RBAC/ABAC + Voiceprint 2FA）**，守卫 L3 `ExtensionHost` 工具调用、L4 `MemoryFabric` 多租户读写与 `WorkflowEngine` 高风险审批拍板：

1. **统一身份解析（`PrincipalResolver`）**：
   - 从 HTTP 请求头（`Authorization: Bearer <jwt>`）或 WebSocket 握手请求解析并验签企业 `PrincipalContext`（`tenantId`、`userId`、`roles`、`dataScopes`），替换写死的 `DEFAULT_LOCAL_PRINCIPAL`；
   - 验签失败或过期直接返回 `401 UNAUTHORIZED`（当启用 `PRISM_AUTH_REQUIRED=1` 时强制鉴权）。
2. **工具与工作流策略评估（`PolicyEngine.evaluate()`）**：
   - `viewer` 调用任何 `write` / `confirm-write` 工具或启动写工作流 → 确定性拒绝（`403 ROLE_FORBIDDEN`）；
   - `operator` 调用 `approve_workflow`（需 `approver` 或 `admin` 角色，或显式授权）→ 按角色规则拒绝；
   - 访问超出 `principal.dataScopes` 的业务域（例如仅具 `east-china` 权限却查 `south-china` 数据）→ 确定性拒绝（`403 DATA_SCOPE_DENIED`）；
   - 高风险 `confirm-write`（如 `approve_workflow`、`submit_active_form`、`forget_memory(clearAll)`）在开启声纹双因子策略时，校验“**最新声纹核验通过 (`canApproveWrite === true`, `similarity >= threshold`, 距今 <= 120s)** + **显式确认 (`confirmed === true`)**”，旁人插话 100% 拦截（`403 VOICEPRINT_2FA_REQUIRED`）。
3. **跨模块透传 `PrincipalContext`**：把已解析的 `PrincipalContext` 一路透传给 `MemoryFabricStore`、`WorkflowEngine` 与下一步 `audit-compliance-ledger`，实现真正的多用户多租户端到端隔离。

---

## 2. Tech Stack & Commands（`../prism-live`）

- **Stack**：Node 22 ESM、TypeScript `5.8.2`、Express `5.1.0`、`sherpa-onnx-node`（既有 CAM++）、Vitest `3.0.7`（**0 新增依赖**）
- **Commands**：`npm run typecheck && npm test && npm run bench && npm run build`

---

## 3. Project Structure（`../prism-live`）

```text
server/
  security/
    jwtAuth.ts            # 零依赖 HS256 JWT 签发/验签器 + HTTP/WS PrincipalContext 解析器
    policyEngine.ts       # RBAC/ABAC + 声纹双因子（新鲜度 120s + CAM++ canApproveWrite）确定性策略引擎
  extensions/
    types.ts              # FastToolExecutionContext 增加 principal?: PrincipalContext, voiceVerifiedAt?: number, voiceSimilarity?: number
    extensionHost.ts      # executeFastTool 接入 PolicyEngine 前置评估，并将 principal 透传给 MemoryFabric / WorkflowEngine
  localDuplexEngine.ts    # 将实时 CAM++ 声纹识别结果（similarity / canApproveWrite / timestamp）透传进工具与审批上下文
  index.ts                # 接入 Principal 解析中间件 + GET /api/auth/whoami + GET/POST /api/policy/config
tests/
  identityVoicePolicy.test.ts  # 单测 + 集成测试（JWT 验签/过期/篡改、RBAC 越权拦截、dataScope 越域拦截、旁人/过期声纹双因子拦截、本人声纹+确认放行）
benchmarks/
  golden-suite.json       # 新增 policyCases（RBAC 越权 100% 拦截、声纹双因子 100% 防旁人审批）
```

---

## 4. Code Style & Core Contract

```ts
export type EnterpriseRole = 'viewer' | 'operator' | 'approver' | 'admin';

export interface PolicyEvaluationInput {
  principal: PrincipalContext;
  action: string;                   // 如 'tool:approve_workflow' | 'workflow:start' | 'memory:clear'
  permission: 'read' | 'write' | 'confirm-write';
  targetDataScope?: string;         // 如 'south-china'
  confirmed?: boolean;
  voiceContext?: {
    enrolled: boolean;
    canApproveWrite: boolean;
    similarity: number;
    verifiedAtMs: number;
  };
}

export interface PolicyDecision {
  allowed: boolean;
  code:
    | 'ALLOW'
    | 'ROLE_FORBIDDEN'
    | 'DATA_SCOPE_DENIED'
    | 'CONFIRMATION_REQUIRED'
    | 'VOICEPRINT_2FA_REQUIRED'
    | 'VOICEPRINT_STALE';
  reason: string;
}
```

---

## 5. Testing Strategy & Boundaries

- **Tests (`tests/identityVoicePolicy.test.ts`)**：覆盖 JWT 篡改/过期拒签、`viewer` 调写工具 403、`dataScopes` 越域 403、旁人声纹（`canApproveWrite: false`）与过期声纹（>120s）触发审批 403、本人新鲜声纹 + 显式确认放行，以及多用户通过各自 Bearer JWT 访问 `/api/memory` & `/api/workflows` 时彻底数据隔离。
- **Boundaries**：
  - **Always**：恒定时间验签；策略拒绝必须在任何业务写操作执行之前触发（Fail-Closed）。
  - **Never**：在日志或响应中回显 JWT 原文或签名密钥；把前端传入的 `roles` 裸字段当成可信身份（必须从已验签 JWT 解析）。

---

## 6. Success Criteria

1. RBAC 越权、ABAC 跨数据域查询与旁人/过期声纹触发高风险写操作 **100% 拦截**，本人新鲜声纹 + 确认 **100% 放行**。
2. 不同 JWT 用户并发调用 `/api/memory` 与 `/api/workflows` 严格隔离，零串话。
3. `../prism-live` 全量 `typecheck + test + bench + build` 零回归通过。

---

## 7. Out of Scope (Deferred to V2)

- OIDC / SAML 2.0 / 企微 / 飞书 SSO 外部 IdP 联邦登录（V1 通过标准 JWT 网关前置接入，后续直接换 RS256/JWKS 验签器即可无缝切换）。
- 活体防录音攻击检测（Anti-Spoofing 声学防重放模型）。

---

## 8. Resolved Decisions

1. **本机单人模式默认角色**：未配置 `PRISM_AUTH_JWT_SECRET` 时，`DEFAULT_LOCAL_PRINCIPAL` 默认具备 `['operator', 'approver']`，保持单机零阻碍；同时支持通过 `voice2faMode: 'strict'` 测试声纹双因子护栏。
