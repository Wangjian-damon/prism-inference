/**
 * Prism Inference Gateway 核心 HTTP / WebSocket 服务（零外部依赖 · 兼容 V1 form-schema SPI 与 V2 prism-live 实时流式协议）：
 *
 * 路由总览：
 * - GET  /v1/health                    -> 探活与后端就绪检查（免鉴权，适配 K8s / Cloud Run 健康探针）
 * - GET  /v1/ready                     -> 严格就绪探针（ASR 未加载完成返回 503）
 * - GET  /v1/metrics                   -> 队列深度、吞吐、延迟与错误监控指标（需鉴权）
 * - POST /v1/asr/hotwords/from-schema  -> 从任意 FormSchema 自动提炼动态热词表（需鉴权）
 * - POST /v1/asr/transcribe            -> 对齐 form-schema SpeechProvider SPI（支持表单热词 + ITN + 同音纠偏）
 * - POST /v1/extract/structured        -> 统一封装 Ollama / vLLM 结构化 JSON 抽取（带并发保护）
 * - POST /v1/ocr/recognize             -> 对齐 DocumentOcrProvider SPI 契约（可转发外部 OCR 上游）
 * - WS   /v2/asr/stream                -> V2 实时全双工流式 ASR（PCM16 / Base64，partial 预览 + final 热词纠偏）
 * - POST /v2/llm/chat/stream           -> V2 流式 LLM（OpenAI SSE 格式，支持打断 Abort 透传；别名 /v1/chat/completions）
 * - POST /v2/tts/synthesize/stream     -> V2 流式 TTS（CosyVoice / OpenAI Speech；别名 /v1/audio/speech）
 */
import fs from 'node:fs'
import http from 'node:http'
import crypto from 'node:crypto'
import { createAuditLedger, sanitizeAuditValue } from './auditLedger.mjs'
import { createAuthenticator } from './auth.mjs'
import { createFinOpsMeter, estimateTokenCount } from './finops.mjs'
import { createHotwordFlywheel } from './hotwordFlywheel.mjs'
import { createTieredLlmRouter } from './modelRouter.mjs'
import { BoundedGpuQueue } from './queue.mjs'
import { createRateLimiter } from './rateLimit.mjs'
import { extractHotwordsFromFormSchema, postProcessTranscript } from './hotwords.mjs'
import { createAsrBackendClient } from './backends/asrClient.mjs'
import { createLlmProxyClient } from './backends/llmProxy.mjs'
import { createTtsBackendClient } from './backends/ttsClient.mjs'
import { acceptWebSocket, pcm16ToWavBuffer, rejectUpgrade } from './ws.mjs'

const SERVICE_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '1.1.0'
  } catch {
    return '1.1.0'
  }
})()

function inferMimeType(audioBase64, explicitMimeType) {
  const direct = String(explicitMimeType || '').trim()
  if (direct) return direct
  const match = String(audioBase64 || '')
    .trim()
    .match(/^data:([^;,]+)[;,]/i)
  return match ? match[1].trim().toLowerCase() : 'audio/webm'
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (c) => {
      total += c.length
      if (total > maxBytes) {
        reject(Object.assign(new Error(`请求体超出上限 (${Math.round(maxBytes / 1024 / 1024)}MB)`), { status: 413, code: 'PAYLOAD_TOO_LARGE' }))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        resolve(raw ? JSON.parse(raw) : {})
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400, code: 'INVALID_JSON' }))
      }
    })
    req.on('error', (err) => reject(Object.assign(err, { status: 400, code: 'STREAM_ERROR' })))
  })
}

export function createPrismGateway(config, overrides = {}) {
  const authenticate = createAuthenticator({
    apiKeys: config.apiKeys,
    devOpenAuth: config.devOpenAuth,
  })
  const asrQueue = new BoundedGpuQueue({
    name: 'asr',
    maxConcurrency: config.asr.maxConcurrency,
    maxQueue: config.asr.maxQueue,
    defaultTimeoutMs: config.asr.timeoutMs,
  })
  const llmQueue = new BoundedGpuQueue({
    name: 'llm',
    maxConcurrency: config.llm.maxConcurrency,
    maxQueue: config.llm.maxQueue,
    defaultTimeoutMs: config.llm.timeoutMs,
  })
  const ttsQueue = new BoundedGpuQueue({
    name: 'tts',
    maxConcurrency: config.tts?.maxConcurrency ?? 2,
    maxQueue: config.tts?.maxQueue ?? 16,
    defaultTimeoutMs: config.tts?.timeoutMs ?? 30000,
  })
  const rateLimiter = createRateLimiter({ maxPerMinute: config.rateLimitPerMin ?? 120 })
  const finopsMeter = overrides.finopsMeter || createFinOpsMeter(config.finops || {})

  const asrClient = overrides.asrClient || createAsrBackendClient(config.asr)
  const llmClient = overrides.llmClient || createLlmProxyClient(config.llm)
  const reasoningLlmClient =
    overrides.reasoningLlmClient ||
    (config.llmReasoning ? createLlmProxyClient(config.llmReasoning) : null)
  const llmRouter = createTieredLlmRouter({
    fastClient: llmClient,
    reasoningClient: reasoningLlmClient,
    circuitBreakerThreshold: config.finops?.circuitBreakerThreshold ?? 3,
    openWindowMs: config.finops?.circuitOpenWindowMs ?? 30_000,
  })
  const ttsClient = overrides.ttsClient || createTtsBackendClient(config.tts)
  const auditLedger =
    overrides.auditLedger || (config.auditLedgerPath ? createAuditLedger({ filePath: config.auditLedgerPath }) : null)
  const hotwordFlywheel =
    overrides.hotwordFlywheel || createHotwordFlywheel({ statePath: config.flywheelStatePath || '' })
  const logger = overrides.logger || ((entry) => console.log(JSON.stringify(entry)))
  const startedAt = new Date().toISOString()

  const corsAllowList = String(config.corsOrigin || '*')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const corsWildcard = corsAllowList.length === 0 || corsAllowList.includes('*')

  function buildCorsHeaders(req) {
    const base = {
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key, X-Prism-Trace-Id, X-Prism-Tier',
      'Access-Control-Expose-Headers': 'X-Prism-Req-Id, X-Prism-Trace-Id, X-Prism-Tenant, X-Prism-Model-Tier, X-Prism-Route-Degraded',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    }
    if (corsWildcard) {
      return { 'Access-Control-Allow-Origin': '*', ...base }
    }
    const reqOrigin = String(req?.headers?.origin || '').trim()
    if (reqOrigin && corsAllowList.includes(reqOrigin)) {
      return { 'Access-Control-Allow-Origin': reqOrigin, Vary: 'Origin', ...base }
    }
    if (corsAllowList.length === 1 && !reqOrigin) {
      return { 'Access-Control-Allow-Origin': corsAllowList[0], Vary: 'Origin', ...base }
    }
    return { Vary: 'Origin', ...base }
  }

  function sendJson(req, res, status, payload, extraHeaders = {}) {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(req?._prismTraceId ? { 'X-Prism-Trace-Id': req._prismTraceId } : {}),
      ...buildCorsHeaders(req),
      ...extraHeaders,
    })
    res.end(JSON.stringify(payload))
  }

  function inferAuditAction(route) {
    if (route === '/v1/asr/transcribe') return 'l1.asr.transcribe'
    if (route === '/v2/asr/stream') return 'l1.asr.stream'
    if (route === '/v2/llm/chat/stream' || route === '/v1/chat/completions') return 'l1.llm.stream'
    if (route === '/v2/tts/synthesize/stream' || route === '/v1/audio/speech') return 'l1.tts.stream'
    if (route === '/v1/extract/structured') return 'l1.extract.structured'
    if (route === '/v1/ocr/recognize') return 'l1.ocr.recognize'
    if (/^\/v1\/flywheel\/candidates\/[^/]+\/approve$/.test(route)) return 'l1.flywheel.approved'
    if (/^\/v1\/flywheel\/candidates\/[^/]+\/reject$/.test(route)) return 'l1.flywheel.rejected'
    if (route === '/v1/flywheel/signals') return 'l1.flywheel.signal'
    return 'l1.gateway.request'
  }

  function mergePublishedHotwords(callerHotwords = []) {
    const published = hotwordFlywheel.getPublishedHotwords()
    if (published.length === 0) return callerHotwords
    const seen = new Set()
    const merged = []
    for (const w of [...callerHotwords, ...published]) {
      const clean = String(w || '').trim()
      if (!clean || seen.has(clean)) continue
      seen.add(clean)
      merged.push(clean)
      if (merged.length >= 96) break
    }
    return merged
  }

  function auditLog(reqId, route, status, extra = {}) {
    // 严格脱敏：绝不记录音频 Base64、API Key 或敏感明文
    const cleanExtra = sanitizeAuditValue(extra) || {}
    logger({
      ts: new Date().toISOString(),
      service: 'prism-inference',
      reqId,
      route,
      status,
      ...cleanExtra,
    })
    if (auditLedger) {
      auditLedger.append({
        traceId: cleanExtra.traceId || reqId,
        layer: 'L1_inference',
        tenantId: cleanExtra.tenantId || 'default',
        userId: cleanExtra.keyHint || 'gateway-client',
        roles: ['service'],
        voiceVerified: false,
        action: inferAuditAction(route),
        resource: route,
        decision: status < 400 ? 'allow' : 'deny',
        detail: { reqId, status, ...cleanExtra },
      })
    }
  }

  const server = http.createServer(async (req, res) => {
    const reqId = `req_${crypto.randomBytes(4).toString('hex')}`
    const traceId = String(req.headers['x-prism-trace-id'] || '').trim() || reqId
    req._prismTraceId = traceId
    const t0 = Date.now()
    const url = new URL(req.url || '/', `http://127.0.0.1:${config.port || 8080}`)
    const pathname = url.pathname

    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, buildCorsHeaders(req))
        res.end()
        return
      }

      // 1) 免鉴权健康探针（Cloud Run / K8s / Docker 健康检查；/v1/ready 或 ?strict=1 为严格就绪探针）
      if (
        req.method === 'GET' &&
        (pathname === '/v1/health' || pathname === '/healthz' || pathname === '/v1/ready' || pathname === '/readyz')
      ) {
        const [asrHealth, llmHealth, ttsHealth] = await Promise.all([
          asrClient.health(),
          llmClient.health(),
          ttsClient.health(),
        ])
        const strict = pathname === '/v1/ready' || pathname === '/readyz' || url.searchParams.get('strict') === '1'
        const status = strict && !asrHealth.ready ? 503 : 200
        return sendJson(req, res, status, {
          ok: !strict || Boolean(asrHealth.ready),
          service: 'prism-inference',
          version: SERVICE_VERSION,
          startedAt,
          asr: asrHealth,
          llm: llmHealth,
          tts: ttsHealth,
          queues: {
            asr: { active: asrQueue.active, queued: asrQueue.queue.length, maxConcurrency: asrQueue.maxConcurrency },
            llm: { active: llmQueue.active, queued: llmQueue.queue.length, maxConcurrency: llmQueue.maxConcurrency },
            tts: { active: ttsQueue.active, queued: ttsQueue.queue.length, maxConcurrency: ttsQueue.maxConcurrency },
          },
        })
      }

      // 2) 其余所有业务与指标路由均强制鉴权
      const auth = authenticate(req)
      if (!auth.ok) {
        auditLog(reqId, pathname, auth.status, { code: auth.code })
        return sendJson(req, res, auth.status, { ok: false, code: auth.code, error: auth.message, reqId })
      }

      if (req.method === 'GET' && pathname === '/v1/metrics') {
        return sendJson(req, res, 200, {
          ok: true,
          startedAt,
          uptimeSec: Math.round(process.uptime()),
          queues: {
            asr: asrQueue.snapshot(),
            llm: llmQueue.snapshot(),
            tts: ttsQueue.snapshot(),
          },
          rateLimit: rateLimiter.snapshot(),
          router: llmRouter.snapshot(),
        })
      }

      if (req.method === 'GET' && pathname === '/v1/finops/usage') {
        const filterTenant = url.searchParams.get('tenantId') || null
        return sendJson(req, res, 200, {
          ok: true,
          ...finopsMeter.snapshot(filterTenant),
          router: llmRouter.snapshot(),
        })
      }

      if (req.method === 'GET' && pathname === '/v1/audit/events') {
        if (!auditLedger) {
          return sendJson(req, res, 200, { ok: true, enabled: false, total: 0, events: [] })
        }
        const reqTraceId = url.searchParams.get('traceId') || undefined
        const reqAction = url.searchParams.get('action') || undefined
        const reqLimit = Number(url.searchParams.get('limit'))
        const scopedTenant =
          auth.tenantId && auth.tenantId !== 'default'
            ? auth.tenantId
            : url.searchParams.get('tenantId') || undefined
        const events = auditLedger.query({
          tenantId: scopedTenant,
          traceId: reqTraceId,
          action: reqAction,
          limit: Number.isFinite(reqLimit) && reqLimit > 0 ? reqLimit : 200,
        })
        return sendJson(req, res, 200, { ok: true, enabled: true, total: events.length, events })
      }

      if (req.method === 'GET' && pathname === '/v1/audit/verify') {
        if (!auditLedger) {
          return sendJson(req, res, 200, {
            ok: true,
            enabled: false,
            valid: true,
            totalEntries: 0,
            brokenAtSeq: null,
          })
        }
        return sendJson(req, res, 200, { ok: true, enabled: true, ...auditLedger.verifyChain() })
      }

      // L5 Hotword Self-Evolution Flywheel APIs
      if (req.method === 'GET' && pathname === '/v1/flywheel/candidates') {
        const status = url.searchParams.get('status') || ''
        const domain = url.searchParams.get('domain') || ''
        const candidates = hotwordFlywheel.listCandidates({ status, domain })
        return sendJson(req, res, 200, { ok: true, total: candidates.length, candidates })
      }

      if (req.method === 'GET' && pathname === '/v1/flywheel/published') {
        const domain = url.searchParams.get('domain') || ''
        const hotwords = hotwordFlywheel.getPublishedHotwords(domain)
        return sendJson(req, res, 200, { ok: true, count: hotwords.length, hotwords })
      }

      // 3) 业务写入/推理路由执行单 Key 滑动窗口限流（防止单个异常调用方打满全局 GPU 队列）
      if (req.method === 'POST') {
        const bucketKey =
          auth.keyHint === 'dev-open'
            ? `ip:${String(req.headers['x-real-ip'] || req.socket?.remoteAddress || 'local')}`
            : auth.keyHint
        const rl = rateLimiter.check(bucketKey)
        if (!rl.allowed) {
          auditLog(reqId, pathname, 429, { keyHint: auth.keyHint, code: 'RATE_LIMITED', retryAfterSec: rl.retryAfterSec })
          return sendJson(
            req,
            res,
            429,
            {
              ok: false,
              code: 'RATE_LIMITED',
              error: `当前 API Key 请求过于频繁（上限 ${rl.limit} 次/分钟），请在 ${rl.retryAfterSec} 秒后重试`,
              reqId,
            },
            {
              'Retry-After': String(rl.retryAfterSec),
              'X-RateLimit-Limit': String(rl.limit),
              'X-RateLimit-Remaining': '0',
            },
          )
        }
      }

      if (req.method === 'POST' && pathname === '/v1/flywheel/signals') {
        const body = await readJsonBody(req, config.maxBodyBytes)
        const tenantId = auth.tenantId || auth.keyHint || 'default'
        const recorded = hotwordFlywheel.recordSignal({
          term: body.term,
          variant: body.variant,
          domain: body.domain || 'general',
          tenantId,
          source: body.source || 'api_signal',
        })
        auditLog(reqId, pathname, recorded.accepted ? 200 : 400, {
          traceId,
          tenantId,
          keyHint: auth.keyHint,
          accepted: recorded.accepted,
          reason: recorded.reason,
        })
        return sendJson(req, res, recorded.accepted ? 200 : 400, {
          ok: recorded.accepted,
          ...recorded,
          reqId,
        })
      }

      const flywheelApproveMatch =
        req.method === 'POST' ? pathname.match(/^\/v1\/flywheel\/candidates\/([^/]+)\/approve$/) : null
      if (flywheelApproveMatch) {
        const body = await readJsonBody(req, config.maxBodyBytes)
        const tenantId = auth.tenantId || auth.keyHint || 'default'
        const candidate = hotwordFlywheel.approveCandidate(flywheelApproveMatch[1], {
          reviewer: body.reviewer || auth.keyHint || 'operator',
        })
        auditLog(reqId, pathname, 200, {
          traceId,
          tenantId,
          keyHint: auth.keyHint,
          candidateId: candidate.id,
          term: candidate.term,
          reviewer: candidate.reviewedBy,
        })
        return sendJson(req, res, 200, {
          ok: true,
          candidate,
          publishedHotwords: hotwordFlywheel.getPublishedHotwords(),
          reqId,
        })
      }

      const flywheelRejectMatch =
        req.method === 'POST' ? pathname.match(/^\/v1\/flywheel\/candidates\/([^/]+)\/reject$/) : null
      if (flywheelRejectMatch) {
        const body = await readJsonBody(req, config.maxBodyBytes)
        const tenantId = auth.tenantId || auth.keyHint || 'default'
        const candidate = hotwordFlywheel.rejectCandidate(flywheelRejectMatch[1], {
          reviewer: body.reviewer || auth.keyHint || 'operator',
          reason: body.reason,
        })
        auditLog(reqId, pathname, 200, {
          traceId,
          tenantId,
          keyHint: auth.keyHint,
          candidateId: candidate.id,
          term: candidate.term,
          reason: candidate.rejectReason,
        })
        return sendJson(req, res, 200, { ok: true, candidate, reqId })
      }

      if (req.method === 'POST' && pathname === '/v1/asr/hotwords/from-schema') {
        const body = await readJsonBody(req, config.maxBodyBytes)
        if (!body.schema || !Array.isArray(body.schema.groups)) {
          return sendJson(req, res, 400, { ok: false, code: 'INVALID_SCHEMA', error: '缺少合法的 FormSchema（需要 groups 数组）', reqId })
        }
        const hotwords = extractHotwordsFromFormSchema(body.schema, body.extraHotwords, body.maxWords || 64)
        auditLog(reqId, pathname, 200, { keyHint: auth.keyHint, hotwordCount: hotwords.length, elapsedMs: Date.now() - t0 })
        return sendJson(req, res, 200, { ok: true, hotwords, count: hotwords.length, reqId })
      }

      if (req.method === 'POST' && pathname === '/v1/asr/transcribe') {
        const body = await readJsonBody(req, config.maxBodyBytes)
        const audioBase64 = String(body.audioBase64 || '').trim()
        const allowMockText = config.asr.backend === 'mock' && body.mockText !== undefined
        if (!audioBase64 && !allowMockText) {
          return sendJson(req, res, 400, { ok: false, code: 'MISSING_AUDIO', error: '缺少 audioBase64 参数', reqId })
        }
        const tenantId = auth.tenantId || auth.keyHint || 'default'
        const asrQuota = finopsMeter.checkQuota(tenantId, { kind: 'asr', estimatedAudioSec: 1 })
        if (!asrQuota.allowed) {
          auditLog(reqId, pathname, asrQuota.status, { keyHint: auth.keyHint, tenantId, code: asrQuota.code })
          return sendJson(req, res, asrQuota.status, { ok: false, code: asrQuota.code, error: asrQuota.message, reqId })
        }

        // partial 实时预览请求在 GPU 忙碌时快速让路返回 busy:true，避免挤占正式转写队列
        if (body.partial && (asrQueue.active >= asrQueue.maxConcurrency || asrQueue.queue.length > 0)) {
          const totalMs = Date.now() - t0
          auditLog(reqId, pathname, 200, {
            keyHint: auth.keyHint,
            backend: asrClient.id,
            partialSkippedBusy: true,
            totalMs,
          })
          return sendJson(req, res, 200, {
            ok: true,
            reqId,
            text: '',
            rawText: '',
            corrections: [],
            isFinal: false,
            busy: true,
            durationSec: 0,
            elapsedMs: totalMs,
            queueWaitMs: 0,
            backend: asrClient.id,
            hotwordsApplied: 0,
          })
        }

        const callerHotwords = Array.isArray(body.hotwords)
          ? body.hotwords
          : body.schema
            ? extractHotwordsFromFormSchema(body.schema, body.extraHotwords)
            : []
        const hotwords = mergePublishedHotwords(callerHotwords)

        const ac = new AbortController()
        req.once('close', () => {
          if (!res.writableEnded) ac.abort()
        })

        const { result, queueWaitMs, execMs } = await asrQueue.run(
          () =>
            asrClient.transcribe({
              audioBase64,
              mimeType: inferMimeType(audioBase64, body.mimeType),
              language: body.language || 'zh',
              partial: Boolean(body.partial),
              hotwords,
              mockText: allowMockText ? body.mockText : undefined,
              timeoutMs: config.asr.timeoutMs,
              signal: ac.signal,
            }),
          { timeoutMs: config.asr.timeoutMs, signal: ac.signal },
        )

        const rawTranscript = String(result?.text || '').trim()
        const processed = postProcessTranscript(rawTranscript, hotwords)
        for (const corr of processed.corrections) {
          hotwordFlywheel.recordSignal({
            term: corr.to,
            variant: corr.from,
            tenantId,
            source: 'asr_correction',
          })
        }
        const totalMs = Date.now() - t0
        const durationSec = result?.durationSec ?? result?.duration ?? 0
        finopsMeter.recordUsage(tenantId, { kind: 'asr', audioSec: Math.max(0.5, Number(durationSec) || 0) })

        auditLog(reqId, pathname, 200, {
          traceId,
          keyHint: auth.keyHint,
          tenantId,
          backend: asrClient.id,
          hotwordCount: hotwords.length,
          correctionCount: processed.corrections.length,
          queueWaitMs,
          execMs,
          totalMs,
        })

        // 返回结构 100% 兼容 form-schema 的 SpeechTranscribeResult SPI
        return sendJson(req, res, 200, {
          ok: true,
          reqId,
          text: processed.text,
          rawText: processed.rawText,
          corrections: processed.corrections,
          isFinal: !body.partial,
          durationSec: result?.durationSec ?? result?.duration ?? 0,
          elapsedMs: totalMs,
          queueWaitMs,
          backend: result?.backend || asrClient.id,
          hotwordsApplied: hotwords.length,
        })
      }

      if (req.method === 'POST' && (pathname === '/v2/llm/chat/stream' || pathname === '/v1/chat/completions')) {
        const body = await readJsonBody(req, config.maxBodyBytes)
        const messages = Array.isArray(body.messages) ? body.messages : []
        if (messages.length === 0) {
          return sendJson(req, res, 400, { ok: false, code: 'MISSING_MESSAGES', error: '缺少 messages 数组', reqId })
        }

        const tenantId = auth.tenantId || auth.keyHint || 'default'
        const estInputTokens = estimateTokenCount(messages)
        const quota = finopsMeter.checkQuota(tenantId, { kind: 'llm', estimatedTokens: estInputTokens })
        if (!quota.allowed) {
          auditLog(reqId, pathname, quota.status, { keyHint: auth.keyHint, tenantId, code: quota.code })
          return sendJson(req, res, quota.status, {
            ok: false,
            code: quota.code,
            error: quota.message,
            reqId,
          })
        }

        const wantStream = pathname === '/v2/llm/chat/stream' || body.stream !== false
        const requestedTier = body.tier || req.headers['x-prism-tier']
        const preferDegradeOnBudget = finopsMeter.isNearBudget(tenantId)
        const ac = new AbortController()
        res.once('close', () => {
          if (!res.writableEnded) ac.abort()
        })

        if (!wantStream) {
          let fullText = ''
          const collectedToolCalls = []
          const { result: routedOut, queueWaitMs, execMs } = await llmQueue.run(
            () =>
              llmRouter.executeStreamChat({
                requestedTier,
                messages,
                model: body.model,
                tools: body.tools,
                toolChoice: body.tool_choice,
                temperature: body.temperature,
                maxTokens: body.max_tokens,
                timeoutMs: config.llm.timeoutMs,
                signal: ac.signal,
                allowedTiers: quota.policy.allowedTiers,
                preferDegradeOnBudget,
                onChunk(chunk) {
                  if (chunk.content) fullText += chunk.content
                  if (Array.isArray(chunk.toolCalls)) collectedToolCalls.push(...chunk.toolCalls)
                },
              }),
            { timeoutMs: config.llm.timeoutMs, signal: ac.signal },
          )
          const { result, route } = routedOut
          finopsMeter.recordUsage(tenantId, {
            kind: 'llm',
            inputTokens: estInputTokens,
            outputTokens: estimateTokenCount(fullText),
            tier: route.tier,
            degraded: Boolean(route.degradedReason),
          })
          auditLog(reqId, pathname, 200, {
            traceId,
            keyHint: auth.keyHint,
            tenantId,
            tier: route.tier,
            degraded: route.degradedReason,
            model: result.model,
            stream: false,
            queueWaitMs,
            execMs,
          })
          return sendJson(
            req,
            res,
            200,
            {
              id: `chatcmpl_${reqId}`,
              object: 'chat.completion',
              created: Math.floor(Date.now() / 1000),
              model: result.model,
              choices: [
                {
                  index: 0,
                  message: {
                    role: 'assistant',
                    content: fullText,
                    ...(collectedToolCalls.length > 0 ? { tool_calls: collectedToolCalls } : {}),
                  },
                  finish_reason: collectedToolCalls.length > 0 ? 'tool_calls' : 'stop',
                },
              ],
            },
            {
              'X-Prism-Tenant': tenantId,
              'X-Prism-Model-Tier': route.tier,
              ...(route.degradedReason ? { 'X-Prism-Route-Degraded': route.degradedReason } : {}),
            },
          )
        }

        let headersSent = false
        let activeRoute = { tier: 'fast', degradedReason: null }
        let streamedChars = 0
        const ensureSseHeaders = () => {
          if (headersSent || res.writableEnded) return
          headersSent = true
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
            'X-Prism-Req-Id': reqId,
            'X-Prism-Trace-Id': traceId,
            'X-Prism-Tenant': tenantId,
            'X-Prism-Model-Tier': activeRoute.tier,
            ...(activeRoute.degradedReason ? { 'X-Prism-Route-Degraded': activeRoute.degradedReason } : {}),
            ...buildCorsHeaders(req),
          })
          res.flushHeaders?.()
        }

        try {
          const { result: routedOut, queueWaitMs, execMs } = await llmQueue.run(
            () =>
              llmRouter.executeStreamChat({
                requestedTier,
                messages,
                model: body.model,
                tools: body.tools,
                toolChoice: body.tool_choice,
                temperature: body.temperature,
                maxTokens: body.max_tokens,
                timeoutMs: config.llm.timeoutMs,
                signal: ac.signal,
                allowedTiers: quota.policy.allowedTiers,
                preferDegradeOnBudget,
                onRouteResolved(r) {
                  activeRoute = r
                },
                onChunk(chunk) {
                  if (res.writableEnded || ac.signal.aborted) return
                  ensureSseHeaders()
                  const delta = {}
                  if (chunk.content) {
                    delta.content = chunk.content
                    streamedChars += chunk.content.length
                  }
                  if (Array.isArray(chunk.toolCalls) && chunk.toolCalls.length > 0) delta.tool_calls = chunk.toolCalls
                  const frame = {
                    id: `chatcmpl_${reqId}`,
                    object: 'chat.completion.chunk',
                    created: Math.floor(Date.now() / 1000),
                    model: body.model || config.llm.model,
                    choices: [{ index: 0, delta, finish_reason: chunk.finishReason ?? null }],
                  }
                  res.write(`data: ${JSON.stringify(frame)}\n\n`)
                },
              }),
            { timeoutMs: config.llm.timeoutMs, signal: ac.signal },
          )
          const { result, route } = routedOut
          activeRoute = route
          finopsMeter.recordUsage(tenantId, {
            kind: 'llm',
            inputTokens: estInputTokens,
            outputTokens: Math.max(1, Math.ceil(streamedChars / 2)),
            tier: route.tier,
            degraded: Boolean(route.degradedReason),
          })
          if (!res.writableEnded) {
            ensureSseHeaders()
            res.write('data: [DONE]\n\n')
            res.end()
          }
          auditLog(reqId, pathname, 200, {
            traceId,
            keyHint: auth.keyHint,
            tenantId,
            tier: route.tier,
            degraded: route.degradedReason,
            model: result.model,
            stream: true,
            ttftMs: result.ttftMs,
            queueWaitMs,
            execMs,
            totalMs: Date.now() - t0,
          })
          return
        } catch (err) {
          if (headersSent) {
            if (!res.writableEnded) {
              res.write(`data: ${JSON.stringify({ error: { code: err?.code || 'STREAM_ERROR', message: err?.message } })}\n\n`)
              res.write('data: [DONE]\n\n')
              res.end()
            }
            auditLog(reqId, pathname, Number(err?.status) || 500, {
              keyHint: auth.keyHint,
              code: err?.code || 'STREAM_ERROR',
              elapsedMs: Date.now() - t0,
            })
            return
          }
          throw err
        }
      }

      if (req.method === 'POST' && (pathname === '/v2/tts/synthesize/stream' || pathname === '/v1/audio/speech')) {
        const body = await readJsonBody(req, config.maxBodyBytes)
        const text = String(body.text ?? body.input ?? '').trim()
        if (!text) {
          return sendJson(req, res, 400, { ok: false, code: 'MISSING_TEXT', error: '缺少 text / input 参数', reqId })
        }
        const tenantId = auth.tenantId || auth.keyHint || 'default'
        const ttsQuota = finopsMeter.checkQuota(tenantId, { kind: 'tts' })
        if (!ttsQuota.allowed) {
          auditLog(reqId, pathname, ttsQuota.status, { keyHint: auth.keyHint, tenantId, code: ttsQuota.code })
          return sendJson(req, res, ttsQuota.status, { ok: false, code: ttsQuota.code, error: ttsQuota.message, reqId })
        }
        const format = String(body.format || body.response_format || 'pcm').trim().toLowerCase()
        const ac = new AbortController()
        res.once('close', () => {
          if (!res.writableEnded) ac.abort()
        })

        let headersSent = false
        try {
          const { result, queueWaitMs, execMs } = await ttsQueue.run(
            () =>
              ttsClient.synthesizeStream({
                text,
                voice: body.voice,
                speed: body.speed,
                format,
                sampleRate: body.sampleRate,
                model: body.model,
                timeoutMs: config.tts?.timeoutMs ?? 30000,
                signal: ac.signal,
                onChunk(buf, meta) {
                  if (res.writableEnded || ac.signal.aborted) return
                  if (!headersSent) {
                    headersSent = true
                    res.writeHead(200, {
                      'Content-Type': meta.contentType || 'audio/pcm',
                      'Cache-Control': 'no-store',
                      'X-Accel-Buffering': 'no',
                      'X-Prism-Req-Id': reqId,
                      'X-Prism-Trace-Id': traceId,
                      'X-Prism-Sample-Rate': String(meta.sampleRate || config.tts?.sampleRate || 24000),
                      ...buildCorsHeaders(req),
                    })
                    res.flushHeaders?.()
                  }
                  res.write(buf)
                },
              }),
            { timeoutMs: config.tts?.timeoutMs ?? 30000, signal: ac.signal },
          )
          if (!res.writableEnded) {
            if (!headersSent) {
              res.writeHead(200, {
                'Content-Type': result.contentType || 'audio/pcm',
                'X-Prism-Req-Id': reqId,
                'X-Prism-Trace-Id': traceId,
                'X-Prism-Sample-Rate': String(result.sampleRate || 24000),
                ...buildCorsHeaders(req),
              })
            }
            res.end()
          }
          finopsMeter.recordUsage(tenantId, { kind: 'tts', ttsChars: text.length })
          auditLog(reqId, pathname, 200, {
            traceId,
            keyHint: auth.keyHint,
            tenantId,
            backend: result.backend,
            firstByteMs: result.firstByteMs,
            totalBytes: result.totalBytes,
            queueWaitMs,
            execMs,
            totalMs: Date.now() - t0,
          })
          return
        } catch (err) {
          if (headersSent) {
            if (!res.writableEnded) res.end()
            auditLog(reqId, pathname, Number(err?.status) || 500, {
              keyHint: auth.keyHint,
              code: err?.code || 'TTS_STREAM_ERROR',
              elapsedMs: Date.now() - t0,
            })
            return
          }
          throw err
        }
      }

      if (req.method === 'POST' && pathname === '/v1/extract/structured') {
        const body = await readJsonBody(req, config.maxBodyBytes)
        if (!body.userPrompt) {
          return sendJson(req, res, 400, { ok: false, code: 'MISSING_PROMPT', error: '缺少 userPrompt 参数', reqId })
        }
        const ac = new AbortController()
        req.once('close', () => {
          if (!res.writableEnded) ac.abort()
        })
        const { result, queueWaitMs, execMs } = await llmQueue.run(
          () =>
            llmClient.extractStructured({
              systemPrompt: body.systemPrompt || '',
              userPrompt: String(body.userPrompt),
              model: body.model,
              imagesBase64: body.imagesBase64,
              timeoutMs: config.llm.timeoutMs,
              signal: ac.signal,
            }),
          { timeoutMs: config.llm.timeoutMs, signal: ac.signal },
        )
        const totalMs = Date.now() - t0
        auditLog(reqId, pathname, 200, { keyHint: auth.keyHint, model: result.model, queueWaitMs, execMs, totalMs })
        return sendJson(req, res, 200, {
          ok: true,
          reqId,
          model: result.model,
          parsed: result.parsed,
          rawText: result.rawText,
          elapsedMs: totalMs,
          queueWaitMs,
        })
      }

      if (req.method === 'POST' && pathname === '/v1/ocr/recognize') {
        const body = await readJsonBody(req, config.maxBodyBytes)
        if (!body.imageBase64) {
          return sendJson(req, res, 400, { ok: false, code: 'MISSING_IMAGE', error: '缺少 imageBase64 参数', reqId })
        }
        if (!config.ocr.upstreamUrl) {
          return sendJson(req, res, 501, {
            ok: false,
            code: 'OCR_UPSTREAM_NOT_CONFIGURED',
            error: '当前实例未配置 PRISM_OCR_UPSTREAM_URL（V1 默认专注统一网关与高精度语音，可按需接入 PaddleOCR/云 OCR 上游）',
            reqId,
          })
        }
        const ac = new AbortController()
        req.once('close', () => {
          if (!res.writableEnded) ac.abort()
        })
        const timeoutAc = new AbortController()
        let timedOut = false
        const timer = setTimeout(() => {
          timedOut = true
          timeoutAc.abort()
        }, config.ocr.timeoutMs)
        try {
          const upstreamRes = await fetch(`${config.ocr.upstreamUrl}/recognize`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.any([timeoutAc.signal, ac.signal]),
          })
          const data = await upstreamRes.json().catch(() => ({}))
          auditLog(reqId, pathname, upstreamRes.status, { keyHint: auth.keyHint, elapsedMs: Date.now() - t0 })
          return sendJson(req, res, upstreamRes.status, { ...data, reqId })
        } catch (err) {
          if (ac.signal.aborted) {
            throw Object.assign(new Error('客户端已取消请求'), { status: 499, code: 'CLIENT_ABORTED' })
          }
          if (timedOut || err?.name === 'AbortError') {
            throw Object.assign(new Error(`OCR 上游超时 (${config.ocr.timeoutMs}ms)`), {
              status: 504,
              code: 'OCR_TIMEOUT',
            })
          }
          throw Object.assign(new Error(err?.message || '无法连接 OCR 上游服务'), {
            status: 502,
            code: 'OCR_UPSTREAM_ERROR',
          })
        } finally {
          clearTimeout(timer)
        }
      }

      return sendJson(req, res, 404, { ok: false, code: 'NOT_FOUND', error: `未知路由：${pathname}`, reqId })
    } catch (err) {
      const status = Number(err?.status) || 500
      const extraHeaders = err?.retryAfterSec ? { 'Retry-After': String(err.retryAfterSec) } : {}
      auditLog(reqId, pathname, status, { code: err?.code || 'INTERNAL_ERROR', elapsedMs: Date.now() - t0 })
      return sendJson(
        req,
        res,
        status,
        {
          ok: false,
          code: err?.code || 'INTERNAL_ERROR',
          error: err?.message || '服务处理失败，请稍后重试',
          reqId,
        },
        extraHeaders,
      )
    }
  })

  const activeWsSessions = new Set()

  // V2 实时流式语音 WebSocket 升级路由：WS /v2/asr/stream
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${config.port || 8080}`)
    if (url.pathname !== '/v2/asr/stream') {
      rejectUpgrade(socket, 404, 'Not Found')
      return
    }

    // 浏览器 WebSocket 无法自定义 Authorization 请求头，兼容 ?apiKey= 鉴权
    const queryKey = url.searchParams.get('apiKey') || ''
    const authReq = queryKey && !req.headers.authorization && !req.headers['x-api-key']
      ? { headers: { ...req.headers, 'x-api-key': queryKey } }
      : req
    const auth = authenticate(authReq)
    if (!auth.ok) {
      auditLog(`ws_${crypto.randomBytes(4).toString('hex')}`, url.pathname, auth.status, { code: auth.code })
      rejectUpgrade(socket, auth.status, auth.code || 'Unauthorized')
      return
    }

    const bucketKey =
      auth.keyHint === 'dev-open'
        ? `ip:${String(req.headers['x-real-ip'] || req.socket?.remoteAddress || 'local')}`
        : auth.keyHint
    const rl = rateLimiter.check(bucketKey)
    if (!rl.allowed) {
      rejectUpgrade(socket, 429, 'Rate Limited')
      return
    }

    const sessionId = `wss_${crypto.randomBytes(4).toString('hex')}`
    const wsTraceId = String(req.headers['x-prism-trace-id'] || url.searchParams.get('traceId') || '').trim() || sessionId
    const wsTenantId = auth.tenantId || auth.keyHint || 'default'
    let sampleRate = 16000
    let language = 'zh'
    let hotwords = []
    let partialIntervalMs = 600
    let pcmChunks = []
    let pcmBytes = 0
    let utteranceStartAt = 0
    let lastPartialAt = 0
    let partialAsrFirstMs = null
    let partialRunning = false
    let activeAbort = null
    const MAX_PCM_BYTES = 16000 * 2 * 60 // 最长 60s 16kHz PCM16 (~1.92MB)

    const resetUtterance = () => {
      if (activeAbort) {
        activeAbort.abort()
        activeAbort = null
      }
      pcmChunks = []
      pcmBytes = 0
      utteranceStartAt = 0
      lastPartialAt = 0
      partialAsrFirstMs = null
      partialRunning = false
    }

    let ws = null

    async function maybeRunPartial() {
      const now = Date.now()
      const minBytes = Math.floor((sampleRate * 2 * 300) / 1000) // >=300ms 才发预览
      if (partialRunning || pcmBytes < minBytes || now - lastPartialAt < partialIntervalMs) return
      if (asrQueue.active >= asrQueue.maxConcurrency || asrQueue.queue.length > 0) return

      partialRunning = true
      lastPartialAt = now
      const snap = Buffer.concat(pcmChunks)
      const ac = new AbortController()
      activeAbort = ac
      const p0 = Date.now()
      try {
        const wavB64 = pcm16ToWavBuffer(snap, sampleRate).toString('base64')
        const { result } = await asrQueue.run(
          () =>
            asrClient.transcribe({
              audioBase64: wavB64,
              mimeType: 'audio/wav',
              language,
              partial: true,
              hotwords,
              timeoutMs: Math.min(10000, config.asr.timeoutMs),
              signal: ac.signal,
            }),
          { timeoutMs: Math.min(10000, config.asr.timeoutMs), signal: ac.signal },
        )
        if (!ac.signal.aborted && ws) {
          const elapsedMs = Date.now() - p0
          if (partialAsrFirstMs === null && utteranceStartAt > 0) {
            partialAsrFirstMs = Date.now() - utteranceStartAt
          }
          ws.sendJson({
            type: 'partial',
            sessionId,
            text: String(result?.text || '').trim(),
            elapsedMs,
            partialAsrFirstMs,
          })
        }
      } catch {
        // partial 预览严格 fail-open，绝不阻断后续最终识别
      } finally {
        if (activeAbort === ac) activeAbort = null
        partialRunning = false
      }
    }

    async function runFinal(mockText) {
      if (activeAbort) {
        activeAbort.abort()
        activeAbort = null
      }
      const snap = Buffer.concat(pcmChunks)
      const firstPartialMs = partialAsrFirstMs
      const sr = sampleRate
      pcmChunks = []
      pcmBytes = 0
      utteranceStartAt = 0
      lastPartialAt = 0
      partialAsrFirstMs = null

      if (snap.length === 0 && !(config.asr.backend === 'mock' && mockText !== undefined)) {
        ws?.sendJson({
          type: 'final',
          sessionId,
          text: '',
          rawText: '',
          corrections: [],
          durationSec: 0,
          asrMs: 0,
          partialAsrFirstMs: firstPartialMs,
          hotwordsApplied: hotwords.length,
        })
        return
      }

      const ac = new AbortController()
      activeAbort = ac
      const f0 = Date.now()
      try {
        const wavB64 = snap.length > 0 ? pcm16ToWavBuffer(snap, sr).toString('base64') : ''
        const { result } = await asrQueue.run(
          () =>
            asrClient.transcribe({
              audioBase64: wavB64,
              mimeType: 'audio/wav',
              language,
              partial: false,
              hotwords,
              mockText: config.asr.backend === 'mock' ? mockText : undefined,
              timeoutMs: config.asr.timeoutMs,
              signal: ac.signal,
            }),
          { timeoutMs: config.asr.timeoutMs, signal: ac.signal },
        )
        if (ac.signal.aborted) return
        const effectiveWsHotwords = mergePublishedHotwords(hotwords)
        const processed = postProcessTranscript(String(result?.text || '').trim(), effectiveWsHotwords)
        for (const corr of processed.corrections) {
          hotwordFlywheel.recordSignal({
            term: corr.to,
            variant: corr.from,
            tenantId: wsTenantId,
            source: 'ws_asr_correction',
          })
        }
        const asrMs = Date.now() - f0
        const durationSec = result?.durationSec ?? roundDuration(snap.length, sr)
        auditLog(sessionId, '/v2/asr/stream', 200, {
          traceId: wsTraceId,
          tenantId: wsTenantId,
          keyHint: auth.keyHint,
          backend: asrClient.id,
          hotwordCount: hotwords.length,
          correctionCount: processed.corrections.length,
          asrMs,
        })
        ws?.sendJson({
          type: 'final',
          sessionId,
          text: processed.text,
          rawText: processed.rawText,
          corrections: processed.corrections,
          durationSec,
          asrMs,
          partialAsrFirstMs: firstPartialMs,
          backend: result?.backend || asrClient.id,
          hotwordsApplied: hotwords.length,
        })
      } catch (err) {
        if (!ac.signal.aborted) {
          ws?.sendJson({
            type: 'error',
            sessionId,
            code: err?.code || 'STREAM_ASR_ERROR',
            error: err?.message || '流式语音识别失败',
          })
        }
      } finally {
        if (activeAbort === ac) activeAbort = null
      }
    }

    function appendPcm(buf) {
      if (!buf || buf.length === 0) return
      if (utteranceStartAt === 0) utteranceStartAt = Date.now()
      if (pcmBytes + buf.length > MAX_PCM_BYTES) {
        ws?.sendJson({ type: 'error', sessionId, code: 'AUDIO_TOO_LONG', error: '单句流式语音超出 60 秒上限' })
        resetUtterance()
        return
      }
      pcmChunks.push(buf)
      pcmBytes += buf.length
      void maybeRunPartial()
    }

    ws = acceptWebSocket(req, socket, head, {
      onBinary(buf) {
        appendPcm(buf)
      },
      onText(raw) {
        let msg
        try {
          msg = JSON.parse(raw)
        } catch {
          ws?.sendJson({ type: 'error', sessionId, code: 'INVALID_JSON', error: 'WebSocket 文本帧不是合法 JSON' })
          return
        }
        if (msg.type === 'start') {
          resetUtterance()
          if (Number(msg.sampleRate) >= 8000 && Number(msg.sampleRate) <= 48000) {
            sampleRate = Math.floor(Number(msg.sampleRate))
          }
          if (msg.language) language = String(msg.language)
          if (Number(msg.partialIntervalMs) >= 10) {
            partialIntervalMs = Math.floor(Number(msg.partialIntervalMs))
          }
          hotwords = Array.isArray(msg.hotwords)
            ? msg.hotwords
            : msg.schema
              ? extractHotwordsFromFormSchema(msg.schema, msg.extraHotwords)
              : []
          ws?.sendJson({ type: 'started', sessionId, sampleRate, hotwordCount: hotwords.length })
        } else if (msg.type === 'audio' && msg.pcm16Base64) {
          appendPcm(Buffer.from(String(msg.pcm16Base64), 'base64'))
        } else if (msg.type === 'end') {
          void runFinal(msg.mockText)
        } else if (msg.type === 'cancel' || msg.type === 'barge_in') {
          resetUtterance()
          ws?.sendJson({ type: 'cancelled', sessionId })
        }
      },
      onClose() {
        resetUtterance()
        activeWsSessions.delete(ws)
      },
    })

    if (ws) {
      activeWsSessions.add(ws)
      ws.sendJson({ type: 'ready', sessionId, backend: asrClient.id, sampleRate })
    }
  })

  function roundDuration(pcmBytes, sr) {
    return Math.round((pcmBytes / Math.max(1, sr * 2)) * 100) / 100
  }

  return {
    server,
    asrQueue,
    llmQueue,
    ttsQueue,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(config.port, config.host, () => {
          server.removeListener('error', reject)
          const addr = server.address()
          resolve({
            host: config.host,
            port: typeof addr === 'object' && addr ? addr.port : config.port,
            origin: `http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${typeof addr === 'object' && addr ? addr.port : config.port}`,
          })
        })
      })
    },
    stop() {
      for (const s of activeWsSessions) {
        try {
          s.close(1001, 'Server shutting down')
        } catch {}
      }
      activeWsSessions.clear()
      asrClient.close?.()
      return new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    },
  }
}
