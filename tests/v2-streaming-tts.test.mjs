/**
 * V2 流式 TTS 回归测试：
 * 1. mock 后端通过 POST /v2/tts/synthesize/stream 输出流式 24kHz PCM16 字节与 X-Prism-Sample-Rate
 * 2. openai-speech / CosyVoice HTTP 上游通过 POST /v1/audio/speech 实时透传音频流并在客户端打断时中止上游
 * 3. 未配置 TTS 上游时返回 501 TTS_NOT_CONFIGURED，并在 /v1/metrics 中汇报 tts 队列
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { loadConfig } from '../gateway/config.mjs'
import { createPrismGateway } from '../gateway/server.mjs'

function startMockServer(handler) {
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

test('POST /v2/tts/synthesize/stream (mock) 返回流式 PCM16 音频并带采样率头', async () => {
  const config = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    PRISM_API_KEYS: 'k_tts_mock',
    PRISM_ASR_BACKEND: 'mock',
    PRISM_TTS_BACKEND: 'mock',
    PRISM_TTS_SAMPLE_RATE: '24000',
  })
  const gw = createPrismGateway(config, { logger: () => {} })
  const { origin } = await gw.start()
  try {
    const res = await fetch(`${origin}/v2/tts/synthesize/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer k_tts_mock' },
      body: JSON.stringify({ text: '您好，请问有什么可以帮您？', voice: '中文女', format: 'pcm' }),
    })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'audio/pcm')
    assert.equal(res.headers.get('x-prism-sample-rate'), '24000')
    const bytes = new Uint8Array(await res.arrayBuffer())
    assert.ok(bytes.byteLength >= 4800 && bytes.byteLength % 2 === 0, '应输出合法偶数字节 PCM16 音频流')

    const metrics = await (await fetch(`${origin}/v1/metrics`, { headers: { Authorization: 'Bearer k_tts_mock' } })).json()
    assert.equal(metrics.queues.tts.completed, 1)
  } finally {
    await gw.stop()
  }
})

test('POST /v1/audio/speech 透传上游流式音频，并在客户端 barge-in 断开时立即中止上游合成', async () => {
  let upstreamAborted = false
  const timers = []
  const upstream = await startMockServer((req, res) => {
    if (req.url === '/v1/audio/speech') {
      res.writeHead(200, { 'Content-Type': 'audio/pcm' })
      res.write(Buffer.alloc(3200, 1))
      req.once('close', () => {
        if (!res.writableEnded) upstreamAborted = true
      })
      const t = setTimeout(() => {
        if (!res.writableEnded) res.end(Buffer.alloc(3200, 2))
      }, 3000)
      timers.push(t)
      return
    }
    res.writeHead(200)
    res.end('ok')
  })

  const config = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    PRISM_API_KEYS: 'k_tts_stream',
    PRISM_ASR_BACKEND: 'mock',
    PRISM_TTS_BACKEND: 'openai-speech',
    PRISM_TTS_UPSTREAM_URL: upstream.origin,
  })
  const gw = createPrismGateway(config, { logger: () => {} })
  const { origin } = await gw.start()
  try {
    const ac = new AbortController()
    const res = await fetch(`${origin}/v1/audio/speech`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer k_tts_stream' },
      body: JSON.stringify({ input: '这是一段很长的语音回复', voice: '中文女', response_format: 'pcm' }),
      signal: ac.signal,
    })
    assert.equal(res.status, 200)
    const reader = res.body.getReader()
    const first = await reader.read()
    assert.ok(first.value && first.value.byteLength > 0)

    ac.abort()
    await reader.cancel().catch(() => {})
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(upstreamAborted, true, '客户端打断后应中止上游 TTS 合成')
  } finally {
    for (const t of timers) clearTimeout(t)
    await gw.stop()
    await upstream.close()
  }
})

test('未配置 TTS 后端时返回 501 TTS_NOT_CONFIGURED', async () => {
  const config = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    PRISM_API_KEYS: 'k_tts_off',
    PRISM_ASR_BACKEND: 'mock',
  })
  const gw = createPrismGateway(config, { logger: () => {} })
  const { origin } = await gw.start()
  try {
    const res = await fetch(`${origin}/v2/tts/synthesize/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer k_tts_off' },
      body: JSON.stringify({ text: '你好' }),
    })
    assert.equal(res.status, 501)
    const data = await res.json()
    assert.equal(data.code, 'TTS_NOT_CONFIGURED')
  } finally {
    await gw.stop()
  }
})
