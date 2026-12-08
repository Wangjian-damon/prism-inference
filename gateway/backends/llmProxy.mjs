/**
 * 统一 LLM 上游代理（支持结构化抽取 + V2 实时 SSE 流式对话与工具调用）：
 * - `ollama`: Ollama 原生 `/api/chat`（含 NDJSON 流式自动转为标准 OpenAI SSE 格式）
 * - `openai`: vLLM / SGLang / OpenAI-Compatible `/v1/chat/completions`（流式与非流式）
 * - `mock`:   零外部依赖确定性流式/结构化测试后端
 */
export function createLlmProxyClient(llmConfig) {
  const baseUrl = llmConfig.upstreamUrl
  const style = llmConfig.apiStyle
  const defaultModel = llmConfig.model

  return {
    async health() {
      if (style === 'mock') {
        return { ready: true, apiStyle: 'mock', model: defaultModel, upstreamUrl: 'mock://llm' }
      }
      try {
        const controller = new AbortController()
        const t = setTimeout(() => controller.abort(), 2500)
        const endpoint = style === 'openai' ? `${baseUrl}/v1/models` : `${baseUrl}/api/tags`
        const headers = llmConfig.apiKey ? { Authorization: `Bearer ${llmConfig.apiKey}` } : {}
        const res = await fetch(endpoint, { headers, signal: controller.signal })
        clearTimeout(t)
        return { ready: res.ok, apiStyle: style, model: defaultModel, upstreamUrl: baseUrl }
      } catch (err) {
        return { ready: false, apiStyle: style, model: defaultModel, upstreamUrl: baseUrl, message: err?.message }
      }
    },

    async streamChat({
      messages,
      model,
      tools,
      toolChoice,
      temperature = 0.3,
      maxTokens,
      timeoutMs = 60000,
      signal,
      onChunk,
    }) {
      const targetModel = model || defaultModel
      const t0 = Date.now()
      let ttftMs = null
      const emit = (chunk) => {
        if (ttftMs === null) ttftMs = Date.now() - t0
        onChunk?.(chunk)
      }

      if (style === 'mock') {
        const lastUser = [...(messages || [])].reverse().find((m) => m?.role === 'user')
        const reply = `收到：${String(lastUser?.content || '你好').slice(0, 60)}`
        for (const ch of [reply.slice(0, Math.ceil(reply.length / 2)), reply.slice(Math.ceil(reply.length / 2))]) {
          if (signal?.aborted) {
            throw Object.assign(new Error('客户端已取消请求'), { status: 499, code: 'CLIENT_ABORTED' })
          }
          if (ch) emit({ content: ch, finishReason: null })
        }
        emit({ content: '', finishReason: 'stop' })
        return { model: targetModel, ttftMs: ttftMs ?? 0, elapsedMs: Date.now() - t0 }
      }

      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, timeoutMs)
      const combinedSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal

      try {
        if (style === 'openai') {
          const headers = { 'Content-Type': 'application/json' }
          if (llmConfig.apiKey) headers.Authorization = `Bearer ${llmConfig.apiKey}`
          const payload = {
            model: targetModel,
            stream: true,
            temperature,
            messages,
            ...(Array.isArray(tools) && tools.length > 0 ? { tools } : {}),
            ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
            ...(maxTokens ? { max_tokens: maxTokens } : {}),
          }
          const res = await fetch(`${baseUrl}/v1/chat/completions`, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            signal: combinedSignal,
          })
          if (!res.ok) {
            const errData = await res.json().catch(() => ({}))
            throw Object.assign(new Error(errData?.error?.message || `OpenAI/vLLM 流式上游错误 (${res.status})`), {
              status: res.status >= 500 ? 502 : res.status,
              code: 'LLM_UPSTREAM_ERROR',
            })
          }
          if (!res.body) {
            throw Object.assign(new Error('上游未返回可读流'), { status: 502, code: 'LLM_UPSTREAM_ERROR' })
          }
          const reader = res.body.getReader()
          const decoder = new TextDecoder()
          let buf = ''
          while (true) {
            const { value, done } = await reader.read()
            if (done) break
            buf += decoder.decode(value, { stream: true })
            let sep = buf.indexOf('\n')
            while (sep >= 0) {
              const line = buf.slice(0, sep).trim()
              buf = buf.slice(sep + 1)
              if (line.startsWith('data:')) {
                const raw = line.slice(5).trim()
                if (raw === '[DONE]') {
                  return { model: targetModel, ttftMs: ttftMs ?? Date.now() - t0, elapsedMs: Date.now() - t0 }
                }
                if (raw) {
                  try {
                    const parsed = JSON.parse(raw)
                    const choice = parsed?.choices?.[0]
                    emit({
                      content: choice?.delta?.content || '',
                      toolCalls: choice?.delta?.tool_calls,
                      finishReason: choice?.finish_reason ?? null,
                    })
                  } catch {}
                }
              }
              sep = buf.indexOf('\n')
            }
          }
          return { model: targetModel, ttftMs: ttftMs ?? Date.now() - t0, elapsedMs: Date.now() - t0 }
        }

        // 默认 Ollama /api/chat (stream: true NDJSON -> OpenAI-Compatible delta)
        const payload = {
          model: targetModel,
          stream: true,
          options: { temperature, ...(maxTokens ? { num_predict: maxTokens } : {}) },
          messages,
          ...(Array.isArray(tools) && tools.length > 0 ? { tools } : {}),
        }
        const res = await fetch(`${baseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: combinedSignal,
        })
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}))
          throw Object.assign(new Error(errData?.error || `Ollama 流式上游错误 (${res.status})`), {
            status: res.status >= 500 ? 502 : res.status,
            code: 'LLM_UPSTREAM_ERROR',
          })
        }
        if (!res.body) {
          throw Object.assign(new Error('Ollama 未返回可读流'), { status: 502, code: 'LLM_UPSTREAM_ERROR' })
        }
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buf = ''
        let toolCallIdx = 0
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          let nl = buf.indexOf('\n')
          while (nl >= 0) {
            const line = buf.slice(0, nl).trim()
            buf = buf.slice(nl + 1)
            if (line) {
              try {
                const parsed = JSON.parse(line)
                const msg = parsed?.message || {}
                const content = typeof msg.content === 'string' ? msg.content : ''
                const toolCalls = Array.isArray(msg.tool_calls)
                  ? msg.tool_calls.map((tc) => ({
                      index: toolCallIdx++,
                      id: tc.id || `call_${toolCallIdx}`,
                      type: 'function',
                      function: {
                        name: tc?.function?.name || '',
                        arguments:
                          typeof tc?.function?.arguments === 'string'
                            ? tc.function.arguments
                            : JSON.stringify(tc?.function?.arguments || {}),
                      },
                    }))
                  : undefined
                const finishReason = parsed?.done ? (toolCallIdx > 0 ? 'tool_calls' : 'stop') : null
                if (content || toolCalls || finishReason) {
                  emit({ content, toolCalls, finishReason })
                }
              } catch {}
            }
            nl = buf.indexOf('\n')
          }
        }
        return { model: targetModel, ttftMs: ttftMs ?? Date.now() - t0, elapsedMs: Date.now() - t0 }
      } catch (err) {
        if (err?.code) throw err
        if (signal?.aborted) {
          throw Object.assign(new Error('客户端已取消请求'), { status: 499, code: 'CLIENT_ABORTED' })
        }
        if (timedOut || err?.name === 'AbortError') {
          throw Object.assign(new Error(`LLM 流式上游超时 (${timeoutMs}ms)`), { status: 504, code: 'LLM_TIMEOUT' })
        }
        throw Object.assign(new Error(err?.message || '无法连接 LLM 流式上游'), {
          status: 502,
          code: 'LLM_UPSTREAM_ERROR',
        })
      } finally {
        clearTimeout(timer)
      }
    },

    async extractStructured({ systemPrompt, userPrompt, model, imagesBase64, timeoutMs = 60000, signal }) {
      const targetModel = model || defaultModel
      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, timeoutMs)
      const combinedSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
      try {
        if (style === 'openai') {
          const userContent =
            Array.isArray(imagesBase64) && imagesBase64.length > 0
              ? [
                  { type: 'text', text: userPrompt },
                  ...imagesBase64.map((b64) => ({
                    type: 'image_url',
                    image_url: { url: b64.startsWith('data:') ? b64 : `data:image/jpeg;base64,${b64}` },
                  })),
                ]
              : userPrompt
          const headers = { 'Content-Type': 'application/json' }
          if (llmConfig.apiKey) headers.Authorization = `Bearer ${llmConfig.apiKey}`
          const res = await fetch(`${baseUrl}/v1/chat/completions`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              model: targetModel,
              temperature: 0,
              response_format: { type: 'json_object' },
              messages: [
                ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
                { role: 'user', content: userContent },
              ],
            }),
            signal: combinedSignal,
          })
          const data = await res.json().catch(() => ({}))
          if (!res.ok) {
            throw Object.assign(new Error(data?.error?.message || `OpenAI/vLLM 上游错误 (${res.status})`), {
              status: res.status >= 500 ? 502 : res.status,
              code: 'LLM_UPSTREAM_ERROR',
            })
          }
          const content = data?.choices?.[0]?.message?.content || '{}'
          return { model: targetModel, rawText: content, parsed: tryParseJson(content) }
        }

        // 默认 Ollama /api/chat（兼容纯文本与视觉图片）
        const cleanImages = Array.isArray(imagesBase64)
          ? imagesBase64.map((s) => String(s).replace(/^data:[^,]+,/, '').trim()).filter(Boolean)
          : []
        const res = await fetch(`${baseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: targetModel,
            stream: false,
            format: 'json',
            options: { temperature: 0 },
            messages: [
              ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
              { role: 'user', content: userPrompt, ...(cleanImages.length > 0 ? { images: cleanImages } : {}) },
            ],
          }),
          signal: combinedSignal,
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok) {
          throw Object.assign(new Error(data?.error || `Ollama 上游错误 (${res.status})`), {
            status: res.status >= 500 ? 502 : res.status,
            code: 'LLM_UPSTREAM_ERROR',
          })
        }
        const content = data?.message?.content || '{}'
        return { model: targetModel, rawText: content, parsed: tryParseJson(content) }
      } catch (err) {
        if (err?.code) throw err
        if (signal?.aborted) {
          throw Object.assign(new Error('客户端已取消请求'), { status: 499, code: 'CLIENT_ABORTED' })
        }
        if (timedOut || err?.name === 'AbortError') {
          throw Object.assign(new Error(`LLM 上游超时 (${timeoutMs}ms)`), { status: 504, code: 'LLM_TIMEOUT' })
        }
        throw Object.assign(new Error(err?.message || '无法连接 LLM 上游服务'), {
          status: 502,
          code: 'LLM_UPSTREAM_ERROR',
        })
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

function tryParseJson(raw) {
  const txt = String(raw || '').trim()
  if (!txt) return {}
  try {
    return JSON.parse(txt)
  } catch {
    const m = txt.match(/\{[\s\S]*\}/)
    if (m) {
      try {
        return JSON.parse(m[0])
      } catch {}
    }
    return {}
  }
}
