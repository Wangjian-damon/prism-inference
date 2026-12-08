/**
 * Bearer Token 鉴权中间件（恒定时间比对防时序攻击，支持多 Key 无停机轮换）。
 */
import crypto from 'node:crypto'

function timingSafeMatch(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8')
  const bufB = Buffer.from(String(b || ''), 'utf8')
  if (bufA.length !== bufB.length || bufA.length === 0) return false
  return crypto.timingSafeEqual(bufA, bufB)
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
  const keys = apiKeys.filter(Boolean)

  return function authenticate(req) {
    if (devOpenAuth && keys.length === 0) {
      return { ok: true, keyHint: 'dev-open' }
    }
    if (keys.length === 0) {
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
    for (let i = 0; i < keys.length; i++) {
      if (timingSafeMatch(token, keys[i])) {
        return { ok: true, keyHint: `key#${i + 1}` }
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
