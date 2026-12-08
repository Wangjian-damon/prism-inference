/**
 * form-schema 无缝接入适配器（Drop-in External Provider SPI Client）：
 * 3 行代码将私有推理网关 `prism-inference` 接入 `form-schema` 的 `providers.speech` 与 `providers.ocr`。
 *
 * 使用示例：
 * ```js
 * import { createPrismSpeechProvider } from '../prism-inference/sdk/formSchemaSpiClient.mjs'
 * const speech = createPrismSpeechProvider({
 *   baseUrl: 'https://inference.your-domain.com',
 *   apiKey: process.env.PRISM_API_KEY,
 *   schema: currentFormSchema, // 自动抽取表单选项作为动态热词！
 * })
 * // 直接传给 mountCognitiveIntake / createIntakeController 的 `providers: { speech }`
 * ```
 */
import { extractHotwordsFromFormSchema } from '../gateway/hotwords.mjs'

function inferMimeTypeFromAudio(audioBase64, explicitMimeType) {
  const direct = String(explicitMimeType || '').trim()
  if (direct) return direct
  const raw = String(audioBase64 || '').trim()
  const match = raw.match(/^data:([^;,]+)[;,]/i)
  return match ? match[1].trim().toLowerCase() : 'audio/webm'
}

function resolveDefaultFetch() {
  if (typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function') {
    return (url, init) => globalThis.fetch(url, init)
  }
  const wxObj = typeof globalThis !== 'undefined' ? globalThis.wx : null
  if (wxObj && typeof wxObj.request === 'function') {
    return (url, init) =>
      new Promise((resolve, reject) => {
        const task = wxObj.request({
          url,
          method: init?.method || 'POST',
          header: init?.headers || {},
          data: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body,
          dataType: 'json',
          success(res) {
            const status = Number(res?.statusCode) || 200
            resolve({
              ok: status >= 200 && status < 300,
              status,
              async json() {
                return res?.data ?? {}
              },
            })
          },
          fail(err) {
            reject(new Error(err?.errMsg || '微信小程序网络请求失败'))
          },
        })
        if (init?.signal && task && typeof task.abort === 'function') {
          init.signal.addEventListener?.('abort', () => task.abort(), { once: true })
        }
      })
  }
  throw new Error('当前运行环境缺少 fetch 或 wx.request，请通过 fetchImpl 传入 HTTP 客户端')
}

export function createPrismSpeechProvider({
  baseUrl,
  apiKey = '',
  schema = null,
  hotwords = [],
  fetchImpl = null,
} = {}) {
  const endpoint = String(baseUrl || '').replace(/\/+$/, '')
  if (!endpoint) throw new Error('createPrismSpeechProvider requires `baseUrl`.')
  const doFetch = fetchImpl || resolveDefaultFetch()

  let activeHotwords = [
    ...(schema ? extractHotwordsFromFormSchema(schema) : []),
    ...(Array.isArray(hotwords) ? hotwords : []),
  ]

  return {
    id: 'prism-inference:speech',
    displayName: 'Prism 私有高精度语音（表单热词增强）',

    /** 动态切换当前表单时同步更新声学热词表 */
    setFormSchema(nextSchema, extraHotwords = []) {
      activeHotwords = extractHotwordsFromFormSchema(nextSchema, extraHotwords)
      return activeHotwords
    },

    async transcribe(input, signal) {
      const headers = { 'Content-Type': 'application/json' }
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`
      const res = await doFetch(`${endpoint}/v1/asr/transcribe`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          audioBase64: input.audioBase64,
          mimeType: inferMimeTypeFromAudio(input.audioBase64, input.mimeType),
          partial: Boolean(input.partial),
          language: input.language || 'zh',
          hotwords: activeHotwords,
          ...(input.mockText !== undefined ? { mockText: input.mockText } : {}),
        }),
        signal,
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || data?.ok === false) {
        throw new Error(data?.error || `Prism 语音服务调用失败 (${res.status})`)
      }
      return {
        text: String(data.text || ''),
        rawText: typeof data.rawText === 'string' ? data.rawText : undefined,
        corrections: Array.isArray(data.corrections) ? data.corrections : [],
        isFinal: data.isFinal !== false,
        ...(data.busy ? { busy: true } : {}),
        elapsedMs: data.elapsedMs,
        durationSec: data.durationSec,
      }
    },
  }
}

export function createPrismOcrProvider({ baseUrl, apiKey = '', fetchImpl = null } = {}) {
  const endpoint = String(baseUrl || '').replace(/\/+$/, '')
  if (!endpoint) throw new Error('createPrismOcrProvider requires `baseUrl`.')
  const doFetch = fetchImpl || resolveDefaultFetch()

  return {
    id: 'prism-inference:ocr',
    displayName: 'Prism 私有证件识别',
    async recognize(input, signal) {
      const headers = { 'Content-Type': 'application/json' }
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`
      const res = await doFetch(`${endpoint}/v1/ocr/recognize`, {
        method: 'POST',
        headers,
        body: JSON.stringify(input),
        signal,
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || data?.ok === false) {
        throw new Error(data?.error || `Prism OCR 服务调用失败 (${res.status})`)
      }
      return data
    },
  }
}

export function createPrismStructuredExtractor({ baseUrl, apiKey = '', model = '', fetchImpl = null } = {}) {
  const endpoint = String(baseUrl || '').replace(/\/+$/, '')
  if (!endpoint) throw new Error('createPrismStructuredExtractor requires `baseUrl`.')
  const doFetch = fetchImpl || resolveDefaultFetch()

  return {
    id: 'prism-inference:llm',
    async extract({ systemPrompt = '', userPrompt, model: modelOverride, imagesBase64 }, signal) {
      const headers = { 'Content-Type': 'application/json' }
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`
      const res = await doFetch(`${endpoint}/v1/extract/structured`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          systemPrompt,
          userPrompt,
          ...(modelOverride || model ? { model: modelOverride || model } : {}),
          ...(Array.isArray(imagesBase64) ? { imagesBase64 } : {}),
        }),
        signal,
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || data?.ok === false) {
        throw new Error(data?.error || `Prism 结构化抽取调用失败 (${res.status})`)
      }
      return data
    },
  }
}
