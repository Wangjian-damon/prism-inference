/**
 * V2 流式语音合成（TTS）统一适配层（零外部依赖 · 对齐 prism-live PCM16 音频输出与 OpenAI Speech 契约）：
 * - `cosyvoice`:     对接私有 GPU 上的 CosyVoice 2 流式接口（首包 ~200ms PCM16）
 * - `openai-speech`: 对接 OpenAI-Compatible `/v1/audio/speech`（如 Fish-Speech / Kokoro-FastAPI / Orpheus）
 * - `mock`:          确定性分块 24kHz PCM16 测试后端
 * - `unconfigured`:  未启用 TTS 时明确返回 501 TTS_NOT_CONFIGURED
 */
function contentTypeForFormat(format) {
  const f = String(format || 'pcm').toLowerCase()
  if (f === 'wav') return 'audio/wav'
  if (f === 'mp3' || f === 'mpeg') return 'audio/mpeg'
  if (f === 'opus' || f === 'ogg') return 'audio/ogg'
  return 'audio/pcm'
}

export function createTtsBackendClient(ttsConfig = {}) {
  const backend = String(ttsConfig.backend || 'unconfigured').trim().toLowerCase()
  const baseUrl = String(ttsConfig.upstreamUrl || '').replace(/\/+$/, '')
  const apiKey = String(ttsConfig.apiKey || '').trim()
  const defaultVoice = String(ttsConfig.defaultVoice || '中文女')
  const defaultModel = String(ttsConfig.model || 'cosyvoice-2')
  const defaultSampleRate = Number(ttsConfig.sampleRate) || 24000

  if (backend === 'mock') {
    return {
      id: 'mock-tts',
      async health() {
        return { ready: true, backend: 'mock', voice: defaultVoice, sampleRate: defaultSampleRate }
      },
      async synthesizeStream({ text, voice, format = 'pcm', sampleRate, signal, onChunk }) {
        const t0 = Date.now()
        const sr = Number(sampleRate) || defaultSampleRate
        const contentType = contentTypeForFormat(format)
        const totalChunks = 3
        const chunkBytes = Math.max(1600, Math.floor((sr * 2) / 10)) // ~100ms PCM16 per chunk
        let firstByteMs = null
        let totalBytes = 0
        for (let i = 0; i < totalChunks; i++) {
          if (signal?.aborted) {
            throw Object.assign(new Error('客户端已取消语音合成'), { status: 499, code: 'CLIENT_ABORTED' })
          }
          const buf = Buffer.alloc(chunkBytes)
          // 写入温和 440Hz 正弦波以便真机或单测分辨非空 PCM16 帧
          const samples = chunkBytes / 2
          for (let s = 0; s < samples; s++) {
            const val = Math.round(Math.sin((2 * Math.PI * 440 * (i * samples + s)) / sr) * 2000)
            buf.writeInt16LE(val, s * 2)
          }
          if (firstByteMs === null) firstByteMs = Date.now() - t0
          totalBytes += buf.byteLength
          onChunk?.(buf, { contentType, sampleRate: sr })
        }
        return {
          backend: 'mock-tts',
          voice: voice || defaultVoice,
          sampleRate: sr,
          contentType,
          firstByteMs: firstByteMs ?? 0,
          totalBytes,
          textLength: String(text || '').length,
        }
      },
    }
  }

  if (backend === 'unconfigured' || !baseUrl) {
    return {
      id: 'unconfigured-tts',
      async health() {
        return { ready: false, backend: 'unconfigured', message: '未配置 PRISM_TTS_BACKEND / PRISM_TTS_UPSTREAM_URL' }
      },
      async synthesizeStream() {
        throw Object.assign(
          new Error('当前实例未配置流式 TTS 后端（请设置 PRISM_TTS_BACKEND=cosyvoice|openai-speech|mock 与 PRISM_TTS_UPSTREAM_URL）'),
          { status: 501, code: 'TTS_NOT_CONFIGURED' },
        )
      },
    }
  }

  return {
    id: `${backend}:${baseUrl}`,
    async health() {
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 2500)
        const probeUrl = backend === 'cosyvoice' ? `${baseUrl}/health` : `${baseUrl}/v1/models`
        const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {}
        const res = await fetch(probeUrl, { headers, signal: controller.signal })
        clearTimeout(timer)
        return { ready: res.ok, backend, upstreamUrl: baseUrl, sampleRate: defaultSampleRate }
      } catch (err) {
        return { ready: false, backend, upstreamUrl: baseUrl, sampleRate: defaultSampleRate, message: err?.message }
      }
    },

    async synthesizeStream({
      text,
      voice,
      speed = 1.0,
      format = 'pcm',
      sampleRate,
      model,
      timeoutMs = 30000,
      signal,
      onChunk,
    }) {
      const t0 = Date.now()
      const sr = Number(sampleRate) || defaultSampleRate
      const targetVoice = voice || defaultVoice
      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, timeoutMs)
      const combinedSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal

      try {
        let res
        if (backend === 'cosyvoice') {
          const headers = { 'Content-Type': 'application/json' }
          if (apiKey) headers.Authorization = `Bearer ${apiKey}`
          res = await fetch(`${baseUrl}/tts/stream`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              text,
              voice: targetVoice,
              speed: Number(speed) || 1.0,
              format,
              sample_rate: sr,
              stream: true,
            }),
            signal: combinedSignal,
          })
        } else {
          // openai-speech / http 兼容标准 OpenAI /v1/audio/speech 流式接口
          const headers = { 'Content-Type': 'application/json' }
          if (apiKey) headers.Authorization = `Bearer ${apiKey}`
          res = await fetch(`${baseUrl}/v1/audio/speech`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              model: model || defaultModel,
              input: text,
              voice: targetVoice,
              speed: Number(speed) || 1.0,
              response_format: format,
            }),
            signal: combinedSignal,
          })
        }

        if (!res.ok) {
          const errBody = await res.text().catch(() => '')
          throw Object.assign(new Error(errBody || `TTS 上游错误 (${res.status})`), {
            status: res.status >= 500 ? 502 : res.status,
            code: 'TTS_UPSTREAM_ERROR',
          })
        }
        if (!res.body) {
          throw Object.assign(new Error('TTS 上游未返回音频流'), { status: 502, code: 'TTS_UPSTREAM_ERROR' })
        }

        const contentType = res.headers.get('content-type') || contentTypeForFormat(format)
        const reader = res.body.getReader()
        let firstByteMs = null
        let totalBytes = 0
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          if (value && value.byteLength > 0) {
            if (firstByteMs === null) firstByteMs = Date.now() - t0
            totalBytes += value.byteLength
            onChunk?.(Buffer.from(value), { contentType, sampleRate: sr })
          }
        }
        return {
          backend,
          voice: targetVoice,
          sampleRate: sr,
          contentType,
          firstByteMs: firstByteMs ?? Date.now() - t0,
          totalBytes,
          textLength: String(text || '').length,
        }
      } catch (err) {
        if (err?.code) throw err
        if (signal?.aborted) {
          throw Object.assign(new Error('客户端已取消语音合成'), { status: 499, code: 'CLIENT_ABORTED' })
        }
        if (timedOut || err?.name === 'AbortError') {
          throw Object.assign(new Error(`TTS 流式上游超时 (${timeoutMs}ms)`), { status: 504, code: 'TTS_TIMEOUT' })
        }
        throw Object.assign(new Error(err?.message || '无法连接 TTS 上游服务'), {
          status: 502,
          code: 'TTS_UPSTREAM_ERROR',
        })
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
