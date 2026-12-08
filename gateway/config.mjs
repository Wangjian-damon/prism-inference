/**
 * 统一推理网关配置解析器（零外部依赖，兼容 Docker / Cloud Run / 本机 .env）。
 */
import fs from 'node:fs'
import path from 'node:path'

function loadDotEnvIfPresent(cwd = process.cwd()) {
  const envFile = path.join(cwd, '.env')
  if (!fs.existsSync(envFile)) return
  try {
    const lines = fs.readFileSync(envFile, 'utf8').split(/\r?\n/)
    for (const raw of lines) {
      const line = raw.trim()
      if (!line || line.startsWith('#')) continue
      const eq = line.indexOf('=')
      if (eq <= 0) continue
      const key = line.slice(0, eq).trim()
      let val = line.slice(eq + 1).trim()
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1)
      }
      if (process.env[key] === undefined) {
        process.env[key] = val
      }
    }
  } catch {
    // 忽略不可读的 .env
  }
}

function posInt(raw, fallback, min = 1, max = 600000) {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.floor(n)))
}

function parseTenantPoliciesJson(raw) {
  const text = String(raw || '').trim()
  if (!text) return {}
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    throw new Error(`Invalid PRISM_TENANT_POLICIES_JSON: ${err?.message || 'malformed JSON'}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid PRISM_TENANT_POLICIES_JSON: expected a JSON object keyed by tenantId')
  }
  return parsed
}

export function loadConfig(envOverride = null) {
  if (!envOverride) loadDotEnvIfPresent()
  const env = envOverride || process.env

  const apiKeys = String(env.PRISM_API_KEYS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

  return {
    host: env.HOST || '0.0.0.0',
    port: posInt(env.PORT, 8080, 0, 65535),
    apiKeys,
    devOpenAuth: env.PRISM_DEV_OPEN_AUTH === '1' || env.PRISM_DEV_OPEN_AUTH === 'true',
    corsOrigin: env.PRISM_CORS_ORIGIN || '*',
    maxBodyBytes: posInt(env.PRISM_MAX_BODY_BYTES, 16 * 1024 * 1024, 64 * 1024, 64 * 1024 * 1024),
    rateLimitPerMin: posInt(env.PRISM_RATE_LIMIT_PER_MIN, 120, 0, 100000),
    auditLedgerPath: String(env.PRISM_AUDIT_LEDGER_PATH || '').trim(),
    flywheelStatePath: String(env.PRISM_FLYWHEEL_STATE_PATH || '').trim(),

    asr: {
      backend: (env.PRISM_ASR_BACKEND || 'http').trim().toLowerCase(),
      upstreamUrl: String(env.PRISM_ASR_UPSTREAM_URL || 'http://127.0.0.1:8081').replace(/\/+$/, ''),
      maxConcurrency: posInt(env.PRISM_ASR_MAX_CONCURRENCY, 2, 1, 64),
      maxQueue: posInt(env.PRISM_ASR_MAX_QUEUE, 24, 0, 1000),
      timeoutMs: posInt(env.PRISM_ASR_TIMEOUT_MS, 45000, 1000, 300000),
      mlxPython: env.PRISM_MLX_PYTHON || '',
      mlxScript: env.PRISM_MLX_SCRIPT || '',
      mlxModel: env.PRISM_MLX_MODEL || '0.6b',
    },

    llm: {
      upstreamUrl: String(env.PRISM_LLM_UPSTREAM_URL || 'http://127.0.0.1:11434').replace(/\/+$/, ''),
      apiStyle: (env.PRISM_LLM_API_STYLE || 'ollama').trim().toLowerCase(),
      model: env.PRISM_LLM_MODEL || 'qwen3:4b-instruct-2507-q4_K_M',
      apiKey: env.PRISM_LLM_UPSTREAM_KEY || '',
      maxConcurrency: posInt(env.PRISM_LLM_MAX_CONCURRENCY, 4, 1, 128),
      maxQueue: posInt(env.PRISM_LLM_MAX_QUEUE, 32, 0, 1000),
      timeoutMs: posInt(env.PRISM_LLM_TIMEOUT_MS, 60000, 1000, 300000),
    },

    llmReasoning: env.PRISM_LLM_REASONING_UPSTREAM_URL
      ? {
          upstreamUrl: String(env.PRISM_LLM_REASONING_UPSTREAM_URL).replace(/\/+$/, ''),
          apiStyle: (env.PRISM_LLM_REASONING_API_STYLE || 'openai').trim().toLowerCase(),
          model: env.PRISM_LLM_REASONING_MODEL || 'deepseek-reasoner',
          apiKey: env.PRISM_LLM_REASONING_KEY || env.PRISM_LLM_UPSTREAM_KEY || '',
          timeoutMs: posInt(env.PRISM_LLM_REASONING_TIMEOUT_MS, 90000, 1000, 300000),
        }
      : null,

    finops: {
      tenantPolicies: parseTenantPoliciesJson(env.PRISM_TENANT_POLICIES_JSON),
      circuitBreakerThreshold: posInt(env.PRISM_LLM_CIRCUIT_THRESHOLD, 3, 1, 20),
      circuitOpenWindowMs: posInt(env.PRISM_LLM_CIRCUIT_OPEN_MS, 30000, 1000, 600000),
    },

    ocr: {
      upstreamUrl: String(env.PRISM_OCR_UPSTREAM_URL || '').replace(/\/+$/, ''),
      timeoutMs: posInt(env.PRISM_OCR_TIMEOUT_MS, 30000, 1000, 180000),
    },

    tts: {
      backend: (env.PRISM_TTS_BACKEND || 'unconfigured').trim().toLowerCase(),
      upstreamUrl: String(env.PRISM_TTS_UPSTREAM_URL || '').replace(/\/+$/, ''),
      apiKey: env.PRISM_TTS_UPSTREAM_KEY || '',
      model: env.PRISM_TTS_MODEL || 'cosyvoice-2',
      defaultVoice: env.PRISM_TTS_VOICE || '中文女',
      sampleRate: posInt(env.PRISM_TTS_SAMPLE_RATE, 24000, 8000, 48000),
      maxConcurrency: posInt(env.PRISM_TTS_MAX_CONCURRENCY, 2, 1, 32),
      maxQueue: posInt(env.PRISM_TTS_MAX_QUEUE, 16, 0, 500),
      timeoutMs: posInt(env.PRISM_TTS_TIMEOUT_MS, 30000, 1000, 180000),
    },
  }
}
