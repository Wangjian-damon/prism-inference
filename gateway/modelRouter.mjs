/**
 * L5 零依赖大小模型分级智能路由器与上游熔断器（Tiered LLM Router + Circuit Breaker）。
 * - `fast` 档：私有 4B/8B 轻量模型，承接高频口语引导与常规填槽；
 * - `reasoning` 档：大参数深度推理模型，按显式请求或复杂度信号按需路由；
 * - 租户权限受限、近预算或强模型熔断时自动平滑降级至 `fast` 档并透出可观测降级原因。
 */

const COMPLEX_REASONING_RE = /(深度分析|深度对比|三年\s*tco|架构对比|多方案评估|复杂推理|财务精算|风险审计)/i

export function inferDesiredTier({ requestedTier, messages = [], tools = [] } = {}) {
  const req = String(requestedTier || '').trim().toLowerCase()
  if (req === 'fast' || req === 'reasoning') return req

  let totalChars = 0
  let latestUser = ''
  for (const m of messages) {
    const c = String(m?.content || '')
    totalChars += c.length
    if (m?.role === 'user') latestUser = c
  }
  if (totalChars >= 2400 || (Array.isArray(tools) && tools.length >= 6) || COMPLEX_REASONING_RE.test(latestUser)) {
    return 'reasoning'
  }
  return 'fast'
}

export function createTieredLlmRouter({
  fastClient,
  reasoningClient = null,
  circuitBreakerThreshold = 3,
  openWindowMs = 30_000,
  nowFn = () => Date.now(),
} = {}) {
  const threshold = Math.max(1, Number(circuitBreakerThreshold) || 3)
  const openMs = Math.max(1000, Number(openWindowMs) || 30_000)

  let consecutiveFailures = 0
  let openUntilMs = 0
  let totalFallbackCount = 0

  function isCircuitOpen() {
    return openUntilMs > 0 && nowFn() < openUntilMs
  }

  function recordReasoningSuccess() {
    consecutiveFailures = 0
    openUntilMs = 0
  }

  function recordReasoningFailure() {
    consecutiveFailures += 1
    if (consecutiveFailures >= threshold) {
      openUntilMs = nowFn() + openMs
    }
  }

  function resolveRoute({
    requestedTier,
    messages = [],
    tools = [],
    allowedTiers = ['fast', 'reasoning'],
    preferDegradeOnBudget = false,
  } = {}) {
    const desired = inferDesiredTier({ requestedTier, messages, tools })

    if (desired === 'fast' || !reasoningClient) {
      return {
        tier: 'fast',
        desiredTier: desired,
        client: fastClient,
        degradedReason: null,
      }
    }

    if (!allowedTiers.includes('reasoning')) {
      return {
        tier: 'fast',
        desiredTier: 'reasoning',
        client: fastClient,
        degradedReason: 'tier_policy',
      }
    }

    if (preferDegradeOnBudget) {
      return {
        tier: 'fast',
        desiredTier: 'reasoning',
        client: fastClient,
        degradedReason: 'budget',
      }
    }

    if (isCircuitOpen()) {
      return {
        tier: 'fast',
        desiredTier: 'reasoning',
        client: fastClient,
        degradedReason: 'circuit_open',
      }
    }

    return {
      tier: 'reasoning',
      desiredTier: 'reasoning',
      client: reasoningClient,
      degradedReason: null,
    }
  }

  async function executeStreamChat({
    requestedTier,
    messages,
    model,
    tools,
    toolChoice,
    temperature,
    maxTokens,
    timeoutMs,
    signal,
    allowedTiers,
    preferDegradeOnBudget,
    onRouteResolved,
    onChunk,
  }) {
    const route = resolveRoute({
      requestedTier,
      messages,
      tools,
      allowedTiers,
      preferDegradeOnBudget,
    })

    if (route.tier === 'reasoning') {
      let emittedAnyChunk = false
      try {
        const result = await route.client.streamChat({
          messages,
          model,
          tools,
          toolChoice,
          temperature,
          maxTokens,
          timeoutMs,
          signal,
          onChunk(chunk) {
            if (!emittedAnyChunk) {
              emittedAnyChunk = true
              onRouteResolved?.(route)
            }
            onChunk?.(chunk)
          },
        })
        if (!emittedAnyChunk) onRouteResolved?.(route)
        recordReasoningSuccess()
        return { result, route }
      } catch (err) {
        if (signal?.aborted || emittedAnyChunk) {
          throw err
        }
        recordReasoningFailure()
        totalFallbackCount += 1
        const fallbackRoute = {
          tier: 'fast',
          desiredTier: 'reasoning',
          client: fastClient,
          degradedReason: 'upstream_fallback',
        }
        onRouteResolved?.(fallbackRoute)
        const result = await fastClient.streamChat({
          messages,
          model: undefined,
          tools,
          toolChoice,
          temperature,
          maxTokens,
          timeoutMs,
          signal,
          onChunk,
        })
        return { result, route: fallbackRoute }
      }
    }

    onRouteResolved?.(route)
    const result = await route.client.streamChat({
      messages,
      model,
      tools,
      toolChoice,
      temperature,
      maxTokens,
      timeoutMs,
      signal,
      onChunk,
    })
    return { result, route }
  }

  return {
    resolveRoute,
    executeStreamChat,
    snapshot() {
      return {
        hasReasoningTier: Boolean(reasoningClient),
        circuitState: isCircuitOpen() ? 'open' : 'closed',
        consecutiveFailures,
        openUntilIso: isCircuitOpen() ? new Date(openUntilMs).toISOString() : null,
        totalFallbackCount,
      }
    },
  }
}
