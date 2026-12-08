/**
 * V2 流式 LLM（SSE）回归测试：
 * 1. Ollama NDJSON 流式响应自动规整为 OpenAI-Compatible SSE（含 content delta、tool_calls 与 [DONE]）
 * 2. OpenAI/vLLM SSE 上游通过 POST /v1/chat/completions 流式透传，并在客户端打断（barge-in abort）时立即中止上游请求
 * 3. mock LLM 风格支持零外部依赖确定性流式输出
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

function parseSseFrames(rawText) {
  const frames = []
  for (const block of rawText.split(/\r?\n\r?\n/)) {
    const line = block
      .split(/\r?\n/)
      .find((l) => l.startsWith('data:'))
    if (!line) continue
    const payload = line.slice(5).trim()
    if (payload === '[DONE]') {
      frames.push({ done: true })
    } else {
      frames.push(JSON.parse(payload))
    }
  }
  return frames
}

test('POST /v2/llm/chat/stream 将 Ollama NDJSON 实时转换为标准 SSE 流并保留 tool_calls', async () => {
  const upstream = await startMockServer((req, res) => {
    if (req.url === '/api/chat') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      res.write(JSON.stringify({ message: { role: 'assistant', content: '好的，' }, done: false }) + '\n')
      res.write(
        JSON.stringify({
          message: {
            role: 'assistant',
            content: '已为您登记。',
            tool_calls: [{ function: { name: 'update_form_field', arguments: { key: 'full_name', value: '林小禾' } } }],
          },
          done: false,
        }) + '\n',
      )
      res.end(JSON.stringify({ message: { role: 'assistant', content: '' }, done: true }) + '\n')
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ models: [] }))
  })

  const config = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    PRISM_API_KEYS: 'k_stream_llm',
    PRISM_ASR_BACKEND: 'mock',
    PRISM_LLM_API_STYLE: 'ollama',
    PRISM_LLM_UPSTREAM_URL: upstream.origin,
    PRISM_LLM_MODEL: 'qwen3:4b',
  })
  const gw = createPrismGateway(config, { logger: () => {} })
  const { origin } = await gw.start()
  try {
    const res = await fetch(`${origin}/v2/llm/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer k_stream_llm' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: '我叫林小禾' }],
        tools: [{ type: 'function', function: { name: 'update_form_field', parameters: { type: 'object' } } }],
      }),
    })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') || '', /text\/event-stream/)
    const raw = await res.text()
    const frames = parseSseFrames(raw)
    const joined = frames
      .filter((f) => !f.done)
      .map((f) => f.choices?.[0]?.delta?.content || '')
      .join('')
    assert.equal(joined, '好的，已为您登记。')
    const tcFrame = frames.find((f) => Array.isArray(f.choices?.[0]?.delta?.tool_calls))
    assert.ok(tcFrame, '应输出 tool_calls SSE delta')
    assert.equal(tcFrame.choices[0].delta.tool_calls[0].function.name, 'update_form_field')
    assert.equal(frames.at(-1)?.done, true)
  } finally {
    await gw.stop()
    await upstream.close()
  }
})

test('POST /v1/chat/completions 透传 vLLM/OpenAI SSE 并在客户端 barge-in 断开时立即中止上游', async () => {
  let upstreamAborted = false
  const timers = []
  const upstream = await startMockServer((req, res) => {
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      res.write(
        `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { content: '第一句' }, finish_reason: null }] })}\n\n`,
      )
      req.once('close', () => {
        if (!res.writableEnded) upstreamAborted = true
      })
      const t = setTimeout(() => {
        if (!res.writableEnded) {
          res.write(
            `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { content: '绝不应到达' }, finish_reason: 'stop' }] })}\n\n`,
          )
          res.end('data: [DONE]\n\n')
        }
      }, 3000)
      timers.push(t)
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ data: [] }))
  })

  const config = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    PRISM_API_KEYS: 'k_barge_llm',
    PRISM_ASR_BACKEND: 'mock',
    PRISM_LLM_API_STYLE: 'openai',
    PRISM_LLM_UPSTREAM_URL: upstream.origin,
    PRISM_LLM_MODEL: 'qwen3-8b',
  })
  const gw = createPrismGateway(config, { logger: () => {} })
  const { origin } = await gw.start()
  try {
    const ac = new AbortController()
    const res = await fetch(`${origin}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer k_barge_llm' },
      body: JSON.stringify({
        stream: true,
        messages: [{ role: 'user', content: '讲一个长故事' }],
      }),
      signal: ac.signal,
    })
    assert.equal(res.status, 200)
    const reader = res.body.getReader()
    const first = await reader.read()
    const chunkStr = new TextDecoder().decode(first.value)
    assert.match(chunkStr, /第一句/)

    // 模拟用户插话打断（barge-in）
    ac.abort()
    await reader.cancel().catch(() => {})
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(upstreamAborted, true, '客户端打断后应立即取消上游 vLLM/OpenAI 流')
  } finally {
    for (const t of timers) clearTimeout(t)
    await gw.stop()
    await upstream.close()
  }
})
