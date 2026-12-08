/**
 * L5 零依赖多租户 FinOps 计量与预算熔断器（Per-Tenant Quota, Metering & Budget Guard）。
 * - 按租户按日（UTC）独立计量音频秒数、LLM 输入/输出 Token、TTS 字符数、档位分布与折算人民币成本；
 * - 触达日配额返回 429 TENANT_QUOTA_EXCEEDED，触达日硬预算返回 402 BUDGET_EXCEEDED；
 * - 接近预算（默认 >= 80%）提供 isNearBudget() 信号，驱动 TieredLlmRouter 平滑降级至私有 fast 小模型。
 */

const DEFAULT_POLICY = {
  dailyAudioSec: 0, // 0 = unlimited unless explicitly configured
  dailyTokens: 0,
  dailyBudgetCny: 0,
  allowedTiers: ['fast', 'reasoning'],
}

const DEFAULT_PRICING = {
  asrPerMinCny: 0.02,
  llmFastPer1kCny: 0.001,
  llmReasoningPer1kCny: 0.015,
  ttsPer1kCharsCny: 0.01,
}

export function estimateTokenCount(input) {
  if (typeof input === 'string') {
    return Math.max(1, Math.ceil(input.length / 2))
  }
  if (Array.isArray(input)) {
    let chars = 0
    for (const m of input) {
      chars += String(m?.content || '').length
    }
    return Math.max(1, Math.ceil(chars / 2))
  }
  return 1
}

function utcDayKey(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10)
}

function roundCny(n) {
  return Math.round(n * 1_000_000) / 1_000_000
}

export function createFinOpsMeter({
  tenantPolicies = {},
  defaultPolicy = {},
  pricing = {},
  nearBudgetRatio = 0.8,
  nowFn = () => Date.now(),
} = {}) {
  const basePolicy = { ...DEFAULT_POLICY, ...defaultPolicy }
  const rates = { ...DEFAULT_PRICING, ...pricing }
  const usageByTenant = new Map()

  function getPolicy(tenantId) {
    const id = String(tenantId || 'default')
    const custom = tenantPolicies?.[id]
    if (!custom || typeof custom !== 'object') {
      return { ...basePolicy, allowedTiers: [...basePolicy.allowedTiers] }
    }
    return {
      dailyAudioSec: Number.isFinite(Number(custom.dailyAudioSec))
        ? Math.max(0, Number(custom.dailyAudioSec))
        : basePolicy.dailyAudioSec,
      dailyTokens: Number.isFinite(Number(custom.dailyTokens))
        ? Math.max(0, Number(custom.dailyTokens))
        : basePolicy.dailyTokens,
      dailyBudgetCny: Number.isFinite(Number(custom.dailyBudgetCny))
        ? Math.max(0, Number(custom.dailyBudgetCny))
        : basePolicy.dailyBudgetCny,
      allowedTiers:
        Array.isArray(custom.allowedTiers) && custom.allowedTiers.length > 0
          ? custom.allowedTiers.filter((t) => t === 'fast' || t === 'reasoning')
          : [...basePolicy.allowedTiers],
    }
  }

  function getBucket(tenantId) {
    const id = String(tenantId || 'default')
    const day = utcDayKey(nowFn())
    let entry = usageByTenant.get(id)
    if (!entry || entry.day !== day) {
      entry = {
        tenantId: id,
        day,
        requests: 0,
        asrSec: 0,
        inputTokens: 0,
        outputTokens: 0,
        ttsChars: 0,
        tierCounts: { fast: 0, reasoning: 0 },
        degradedCount: 0,
        rejectedQuota: 0,
        rejectedBudget: 0,
        estimatedCostCny: 0,
      }
      usageByTenant.set(id, entry)
    }
    return entry
  }

  return {
    getPolicy,

    isNearBudget(tenantId) {
      const policy = getPolicy(tenantId)
      if (!(policy.dailyBudgetCny > 0)) return false
      const bucket = getBucket(tenantId)
      return bucket.estimatedCostCny >= policy.dailyBudgetCny * nearBudgetRatio
    },

    checkQuota(tenantId, { kind = 'llm', estimatedAudioSec = 0, estimatedTokens = 0 } = {}) {
      const policy = getPolicy(tenantId)
      const bucket = getBucket(tenantId)

      if (policy.dailyBudgetCny > 0 && bucket.estimatedCostCny >= policy.dailyBudgetCny) {
        bucket.rejectedBudget += 1
        return {
          allowed: false,
          status: 402,
          code: 'BUDGET_EXCEEDED',
          message: `租户 ${bucket.tenantId} 已触发当日预算熔断上限（¥${policy.dailyBudgetCny}）`,
          policy,
        }
      }

      if (kind === 'asr' && policy.dailyAudioSec > 0 && bucket.asrSec + estimatedAudioSec > policy.dailyAudioSec) {
        bucket.rejectedQuota += 1
        return {
          allowed: false,
          status: 429,
          code: 'TENANT_QUOTA_EXCEEDED',
          message: `租户 ${bucket.tenantId} 当日 ASR 音频配额已耗尽（上限 ${policy.dailyAudioSec}s）`,
          policy,
        }
      }

      if (
        kind === 'llm' &&
        policy.dailyTokens > 0 &&
        bucket.inputTokens + bucket.outputTokens + estimatedTokens > policy.dailyTokens
      ) {
        bucket.rejectedQuota += 1
        return {
          allowed: false,
          status: 429,
          code: 'TENANT_QUOTA_EXCEEDED',
          message: `租户 ${bucket.tenantId} 当日 Token 配额已耗尽（上限 ${policy.dailyTokens}）`,
          policy,
        }
      }

      return { allowed: true, status: 200, code: 'OK', policy }
    },

    recordUsage(
      tenantId,
      { kind = 'llm', audioSec = 0, inputTokens = 0, outputTokens = 0, ttsChars = 0, tier = 'fast', degraded = false } = {},
    ) {
      const bucket = getBucket(tenantId)
      bucket.requests += 1
      let deltaCost = 0

      if (kind === 'asr' && audioSec > 0) {
        bucket.asrSec = Math.round((bucket.asrSec + audioSec) * 100) / 100
        deltaCost += (audioSec / 60) * rates.asrPerMinCny
      }
      if (kind === 'llm') {
        const inTok = Math.max(0, Math.round(inputTokens))
        const outTok = Math.max(0, Math.round(outputTokens))
        bucket.inputTokens += inTok
        bucket.outputTokens += outTok
        const resolvedTier = tier === 'reasoning' ? 'reasoning' : 'fast'
        bucket.tierCounts[resolvedTier] += 1
        if (degraded) bucket.degradedCount += 1
        const rate = resolvedTier === 'reasoning' ? rates.llmReasoningPer1kCny : rates.llmFastPer1kCny
        deltaCost += ((inTok + outTok) / 1000) * rate
      }
      if (kind === 'tts' && ttsChars > 0) {
        bucket.ttsChars += Math.round(ttsChars)
        deltaCost += (ttsChars / 1000) * rates.ttsPer1kCharsCny
      }

      bucket.estimatedCostCny = roundCny(bucket.estimatedCostCny + deltaCost)
      return { ...bucket, tierCounts: { ...bucket.tierCounts } }
    },

    snapshot(filterTenantId = null) {
      const tenants = {}
      let totalRequests = 0
      let totalCostCny = 0
      for (const [id, b] of usageByTenant.entries()) {
        if (filterTenantId && id !== filterTenantId) continue
        tenants[id] = { ...b, tierCounts: { ...b.tierCounts }, policy: getPolicy(id) }
        totalRequests += b.requests
        totalCostCny += b.estimatedCostCny
      }
      return {
        day: utcDayKey(nowFn()),
        pricing: { ...rates },
        totalRequests,
        totalEstimatedCostCny: roundCny(totalCostCny),
        tenants,
      }
    },
  }
}
