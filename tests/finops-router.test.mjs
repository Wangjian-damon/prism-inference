import test from 'node:test'
import assert from 'node:assert/strict'
import { loadConfig } from '../gateway/config.mjs'
import { createFinOpsMeter } from '../gateway/finops.mjs'
import { createTieredLlmRouter } from '../gateway/modelRouter.mjs'
import { createPrismGateway } from '../gateway/server.mjs'

async function startServer(gateway) {
  await new Promise((resolve) => gateway.server.listen(0, '127.0.0.1', resolve))
  const { port } = gateway.server.address()
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        gateway.server.closeAllConnections?.()
        gateway.server.close(resolve)
      }),
  }
}

test('loadConfig 遇到非法 PRISM_TENANT_POLICIES_JSON 立即 fail-fast 报错，不静默放行', () => {
  assert.throws(
    () => loadConfig({ PRISM_TENANT_POLICIES_JSON: '{bad json' }),
    /PRISM_TENANT_POLICIES_JSON/i,
  )
})

test('FinOps 计量器按租户严格隔离日配额、日预算熔断（402）与近预算降级信号', () => {
  const meter = createFinOpsMeter({
    tenantPolicies: {
      sales: { dailyAudioSec: 60, dailyTokens: 1000, dailyBudgetCny: 1.0, allowedTiers: ['fast', 'reasoning'] },
      finance: { dailyAudioSec: 600, dailyTokens: 100000, dailyBudgetCny: 50.0, allowedTiers: ['fast', 'reasoning'] },
    },
    pricing: {
      asrPerMinCny: 0.6,
      llmFastPer1kCny: 0.01,
      llmReasoningPer1kCny: 0.5,
      ttsPer1kCharsCny: 0.05,
    },
  })

  // Record 50s audio for sales -> cost = 0.5 CNY (50% budget)
  meter.recordUsage('sales', { kind: 'asr', audioSec: 50 })
  assert.equal(meter.checkQuota('sales', { kind: 'asr', estimatedAudioSec: 15 }).code, 'TENANT_QUOTA_EXCEEDED')
  // Finance tenant is completely unaffected
  assert.equal(meter.checkQuota('finance', { kind: 'asr', estimatedAudioSec: 15 }).allowed, true)

  // Push sales to 85% budget -> triggers near-budget degradation signal
  meter.recordUsage('sales', { kind: 'llm', inputTokens: 400, outputTokens: 300, tier: 'reasoning' })
  assert.equal(meter.isNearBudget('sales'), true)

  // Push sales over 1.0 CNY -> hard 402 BUDGET_EXCEEDED
  meter.recordUsage('sales', { kind: 'llm', inputTokens: 300, outputTokens: 200, tier: 'reasoning' })
  const budgetCheck = meter.checkQuota('sales', { kind: 'llm', estimatedTokens: 10 })
  assert.equal(budgetCheck.allowed, false)
  assert.equal(budgetCheck.status, 402)
  assert.equal(budgetCheck.code, 'BUDGET_EXCEEDED')
})

test('TieredLlmRouter 自动分流大小模型、遵守租户档位限制并支持熔断降级与半开恢复', async () => {
  let reasoningCalls = 0
  let reasoningShouldFail = false
  const fastClient = {
    async health() {
      return { ready: true, model: 'qwen3-4b-fast' }
    },
    async streamChat({ onChunk }) {
      onChunk?.({ content: 'fast-ok', finishReason: 'stop' })
      return { model: 'qwen3-4b-fast', ttftMs: 5, text: 'fast-ok' }
    },
  }
  const reasoningClient = {
    async health() {
      return { ready: true, model: 'qwen-max-reasoning' }
    },
    async streamChat({ onChunk }) {
      reasoningCalls += 1
      if (reasoningShouldFail) {
        throw Object.assign(new Error('reasoning upstream 502'), { status: 502, code: 'LLM_UPSTREAM_ERROR' })
      }
      onChunk?.({ content: 'reasoning-ok', finishReason: 'stop' })
      return { model: 'qwen-max-reasoning', ttftMs: 12, text: 'reasoning-ok' }
    },
  }

  let fakeNow = 1_000_000
  const router = createTieredLlmRouter({
    fastClient,
    reasoningClient,
    circuitBreakerThreshold: 3,
    openWindowMs: 30_000,
    nowFn: () => fakeNow,
  })

  // 1. Short simple prompt -> fast
  const r1 = router.resolveRoute({
    messages: [{ role: 'user', content: '你好，帮我记个待办' }],
    allowedTiers: ['fast', 'reasoning'],
  })
  assert.equal(r1.tier, 'fast')
  assert.equal(r1.degradedReason, null)

  // 2. Explicit reasoning tier -> reasoning
  const r2 = router.resolveRoute({
    requestedTier: 'reasoning',
    messages: [{ role: 'user', content: '深度对比三套私有化架构方案并算三年TCO' }],
    allowedTiers: ['fast', 'reasoning'],
  })
  assert.equal(r2.tier, 'reasoning')

  // 3. Tenant without reasoning permission -> degrades to fast with tier_policy
  const r3 = router.resolveRoute({
    requestedTier: 'reasoning',
    messages: [{ role: 'user', content: '深度分析' }],
    allowedTiers: ['fast'],
  })
  assert.equal(r3.tier, 'fast')
  assert.equal(r3.degradedReason, 'tier_policy')

  // 4. 3 consecutive reasoning failures -> circuit opens -> 4th call degrades immediately to fast without hitting reasoning!
  reasoningShouldFail = true
  for (let i = 0; i < 3; i += 1) {
    const out = await router.executeStreamChat({
      requestedTier: 'reasoning',
      messages: [{ role: 'user', content: '复杂分析' }],
      allowedTiers: ['fast', 'reasoning'],
      onChunk() {},
    })
    assert.equal(out.route.tier, 'fast')
    assert.equal(out.route.degradedReason, 'upstream_fallback')
  }
  assert.equal(reasoningCalls, 3)

  // Circuit is now OPEN -> 4th request does NOT touch reasoningClient at all
  const degradedOpen = await router.executeStreamChat({
    requestedTier: 'reasoning',
    messages: [{ role: 'user', content: '复杂分析' }],
    allowedTiers: ['fast', 'reasoning'],
    onChunk() {},
  })
  assert.equal(reasoningCalls, 3)
  assert.equal(degradedOpen.route.tier, 'fast')
  assert.equal(degradedOpen.route.degradedReason, 'circuit_open')

  // Advance clock past openWindowMs & restore upstream -> half-open probe succeeds and closes circuit!
  fakeNow += 31_000
  reasoningShouldFail = false
  const recovered = await router.executeStreamChat({
    requestedTier: 'reasoning',
    messages: [{ role: 'user', content: '复杂分析' }],
    allowedTiers: ['fast', 'reasoning'],
    onChunk() {},
  })
  assert.equal(reasoningCalls, 4)
  assert.equal(recovered.route.tier, 'reasoning')
  assert.equal(recovered.route.degradedReason, null)
})

test('Gateway 端到端验证：tenantId:apiKey 鉴权、分级路由响应头、预算熔断与 GET /v1/finops/usage', async () => {
  const fastLlm = {
    async health() {
      return { ready: true, apiStyle: 'mock', model: 'qwen3-4b-fast' }
    },
    async streamChat({ onChunk }) {
      onChunk?.({ content: '小模型快答', finishReason: 'stop' })
      return { model: 'qwen3-4b-fast', ttftMs: 4, text: '小模型快答' }
    },
    async extractStructured() {
      return { model: 'qwen3-4b-fast', parsed: {}, rawText: '{}' }
    },
  }
  const reasoningLlm = {
    async health() {
      return { ready: true, apiStyle: 'mock', model: 'deepseek-r1-pro' }
    },
    async streamChat({ onChunk }) {
      onChunk?.({ content: '强模型深度推演完成', finishReason: 'stop' })
      return { model: 'deepseek-r1-pro', ttftMs: 12, text: '强模型深度推演完成' }
    },
  }

  const gateway = createPrismGateway(
    {
      port: 0,
      apiKeys: ['sales:sales-secret-key', 'finance:fin-secret-key'],
      devOpenAuth: false,
      corsOrigin: '*',
      rateLimitPerMin: 120,
      maxBodyBytes: 4 * 1024 * 1024,
      asr: { backend: 'mock', maxConcurrency: 2, maxQueue: 8, timeoutMs: 8000 },
      llm: { apiStyle: 'mock', model: 'qwen3-4b-fast', maxConcurrency: 2, maxQueue: 8, timeoutMs: 8000 },
      tts: { backend: 'mock', maxConcurrency: 2, maxQueue: 8, timeoutMs: 8000 },
      finops: {
        tenantPolicies: {
          sales: { dailyTokens: 10000, dailyBudgetCny: 0.005, allowedTiers: ['fast'] },
          finance: { dailyTokens: 100000, dailyBudgetCny: 50, allowedTiers: ['fast', 'reasoning'] },
        },
        pricing: { asrPerMinCny: 0.02, llmFastPer1kCny: 0.01, llmReasoningPer1kCny: 0.5, ttsPer1kCharsCny: 0.02 },
      },
    },
    { llmClient: fastLlm, reasoningLlmClient: reasoningLlm, logger: () => {} },
  )

  const srv = await startServer(gateway)
  try {
    // 1. Finance requests reasoning tier -> routed to reasoning with X-Prism-Model-Tier: reasoning
    const finRes = await fetch(`${srv.baseUrl}/v2/llm/chat/stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer fin-secret-key',
      },
      body: JSON.stringify({
        tier: 'reasoning',
        messages: [{ role: 'user', content: '请深入分析企业三年 TCO 方案' }],
      }),
    })
    assert.equal(finRes.status, 200)
    assert.equal(finRes.headers.get('x-prism-tenant'), 'finance')
    assert.equal(finRes.headers.get('x-prism-model-tier'), 'reasoning')
    const finSse = await finRes.text()
    assert.match(finSse, /强模型深度推演完成/)

    // 2. Sales requests reasoning tier -> policy degrades smoothly to fast!
    const salesRes = await fetch(`${srv.baseUrl}/v2/llm/chat/stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer sales-secret-key',
      },
      body: JSON.stringify({
        tier: 'reasoning',
        messages: [{ role: 'user', content: '帮我写一份深度复盘'.repeat(150) }],
      }),
    })
    assert.equal(salesRes.status, 200)
    assert.equal(salesRes.headers.get('x-prism-tenant'), 'sales')
    assert.equal(salesRes.headers.get('x-prism-model-tier'), 'fast')
    assert.equal(salesRes.headers.get('x-prism-route-degraded'), 'tier_policy')
    await salesRes.text()

    // 3. Sales exceeded tiny 0.005 CNY budget -> next call returns 402 BUDGET_EXCEEDED while Finance still passes!
    const salesBlocked = await fetch(`${srv.baseUrl}/v2/llm/chat/stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer sales-secret-key',
      },
      body: JSON.stringify({ messages: [{ role: 'user', content: '继续' }] }),
    })
    assert.equal(salesBlocked.status, 402)
    const blockedJson = await salesBlocked.json()
    assert.equal(blockedJson.code, 'BUDGET_EXCEEDED')

    const finStillOk = await fetch(`${srv.baseUrl}/v2/llm/chat/stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer fin-secret-key',
      },
      body: JSON.stringify({ messages: [{ role: 'user', content: '你好' }] }),
    })
    assert.equal(finStillOk.status, 200)
    await finStillOk.text()

    // 4. GET /v1/finops/usage returns real metering summary
    const usageRes = await fetch(`${srv.baseUrl}/v1/finops/usage`, {
      headers: { Authorization: 'Bearer fin-secret-key' },
    })
    assert.equal(usageRes.status, 200)
    const usage = await usageRes.json()
    assert.equal(usage.ok, true)
    assert.ok(usage.tenants.finance.requests >= 2)
    assert.equal(usage.tenants.finance.tierCounts.reasoning, 1)
    assert.equal(usage.tenants.finance.tierCounts.fast, 1)
    assert.equal(usage.tenants.sales.tierCounts.fast, 1)
    assert.equal(JSON.stringify(usage).includes('sales-secret-key'), false)
  } finally {
    await srv.close()
  }
})
