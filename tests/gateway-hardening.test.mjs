/**
 * Gateway 路由加固、partial busy 快速让路、SDK Data URL MIME 解析、LLM 与 OCR 代理测试
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { loadConfig } from '../gateway/config.mjs'
import { createPrismGateway } from '../gateway/server.mjs'
import { createPrismSpeechProvider } from '../sdk/formSchemaSpiClient.mjs'

function startMockUpstream(handler) {
  const srv = http.createServer(handler)
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      resolve({
        origin: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((done) => {
            srv.close(() => done())
            srv.closeAllConnections?.()
          }),
      })
    })
  })
}

test('SDK 自动从 Data URL 提取真实 mimeType，并透传 corrections / rawText / busy', async () => {
  let receivedPayload = null
  const speech = createPrismSpeechProvider({
    baseUrl: 'http://127.0.0.1:9999',
    apiKey: 'test_key',
    fetchImpl: async (_url, init) => {
      receivedPayload = JSON.parse(init.body)
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            text: '按揭房',
            rawText: '按接房',
            corrections: [{ from: '按接房', to: '按揭房', reason: 'hotword_homophone_match' }],
            isFinal: true,
            elapsedMs: 12,
            durationSec: 1.5,
          }
        },
      }
    },
  })

  const out = await speech.transcribe({
    audioBase64: 'data:audio/mp4;codecs=mp4a.40.2;base64,AAAA',
  })

  assert.equal(receivedPayload.mimeType, 'audio/mp4')
  assert.equal(out.text, '按揭房')
  assert.equal(out.rawText, '按接房')
  assert.equal(out.corrections.length, 1)
})

test('partial=true 实时预览在 GPU 忙碌时立即返回 busy=true，不阻塞正式转写', async () => {
  let releaseFinal
  const finalBlocked = new Promise((r) => {
    releaseFinal = r
  })

  const config = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    PRISM_API_KEYS: 'k_partial_test',
    PRISM_ASR_BACKEND: 'mock',
    PRISM_ASR_MAX_CONCURRENCY: '1',
    PRISM_ASR_MAX_QUEUE: '1',
  })

  const gw = createPrismGateway(config, {
    logger: () => {},
    asrClient: {
      id: 'slow-asr',
      async health() {
        return { ready: true }
      },
      async transcribe() {
        await finalBlocked
        return { text: '最终结果', durationSec: 1.0 }
      },
    },
  })

  const { origin } = await gw.start()
  try {
    const pFinal = fetch(`${origin}/v1/asr/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer k_partial_test' },
      body: JSON.stringify({ audioBase64: 'AAAA', partial: false }),
    })
    await new Promise((r) => setTimeout(r, 25))

    const partialRes = await fetch(`${origin}/v1/asr/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer k_partial_test' },
      body: JSON.stringify({ audioBase64: 'AAAA', partial: true }),
      signal: AbortSignal.timeout(500),
    })
    assert.equal(partialRes.status, 200)
    const partialData = await partialRes.json()
    assert.equal(partialData.ok, true)
    assert.equal(partialData.busy, true)
    assert.equal(partialData.isFinal, false)

    releaseFinal()
    const finalRes = await pFinal
    assert.equal(finalRes.status, 200)
  } finally {
    await gw.stop()
  }
})

test('非 mock 后端禁止用 mockText 绕过 audioBase64 必填校验', async () => {
  const config = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    PRISM_API_KEYS: 'k_strict_audio',
    PRISM_ASR_BACKEND: 'http',
    PRISM_ASR_UPSTREAM_URL: 'http://127.0.0.1:1',
  })
  const gw = createPrismGateway(config, { logger: () => {} })
  const { origin } = await gw.start()
  try {
    const res = await fetch(`${origin}/v1/asr/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer k_strict_audio' },
      body: JSON.stringify({ mockText: 'should-not-bypass' }),
    })
    assert.equal(res.status, 400)
    const data = await res.json()
    assert.equal(data.code, 'MISSING_AUDIO')
  } finally {
    await gw.stop()
  }
})

test('/v1/extract/structured 代理 OpenAI 风格上游并在上游失败时返回 502', async () => {
  let failNext = false
  const upstream = await startMockUpstream((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'qwen-test' }] }))
      return
    }
    if (req.url === '/v1/chat/completions') {
      if (failNext) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'upstream exploded' } }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ fullName: '林小禾', housingType: '按揭房' }) } }],
        }),
      )
      return
    }
    res.writeHead(404)
    res.end()
  })

  const config = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    PRISM_API_KEYS: 'k_llm_test',
    PRISM_ASR_BACKEND: 'mock',
    PRISM_LLM_API_STYLE: 'openai',
    PRISM_LLM_UPSTREAM_URL: upstream.origin,
    PRISM_LLM_MODEL: 'qwen-test',
  })
  const gw = createPrismGateway(config, { logger: () => {} })
  const { origin } = await gw.start()
  try {
    const okRes = await fetch(`${origin}/v1/extract/structured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer k_llm_test' },
      body: JSON.stringify({ userPrompt: '提取姓名与住房性质' }),
    })
    assert.equal(okRes.status, 200)
    const okData = await okRes.json()
    assert.equal(okData.parsed.fullName, '林小禾')

    failNext = true
    const errRes = await fetch(`${origin}/v1/extract/structured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer k_llm_test' },
      body: JSON.stringify({ userPrompt: '触发失败' }),
    })
    assert.equal(errRes.status, 502)
    const errData = await errRes.json()
    assert.equal(errData.code, 'LLM_UPSTREAM_ERROR')
  } finally {
    await gw.stop()
    await upstream.close()
  }
})

test('/v1/ocr/recognize 在上游超时时应用 PRISM_OCR_TIMEOUT_MS 并返回 504', async () => {
  const hangingTimers = []
  const upstream = await startMockUpstream((_req, res) => {
    const t = setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    }, 5000)
    hangingTimers.push(t)
  })

  const config = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    PRISM_API_KEYS: 'k_ocr_test',
    PRISM_ASR_BACKEND: 'mock',
    PRISM_OCR_UPSTREAM_URL: upstream.origin,
    PRISM_OCR_TIMEOUT_MS: '1000',
  })
  // 测试覆盖更短超时以便快速执行
  config.ocr.timeoutMs = 120

  const gw = createPrismGateway(config, { logger: () => {} })
  const { origin } = await gw.start()
  try {
    const res = await fetch(`${origin}/v1/ocr/recognize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer k_ocr_test' },
      body: JSON.stringify({ imageBase64: 'AAAA' }),
      signal: AbortSignal.timeout(600),
    })
    assert.equal(res.status, 504)
    const data = await res.json()
    assert.equal(data.code, 'OCR_TIMEOUT')
  } finally {
    for (const t of hangingTimers) clearTimeout(t)
    await gw.stop()
    await upstream.close()
  }
})

test('GET /v1/ready 在 ASR 未就绪时返回 503，就绪后返回 200', async () => {
  let isReady = false
  const config = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    PRISM_API_KEYS: 'k_ready_test',
    PRISM_ASR_BACKEND: 'mock',
  })
  const gw = createPrismGateway(config, {
    logger: () => {},
    asrClient: {
      id: 'warming-asr',
      async health() {
        return { ready: isReady, loading: !isReady }
      },
      async transcribe() {
        return { text: 'ok' }
      },
    },
  })
  const { origin } = await gw.start()
  try {
    const r1 = await fetch(`${origin}/v1/ready`)
    assert.equal(r1.status, 503)
    const d1 = await r1.json()
    assert.equal(d1.ok, false)

    isReady = true
    const r2 = await fetch(`${origin}/v1/ready`)
    assert.equal(r2.status, 200)
    const d2 = await r2.json()
    assert.equal(d2.ok, true)
  } finally {
    await gw.stop()
  }
})

test('PRISM_CORS_ORIGIN 支持逗号分隔多域名白名单并正确返回 Vary: Origin', async () => {
  const config = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    PRISM_API_KEYS: 'k_cors_test',
    PRISM_ASR_BACKEND: 'mock',
    PRISM_CORS_ORIGIN: 'https://test-form.example.com, https://form.example.com',
  })
  const gw = createPrismGateway(config, { logger: () => {} })
  const { origin } = await gw.start()
  try {
    const allowed = await fetch(`${origin}/v1/health`, {
      headers: { Origin: 'https://form.example.com' },
    })
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://form.example.com')
    assert.equal(allowed.headers.get('vary'), 'Origin')

    const denied = await fetch(`${origin}/v1/health`, {
      headers: { Origin: 'https://evil.example.net' },
    })
    assert.equal(denied.headers.get('access-control-allow-origin'), null)
  } finally {
    await gw.stop()
  }
})

test('单 Key 速率限制按 Key 独立计数，超限返回 429 RATE_LIMITED + Retry-After，不影响其他 Key', async () => {
  const config = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    PRISM_API_KEYS: 'k_team_a,k_team_b',
    PRISM_ASR_BACKEND: 'mock',
    PRISM_RATE_LIMIT_PER_MIN: '2',
  })
  const gw = createPrismGateway(config, { logger: () => {} })
  const { origin } = await gw.start()
  try {
    const callAsr = (key) =>
      fetch(`${origin}/v1/asr/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ audioBase64: 'AAAA', mockText: '测试' }),
      })

    assert.equal((await callAsr('k_team_a')).status, 200)
    assert.equal((await callAsr('k_team_a')).status, 200)

    // Key A 第 3 次触发单 Key 限流 429
    const limited = await callAsr('k_team_a')
    assert.equal(limited.status, 429)
    assert.ok(Number(limited.headers.get('retry-after')) >= 1)
    assert.equal(limited.headers.get('x-ratelimit-limit'), '2')
    assert.equal(limited.headers.get('x-ratelimit-remaining'), '0')
    const body = await limited.json()
    assert.equal(body.code, 'RATE_LIMITED')

    // Key B 拥有独立配额，完全不受 Key A 影响
    const bRes = await callAsr('k_team_b')
    assert.equal(bRes.status, 200)

    // /v1/metrics 应记录限流拒绝次数
    const metrics = await (await fetch(`${origin}/v1/metrics`, { headers: { Authorization: 'Bearer k_team_b' } })).json()
    assert.equal(metrics.rateLimit.rejected429, 1)
  } finally {
    await gw.stop()
  }
})
