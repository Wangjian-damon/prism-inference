/**
 * Prism Live 私有化流式推理与 L5 治理 SDK（零外部依赖 · v1.2.0）：
 * - `buildAsrStreamUrl()`      -> `WS /v2/asr/stream` 实时 16kHz PCM16 流式识别（支持 traceId）
 * - `streamChat()`             -> `POST /v2/llm/chat/stream` SSE 流（支持 traceId + fast/reasoning 分级路由）
 * - `streamTts()`              -> `POST /v2/tts/synthesize/stream` 流式 PCM16 合成（支持 traceId）
 * - `getFinOpsUsage()`         -> `GET /v1/finops/usage` 按租户查询用量、成本与模型路由状态
 * - `getAuditEvents()` / `verifyAuditChain()` -> L1 防篡改哈希链审计检索与验签
 * - `reportFlywheelSignal()` / `listFlywheelCandidates()` / `approveFlywheelCandidate()` / `rejectFlywheelCandidate()` / `getPublishedHotwords()` -> L1 热词自进化飞轮
 */
export function createPrismLiveClient({ baseUrl, apiKey = '', fetchImpl = globalThis.fetch } = {}) {
  const endpoint = String(baseUrl || '').replace(/\/+$/, '')
  if (!endpoint) throw new Error('createPrismLiveClient requires `baseUrl`.')
  if (typeof fetchImpl !== 'function') throw new Error('createPrismLiveClient requires a valid `fetchImpl`.')

  const authHeaders = ({ traceId, tier } = {}) => ({
    'Content-Type': 'application/json',
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    ...(traceId ? { 'X-Prism-Trace-Id': String(traceId) } : {}),
    ...(tier ? { 'X-Prism-Tier': String(tier) } : {}),
  })

  async function requestJson(pathname, { method = 'GET', body, traceId, signal } = {}) {
    const res = await fetchImpl(`${endpoint}${pathname}`, {
      method,
      headers: authHeaders({ traceId }),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal,
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      const err = new Error(data?.error || `Prism Gateway 请求失败 (${res.status})`)
      err.status = res.status
      err.code = data?.code
      throw err
    }
    return data
  }

  return {
    id: 'prism-inference:live-v2',

    /** 构造 WS /v2/asr/stream 连接地址（浏览器端不支持自定义 Header 时可传 includeQueryKey=true） */
    buildAsrStreamUrl({ includeQueryKey = false, traceId = '' } = {}) {
      const wsBase = endpoint.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://')
      const params = new URLSearchParams()
      if (includeQueryKey && apiKey) params.set('apiKey', apiKey)
      if (traceId) params.set('traceId', String(traceId))
      const qs = params.toString()
      return `${wsBase}/v2/asr/stream${qs ? `?${qs}` : ''}`
    },

    /** 消费 V2 SSE 流式对话（支持 barge-in AbortSignal、traceId 与 fast/reasoning 分级路由） */
    async streamChat({
      messages,
      model,
      tier,
      traceId,
      tools,
      toolChoice,
      temperature,
      maxTokens,
      signal,
      onDelta,
      onToolCall,
    }) {
      const t0 = Date.now()
      const res = await fetchImpl(`${endpoint}/v2/llm/chat/stream`, {
        method: 'POST',
        headers: authHeaders({ traceId, tier }),
        body: JSON.stringify({
          messages,
          ...(model ? { model } : {}),
          ...(tier ? { tier } : {}),
          ...(Array.isArray(tools) && tools.length > 0 ? { tools } : {}),
          ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
          ...(temperature !== undefined ? { temperature } : {}),
          ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
        }),
        signal,
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        const e = new Error(err?.error || `Prism V2 LLM 流式调用失败 (${res.status})`)
        e.status = res.status
        e.code = err?.code
        throw e
      }
      const resolvedTier = res.headers.get('x-prism-model-tier') || tier || 'fast'
      const degradedReason = res.headers.get('x-prism-route-degraded') || null
      const resolvedTraceId = res.headers.get('x-prism-trace-id') || traceId || null

      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buf = ''
      let fullText = ''
      let llmTtftMs = null
      const toolCalls = []

      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        let nl = buf.indexOf('\n')
        while (nl >= 0) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (line.startsWith('data:')) {
            const raw = line.slice(5).trim()
            if (raw === '[DONE]') {
              return {
                text: fullText,
                toolCalls,
                tier: resolvedTier,
                degradedReason,
                traceId: resolvedTraceId,
                llmTtftMs: llmTtftMs ?? Date.now() - t0,
                elapsedMs: Date.now() - t0,
              }
            }
            if (raw) {
              const frame = JSON.parse(raw)
              if (frame?.error) throw new Error(frame.error.message || 'LLM 流式错误')
              const delta = frame?.choices?.[0]?.delta || {}
              if (delta.content) {
                if (llmTtftMs === null) llmTtftMs = Date.now() - t0
                fullText += delta.content
                onDelta?.(delta.content, frame)
              }
              if (Array.isArray(delta.tool_calls)) {
                if (llmTtftMs === null) llmTtftMs = Date.now() - t0
                for (const tc of delta.tool_calls) {
                  toolCalls.push(tc)
                  onToolCall?.(tc, frame)
                }
              }
            }
          }
          nl = buf.indexOf('\n')
        }
      }
      return {
        text: fullText,
        toolCalls,
        tier: resolvedTier,
        degradedReason,
        traceId: resolvedTraceId,
        llmTtftMs: llmTtftMs ?? Date.now() - t0,
        elapsedMs: Date.now() - t0,
      }
    },

    /** 消费 V2 流式 TTS，实时回调可直接送入 prism-live 播放的 Int16Array PCM16 帧 */
    async streamTts({ text, voice, speed = 1.0, format = 'pcm', sampleRate = 24000, traceId, signal, onAudioChunk }) {
      const t0 = Date.now()
      const res = await fetchImpl(`${endpoint}/v2/tts/synthesize/stream`, {
        method: 'POST',
        headers: authHeaders({ traceId }),
        body: JSON.stringify({ text, voice, speed, format, sampleRate }),
        signal,
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        const e = new Error(err?.error || `Prism V2 TTS 流式调用失败 (${res.status})`)
        e.status = res.status
        e.code = err?.code
        throw e
      }
      const resolvedSampleRate = Number(res.headers.get('x-prism-sample-rate')) || sampleRate
      const resolvedTraceId = res.headers.get('x-prism-trace-id') || traceId || null
      const reader = res.body.getReader()
      let ttsFirstAudioMs = null
      let totalBytes = 0
      let leftover = null

      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue
        if (ttsFirstAudioMs === null) ttsFirstAudioMs = Date.now() - t0

        let bytes = value
        if (leftover) {
          const merged = new Uint8Array(leftover.byteLength + value.byteLength)
          merged.set(leftover, 0)
          merged.set(value, leftover.byteLength)
          bytes = merged
          leftover = null
        }
        totalBytes += value.byteLength

        if (format === 'pcm') {
          const evenLen = bytes.byteLength - (bytes.byteLength % 2)
          if (bytes.byteLength > evenLen) {
            leftover = bytes.subarray(evenLen)
          }
          if (evenLen > 0) {
            const aligned = bytes.slice(0, evenLen)
            const pcm16 = new Int16Array(aligned.buffer, aligned.byteOffset, evenLen / 2)
            onAudioChunk?.({ pcm16, bytes: aligned, sampleRate: resolvedSampleRate })
          }
        } else {
          onAudioChunk?.({ bytes, sampleRate: resolvedSampleRate })
        }
      }

      return {
        sampleRate: resolvedSampleRate,
        traceId: resolvedTraceId,
        ttsFirstAudioMs: ttsFirstAudioMs ?? Date.now() - t0,
        totalBytes,
        elapsedMs: Date.now() - t0,
      }
    },

    // ─── L5 FinOps / Audit / Hotword Flywheel 客户端方法 ───
    getFinOpsUsage({ tenantId, signal } = {}) {
      const qs = tenantId ? `?tenantId=${encodeURIComponent(tenantId)}` : ''
      return requestJson(`/v1/finops/usage${qs}`, { signal })
    },

    getAuditEvents({ traceId, action, tenantId, limit, signal } = {}) {
      const params = new URLSearchParams()
      if (traceId) params.set('traceId', traceId)
      if (action) params.set('action', action)
      if (tenantId) params.set('tenantId', tenantId)
      if (limit) params.set('limit', String(limit))
      const qs = params.toString()
      return requestJson(`/v1/audit/events${qs ? `?${qs}` : ''}`, { signal })
    },

    verifyAuditChain({ signal } = {}) {
      return requestJson('/v1/audit/verify', { signal })
    },

    reportFlywheelSignal({ term, variant, domain, source, traceId, signal } = {}) {
      return requestJson('/v1/flywheel/signals', {
        method: 'POST',
        body: { term, variant, domain, source },
        traceId,
        signal,
      })
    },

    listFlywheelCandidates({ status, domain, signal } = {}) {
      const params = new URLSearchParams()
      if (status) params.set('status', status)
      if (domain) params.set('domain', domain)
      const qs = params.toString()
      return requestJson(`/v1/flywheel/candidates${qs ? `?${qs}` : ''}`, { signal })
    },

    approveFlywheelCandidate(id, { reviewer, traceId, signal } = {}) {
      return requestJson(`/v1/flywheel/candidates/${encodeURIComponent(id)}/approve`, {
        method: 'POST',
        body: { reviewer },
        traceId,
        signal,
      })
    },

    rejectFlywheelCandidate(id, { reviewer, reason, traceId, signal } = {}) {
      return requestJson(`/v1/flywheel/candidates/${encodeURIComponent(id)}/reject`, {
        method: 'POST',
        body: { reviewer, reason },
        traceId,
        signal,
      })
    },

    getPublishedHotwords({ domain, signal } = {}) {
      const qs = domain ? `?domain=${encodeURIComponent(domain)}` : ''
      return requestJson(`/v1/flywheel/published${qs ? `?${qs}` : ''}`, { signal })
    },
  }
}
