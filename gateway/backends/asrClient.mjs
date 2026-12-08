/**
 * 统一语音识别后端适配层（三处通吃）：
 * 1. `http`：连接 Linux NVIDIA GPU / Cloud Run L4 上的 Python FunASR 微服务（支持 SeACo 动态热词偏置）；
 * 2. `mlx-local`：连接当前 Apple Silicon Mac 本机 Qwen3-ASR 离线推理脚本（只读不写外部仓库）；
 * 3. `mock`：用于单元测试与无卡冷启校验（支持透传模拟转写文本）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'

/**
 * MP4/M4A（常见于 iOS Safari / 手机录音）的 moov 元数据往往位于文件末尾，无法被 `ffmpeg -i pipe:0` 直接解复用。
 * 在进入 mlx-local 管道前通过临时文件转为可流式读取的 16kHz 单声道 WAV，转完即删（不落盘留存音频）。
 */
function normalizeSeekableContainerForPipe(cleanB64, mimeType = '') {
  const mt = String(mimeType || '').toLowerCase()
  const rawBuf = Buffer.from(cleanB64, 'base64')
  const looksLikeMp4 =
    mt.includes('mp4') ||
    mt.includes('m4a') ||
    mt.includes('quicktime') ||
    (rawBuf.length >= 12 && rawBuf.subarray(4, 8).toString('ascii') === 'ftyp')
  if (!looksLikeMp4) return cleanB64

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-mlx-norm-'))
  try {
    const src = path.join(tmpDir, 'in.m4a')
    const dst = path.join(tmpDir, 'out.wav')
    fs.writeFileSync(src, rawBuf)
    execFileSync(
      'ffmpeg',
      ['-y', '-loglevel', 'error', '-i', src, '-ac', '1', '-ar', '16000', '-sample_fmt', 's16', '-f', 'wav', dst],
      { timeout: 15000, stdio: 'pipe' },
    )
    return fs.readFileSync(dst).toString('base64')
  } catch {
    // 若系统未安装 ffmpeg 或非有效容器，回退原样透传给上游处理
    return cleanB64
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

function createMlxLocalWorker({ pythonPath, scriptPath, model }) {
  let worker = null
  let inFlight = null
  const waitQueue = []
  let buffer = ''

  const hasConfiguredPaths = () => Boolean(pythonPath && scriptPath)
  const available = () =>
    hasConfiguredPaths() &&
    fs.existsSync(scriptPath) &&
    (!pythonPath.includes(path.sep) || fs.existsSync(pythonPath))

  function resetWorker() {
    const old = worker
    worker = null
    buffer = ''
    if (old) {
      try {
        old.kill('SIGKILL')
      } catch {}
    }
  }

  function finishInFlight(err, value) {
    const cur = inFlight
    if (!cur) return
    inFlight = null
    clearTimeout(cur.timer)
    if (cur.cleanupSignal) cur.cleanupSignal()
    if (err) cur.reject(err)
    else cur.resolve(value)
    pumpNext()
  }

  function ensureWorker() {
    if (worker) return worker
    const child = spawn(pythonPath, [scriptPath, '--worker'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1' },
    })
    worker = child
    buffer = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      if (worker !== child) return
      buffer += chunk
      let nl = buffer.indexOf('\n')
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (line && inFlight) {
          try {
            const parsed = JSON.parse(line)
            if (parsed.error) {
              finishInFlight(new Error(String(parsed.error)))
            } else if (parsed.ok === true || typeof parsed.text === 'string') {
              finishInFlight(null, {
                ...parsed,
                text: String(parsed.text || ''),
                durationSec: parsed.durationSec ?? parsed.duration ?? 0,
                backend: `mlx-local:${model}`,
              })
            } else {
              finishInFlight(new Error('MLX ASR 响应缺少有效 text 字段'))
            }
          } catch {
            finishInFlight(new Error('MLX ASR 返回非 JSON 输出'))
          }
        }
        nl = buffer.indexOf('\n')
      }
    })
    child.on('exit', () => {
      if (worker !== child) return
      worker = null
      buffer = ''
      if (inFlight) {
        finishInFlight(new Error('MLX ASR 进程异常退出'))
      }
    })
    return child
  }

  function pumpNext() {
    if (inFlight || waitQueue.length === 0) return
    const next = waitQueue.shift()
    if (next.aborted) {
      pumpNext()
      return
    }
    inFlight = next
    let child
    try {
      child = ensureWorker()
    } catch (err) {
      finishInFlight(err)
      return
    }

    next.timer = setTimeout(() => {
      if (inFlight !== next) return
      resetWorker()
      finishInFlight(Object.assign(new Error('MLX ASR 超时'), { status: 504, code: 'ASR_TIMEOUT' }))
    }, next.timeoutMs)

    try {
      child.stdin.write(JSON.stringify({ audio: next.cleanB64, model }) + '\n')
    } catch (err) {
      resetWorker()
      finishInFlight(err)
    }
  }

  return {
    id: `mlx-local:${model}`,
    async health() {
      const ok = available()
      const message = ok
        ? 'Apple Silicon MLX 离线语音就绪'
        : hasConfiguredPaths()
          ? `未检测到本机 MLX 环境：${scriptPath}`
          : '未配置 PRISM_MLX_PYTHON / PRISM_MLX_SCRIPT'
      return {
        ready: ok,
        backend: 'mlx-local',
        model,
        hotwordBiasing: 'postprocess-only',
        message,
      }
    },
    async transcribe({ audioBase64, mimeType, timeoutMs = 45000, signal }) {
      if (!available()) {
        throw Object.assign(new Error('本机 MLX ASR 环境未配置或未安装'), { status: 503, code: 'ASR_UNAVAILABLE' })
      }
      if (signal?.aborted) {
        throw Object.assign(new Error('客户端已取消请求'), { status: 499, code: 'CLIENT_ABORTED' })
      }
      const rawCleanB64 = String(audioBase64 || '').replace(/^data:[^,]+,/, '').trim()
      const cleanB64 = normalizeSeekableContainerForPipe(rawCleanB64, mimeType)
      return new Promise((resolve, reject) => {
        const entry = {
          cleanB64,
          timeoutMs,
          resolve,
          reject,
          timer: null,
          aborted: false,
          cleanupSignal: null,
        }
        if (signal) {
          const onAbort = () => {
            entry.aborted = true
            const abortErr = Object.assign(new Error('客户端已取消请求'), { status: 499, code: 'CLIENT_ABORTED' })
            if (inFlight === entry) {
              resetWorker()
              finishInFlight(abortErr)
            } else {
              const idx = waitQueue.indexOf(entry)
              if (idx >= 0) waitQueue.splice(idx, 1)
              reject(abortErr)
            }
          }
          signal.addEventListener('abort', onAbort, { once: true })
          entry.cleanupSignal = () => signal.removeEventListener('abort', onAbort)
        }
        waitQueue.push(entry)
        pumpNext()
      })
    },
    close() {
      resetWorker()
      while (waitQueue.length > 0) {
        const cur = waitQueue.shift()
        if (cur.cleanupSignal) cur.cleanupSignal()
        cur.reject(new Error('MLX ASR 已关闭'))
      }
      if (inFlight) {
        finishInFlight(new Error('MLX ASR 已关闭'))
      }
    },
  }
}

export function createAsrBackendClient(asrConfig) {
  const mode = asrConfig.backend

  if (mode === 'mock') {
    return {
      id: 'mock-asr',
      async health() {
        return { ready: true, backend: 'mock', model: 'mock-v1', hotwordBiasing: 'native+postprocess' }
      },
      async transcribe({ audioBase64, mockText, hotwords }) {
        const clean = String(audioBase64 || '').replace(/^data:[^,]+,/, '').trim()
        const text = mockText !== undefined ? String(mockText) : Buffer.from(clean, 'base64').toString('utf8') || '测试语音转写'
        return {
          text,
          durationSec: 1.2,
          backend: 'mock',
          hotwordsApplied: Array.isArray(hotwords) ? hotwords.length : 0,
        }
      },
      close() {},
    }
  }

  if (mode === 'mlx-local') {
    return createMlxLocalWorker({
      pythonPath: asrConfig.mlxPython,
      scriptPath: asrConfig.mlxScript,
      model: asrConfig.mlxModel,
    })
  }

  // 默认：http 模式，直连独立 Python FunASR GPU 微服务（Linux CUDA / Cloud Run L4）
  const baseUrl = asrConfig.upstreamUrl
  return {
    id: `http-funasr:${baseUrl}`,
    async health() {
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 3000)
        const res = await fetch(`${baseUrl}/internal/health`, { signal: controller.signal })
        clearTimeout(timer)
        if (!res.ok) return { ready: false, backend: 'http', upstreamUrl: baseUrl, status: res.status }
        const data = await res.json()
        return { ready: Boolean(data.ready), backend: 'http', upstreamUrl: baseUrl, ...data }
      } catch (err) {
        return {
          ready: false,
          backend: 'http',
          upstreamUrl: baseUrl,
          message: err?.message || '无法连接 Python ASR 推理服务',
        }
      }
    },
    async transcribe({ audioBase64, mimeType, language, partial, hotwords, timeoutMs = 45000, signal }) {
      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, timeoutMs)
      const combinedSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
      try {
        const res = await fetch(`${baseUrl}/internal/transcribe`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            audioBase64,
            mimeType: mimeType || 'audio/webm',
            language: language || 'zh',
            partial: Boolean(partial),
            hotwords: Array.isArray(hotwords) ? hotwords : [],
          }),
          signal: combinedSignal,
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok || data?.ok === false) {
          throw Object.assign(new Error(data?.error || `上游 ASR 错误 (${res.status})`), {
            status: res.status >= 500 ? 502 : res.status,
            code: 'ASR_UPSTREAM_ERROR',
          })
        }
        return data
      } catch (err) {
        if (err?.code) throw err
        if (signal?.aborted) {
          throw Object.assign(new Error('客户端已取消请求'), { status: 499, code: 'CLIENT_ABORTED' })
        }
        if (timedOut || err?.name === 'AbortError') {
          throw Object.assign(new Error(`上游 ASR 超时 (${timeoutMs}ms)`), { status: 504, code: 'ASR_TIMEOUT' })
        }
        throw Object.assign(new Error(err?.message || '无法连接上游 ASR 服务'), {
          status: 502,
          code: 'ASR_UPSTREAM_UNREACHABLE',
        })
      } finally {
        clearTimeout(timer)
      }
    },
    close() {},
  }
}
