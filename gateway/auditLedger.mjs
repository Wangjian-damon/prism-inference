/**
 * L5 Audit & Compliance Hash-Chain Ledger for Prism Inference Gateway (zero external deps).
 * Follows the exact same canonical JSON + SHA-256 hash-chain schema as `prism-live`:
 *   entryHash = sha256(prevHash + '|' + canonicalJson(entryWithoutEntryHash))
 * Strict append-only JSONL (`0o600`), deep redaction of PII, credentials, and raw audio blobs.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const AUDIO_KEY_RE = /(audio|pcm|wav|base64|samples|waveform)/i
const SECRET_KEY_RE =
  /(password|passwd|secret|token|api_?key|authorization|id_?card|id_?num|cert_?no|identity|bank_?card|card_?no|cvv|credential|private_?key|verify_?code)/i
const BASE64_BLOB_RE = /^(?:data:audio\/[^;]+;base64,|[A-Za-z0-9+/=]{120,})$/

export function redactSensitiveText(text) {
  let out = String(text ?? '')
  out = out.replace(/\bsk-[a-zA-Z0-9_-]{16,}\b/g, '[REDACTED_KEY]')
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_KEY]')
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED_TOKEN]')
  out = out.replace(/\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi, 'Bearer [REDACTED]')
  out = out.replace(/(?<!\d)([1-9]\d{3})\d{10}(\d{3}[\dXx])(?!\d)/g, '$1**********$2')
  out = out.replace(/(?<!\d)((?:62|4\d|5[1-5])\d{2})\d{8,11}(\d{4})(?!\d)/g, '$1********$2')
  out = out.replace(/(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)/g, '$1****$2')
  return out
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
}

export function sanitizeAuditValue(value, keyHint = '', depth = 0) {
  if (keyHint && AUDIO_KEY_RE.test(keyHint)) {
    return '[REDACTED_AUDIO]'
  }
  if (keyHint && SECRET_KEY_RE.test(keyHint)) {
    return '[REDACTED_SECRET]'
  }
  if (value === null || value === undefined) return value
  if (typeof value === 'boolean' || typeof value === 'number') return value
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length >= 120 && BASE64_BLOB_RE.test(trimmed)) {
      return '[REDACTED_BLOB]'
    }
    return redactSensitiveText(value).slice(0, 400)
  }
  if (depth >= 6) return '[TRUNCATED]'
  if (Array.isArray(value)) {
    return value.slice(0, 30).map((item) => sanitizeAuditValue(item, '', depth + 1))
  }
  if (typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue
      out[k] = sanitizeAuditValue(v, k, depth + 1)
    }
    return out
  }
  return String(value).slice(0, 200)
}

export function computeEntryHash(prevHash, entryWithoutHash) {
  return crypto
    .createHash('sha256')
    .update(`${prevHash}|${canonicalJson(entryWithoutHash)}`, 'utf8')
    .digest('hex')
}

export function createAuditLedger({ filePath }) {
  const resolvedPath = path.resolve(filePath)
  let initialized = false
  let lastSeq = 0
  let lastHash = 'GENESIS'

  function ensureInitialized() {
    if (initialized) return
    initialized = true
    if (!fs.existsSync(resolvedPath)) {
      lastSeq = 0
      lastHash = 'GENESIS'
      return
    }
    const lines = fs
      .readFileSync(resolvedPath, 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
    if (lines.length === 0) {
      lastSeq = 0
      lastHash = 'GENESIS'
      return
    }
    try {
      const tail = JSON.parse(lines[lines.length - 1])
      lastSeq = typeof tail.seq === 'number' ? tail.seq : lines.length
      lastHash = typeof tail.entryHash === 'string' ? tail.entryHash : 'GENESIS'
    } catch {
      lastSeq = lines.length
      lastHash = 'CORRUPTED_TAIL'
    }
  }

  return {
    filePath: resolvedPath,

    append(input) {
      ensureInitialized()
      const seq = lastSeq + 1
      const prevHash = seq === 1 ? 'GENESIS' : lastHash
      const sanitizedDetail = sanitizeAuditValue(input.detail ?? {}, '', 0) || {}

      const base = {
        seq,
        ts: new Date().toISOString(),
        traceId: String(input.traceId || `tr_${crypto.randomBytes(4).toString('hex')}`).trim(),
        layer: input.layer || 'L1_inference',
        tenantId: String(input.tenantId || 'default'),
        userId: String(input.userId || 'gateway-client'),
        roles: Array.isArray(input.roles) ? [...input.roles] : ['service'],
        voiceVerified: Boolean(input.voiceVerified),
        ...(typeof input.voiceScore === 'number' ? { voiceScore: Number(input.voiceScore.toFixed(3)) } : {}),
        action: String(input.action || 'l1.request'),
        resource: redactSensitiveText(String(input.resource || '/')).slice(0, 160),
        decision: input.decision || 'recorded',
        detail: sanitizedDetail,
        prevHash,
      }

      const entryHash = computeEntryHash(prevHash, base)
      const fullEntry = { ...base, entryHash }

      fs.mkdirSync(path.dirname(resolvedPath), { recursive: true })
      const existed = fs.existsSync(resolvedPath)
      fs.appendFileSync(resolvedPath, `${JSON.stringify(fullEntry)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      })
      if (!existed) {
        fs.chmodSync(resolvedPath, 0o600)
      }

      lastSeq = seq
      lastHash = entryHash
      return fullEntry
    },

    query(filter = {}) {
      if (!fs.existsSync(resolvedPath)) return []
      const lines = fs
        .readFileSync(resolvedPath, 'utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)

      const out = []
      for (const line of lines) {
        let entry
        try {
          entry = JSON.parse(line)
        } catch {
          continue
        }
        if (filter.tenantId && entry.tenantId !== filter.tenantId) continue
        if (filter.traceId && entry.traceId !== filter.traceId) continue
        if (filter.action && entry.action !== filter.action && !entry.action.startsWith(filter.action)) {
          continue
        }
        out.push(entry)
      }

      const limit = Number.isFinite(filter.limit) && filter.limit > 0 ? Math.min(filter.limit, 500) : 200
      return out.length > limit ? out.slice(-limit) : out
    },

    verifyChain() {
      if (!fs.existsSync(resolvedPath)) {
        return { valid: true, totalEntries: 0, brokenAtSeq: null, headHash: 'GENESIS' }
      }
      const lines = fs
        .readFileSync(resolvedPath, 'utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)

      let expectedPrevHash = 'GENESIS'
      for (let i = 0; i < lines.length; i += 1) {
        const expectedSeq = i + 1
        let parsed
        try {
          parsed = JSON.parse(lines[i])
        } catch {
          return { valid: false, totalEntries: lines.length, brokenAtSeq: expectedSeq, reason: 'JSON_PARSE_ERROR' }
        }

        if (parsed.seq !== expectedSeq) {
          return { valid: false, totalEntries: lines.length, brokenAtSeq: expectedSeq, reason: 'SEQUENCE_GAP' }
        }
        if (parsed.prevHash !== expectedPrevHash) {
          return { valid: false, totalEntries: lines.length, brokenAtSeq: expectedSeq, reason: 'PREV_HASH_MISMATCH' }
        }

        const { entryHash, ...withoutHash } = parsed
        const recomputed = computeEntryHash(expectedPrevHash, withoutHash)
        if (entryHash !== recomputed) {
          return { valid: false, totalEntries: lines.length, brokenAtSeq: expectedSeq, reason: 'ENTRY_HASH_MISMATCH' }
        }
        expectedPrevHash = entryHash
      }

      return {
        valid: true,
        totalEntries: lines.length,
        brokenAtSeq: null,
        headHash: expectedPrevHash,
      }
    },
  }
}
