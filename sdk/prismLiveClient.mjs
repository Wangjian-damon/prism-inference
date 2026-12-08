/**
 * Prism Live 私有化流式推理 SDK（零外部依赖 · 对齐 prism-live `VoiceEngineAdapter` `private-oss-stack`）：
 * - `buildAsrStreamUrl()` -> 返回 `WS /v2/asr/stream` 实时 16kHz PCM16 识别连接地址
 * - `streamChat()`        -> 消费 `POST /v2/llm/chat/stream` SSE 流（实时 token delta + tool_calls + TTFT 指标）
 * - `streamTts()`         -> 消费 `POST /v2/tts/synthesize/stream` 流式 PCM16 音频（直接输出 `Int16Array` + `sampleRate`）
 */
export function createPrismLiveClient({ baseUrl, apiKey = '', fetchImpl = globalThis.fetch } = {}) {
  const endpoint = String(baseUrl || '').replace(/\/+$/, '')
  if (!endpoint) throw new Error('createPrismLiveClient requires `baseUrl`.')
  if (typeof fetchImpl !== 'function') throw new Error('createPrismLiveClient requires a valid `fetchImpl`.')

  const authHeaders = () => ({
    'Content-Type': 'application/json',
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
  })

  return {
    id: 'prism-inference:live-v2',

    /** 构造 WS /v2/asr/stream 连接地址（浏览器端不支持自定义 Header 时可传 includeQueryKey=true） */
    buildAsrStreamUrl({ includeQueryKey = false } = {}) {
      const wsBase = endpoint.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://')
      const qs = includeQueryKey && apiKey ? `?apiKey=${encodeURIComponent(apiKey)}` : ''
      return `${wsBase}/v2/asr/stream${qs}`
    },

    /** 消费 V2 SSE 流式对话（支持 barge-in AbortSignal 即时中断） */
    async streamChat({
      messages,
      model,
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
        headers: authHeaders(),
        body: JSON.stringify({
          messages,
          ...(model ? { model } : {}),
          ...(Array.isArray(tools) && tools.length > 0 ? { tools } : {}),
          ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
          ...(temperature !== undefined ? { temperature } : {}),
          ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
        }),
        signal,
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        throw new Error(err?.error || `Prism V2 LLM 流式调用失败 (${res.status})`)
      }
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
              return { text: fullText, toolCalls, llmTtftMs: llmTtftMs ?? Date.now() - t0, elapsedMs: Date.now() - t0 }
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
      return { text: fullText, toolCalls, llmTtftMs: llmTtftMs ?? Date.now() - t0, elapsedMs: Date.now() - t0 }
    },

    /** 消费 V2 流式 TTS，实时回调可直接送入 prism-live 播放的 Int16Array PCM16 帧 */
    async streamTts({ text, voice, speed = 1.0, format = 'pcm', sampleRate = 24000, signal, onAudioChunk }) {
      const t0 = Date.now()
      const res = await fetchImpl(`${endpoint}/v2/tts/synthesize/stream`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ text, voice, speed, format, sampleRate }),
        signal,
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        throw new Error(err?.error || `Prism V2 TTS 流式调用失败 (${res.status})`)
      }
      const resolvedSampleRate = Number(res.headers.get('x-prism-sample-rate')) || sampleRate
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
        ttsFirstAudioMs: ttsFirstAudioMs ?? Date.now() - t0,
        totalBytes,
        elapsedMs: Date.now() - t0,
      }
    },
  }
}
