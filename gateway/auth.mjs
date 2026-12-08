/**
 * Bearer Token 鉴权中间件（恒定时间比对防时序攻击，支持多 Key 无停机轮换与 `tenantId:apiKey` 租户归属）。
 */
import crypto from 'node:crypto'

const TENANT_PREFIX_RE = /^[a-zA-Z0-9_-]{1,48}$/

function timingSafeMatch(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8')
  const bufB = Buffer.from(String(b || ''), 'utf8')
  if (bufA.length !== bufB.length || bufA.length === 0) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

function parseKeyEntry(raw, idx) {
  const str = String(raw || '').trim()
  const colon = str.indexOf(':')
  if (colon > 0 && colon < str.length - 1) {
    const maybeTenant = str.slice(0, colon).trim()
    const maybeSecret = str.slice(colon + 1).trim()
    if (TENANT_PREFIX_RE.test(maybeTenant) && maybeSecret.length > 0) {
      return { tenantId: maybeTenant, keyHint: `${maybeTenant}#${idx + 1}`, secret: maybeSecret }
    }
  }
  const fallbackId = `key#${idx + 1}`
  return { tenantId: fallbackId, keyHint: fallbackId, secret: str }
}

export function extractBearerToken(req) {
  const auth = String(req.headers?.authorization || '').trim()
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim()
  }
  const alt = String(req.headers?.['x-api-key'] || '').trim()
  return alt
}

export function createAuthenticator({ apiKeys = [], devOpenAuth = false }) {
  const entries = apiKeys
    .map((k) => String(k || '').trim())
    .filter(Boolean)
    .map((raw, idx) => parseKeyEntry(raw, idx))

  return function authenticate(req) {
    if (devOpenAuth && entries.length === 0) {
      return { ok: true, keyHint: 'dev-open', tenantId: 'dev-open' }
    }
    if (entries.length === 0) {
      return {
        ok: false,
        status: 503,
        code: 'AUTH_NOT_CONFIGURED',
        message: '服务端未配置 PRISM_API_KEYS（开发联调请设置 PRISM_DEV_OPEN_AUTH=1）',
      }
    }
    const token = extractBearerToken(req)
    if (!token) {
      return {
        ok: false,
        status: 401,
        code: 'UNAUTHORIZED',
        message: '缺少鉴权凭据：请在请求头提供 Authorization: Bearer <API_KEY>',
      }
    }
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      if (timingSafeMatch(token, entry.secret)) {
        return { ok: true, keyHint: entry.keyHint, tenantId: entry.tenantId }
      }
    }
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      message: 'API Key 无效或已失效',
    }
  }
}
