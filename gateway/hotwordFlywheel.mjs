/**
 * L5 Eval & Hotword Self-Evolution Flywheel for Prism Inference Gateway (zero external deps).
 * - Collects redacted ASR correction signals & manual override feedback
 * - Clusters candidates by normalized term (hitCount, observedVariants, tenants, domains)
 * - Strictly blocks PII, credentials, API keys, and >=6-digit numeric strings from ever entering hotwords
 * - Enforces human-approval gate before hot-publishing into active ASR hotwords
 * - Persists state atomically with `0o600` when `statePath` is configured
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const SENSITIVE_TERM_PATTERNS = [
  /\bsk-[a-zA-Z0-9_-]{8,}/i,
  /\bAIza[0-9A-Za-z_-]{12,}/,
  /\bgh[pousr]_[A-Za-z0-9]{12,}/,
  /\bBearer\s+/i,
  /\d{6,}/, // Blocks phones, ID cards, bank cards, verification codes
  /(?:password|passwd|secret|apikey|api_key|token|private_key)/i,
]

function writeJsonAtomic0600(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(2).toString('hex')}`
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
  fs.chmodSync(tmpPath, 0o600)
  fs.renameSync(tmpPath, filePath)
}

export function validateHotwordTerm(rawTerm) {
  const clean = String(rawTerm ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[（(][^）)]*[）)]/g, '')
    .trim()
  if (clean.length < 2 || clean.length > 16) {
    return { ok: false, reason: 'TERM_LENGTH_INVALID' }
  }
  for (const re of SENSITIVE_TERM_PATTERNS) {
    if (re.test(clean)) {
      return { ok: false, reason: 'TERM_SENSITIVE_BLOCKED' }
    }
  }
  return { ok: true, term: clean }
}

export function createHotwordFlywheel({ statePath = '', maxCandidates = 500, maxPublished = 64 } = {}) {
  const resolvedPath = statePath ? path.resolve(statePath) : ''
  /** @type {Map<string, any>} */
  const candidatesById = new Map()
  /** @type {Map<string, string>} */
  const idByKey = new Map()

  function loadFromDisk() {
    if (!resolvedPath || !fs.existsSync(resolvedPath)) return
    try {
      const parsed = JSON.parse(fs.readFileSync(resolvedPath, 'utf8'))
      if (parsed && parsed.version === 1 && Array.isArray(parsed.candidates)) {
        for (const c of parsed.candidates) {
          if (c && c.id && c.canonicalKey) {
            candidatesById.set(c.id, c)
            idByKey.set(c.canonicalKey, c.id)
          }
        }
      }
    } catch {
      // Ignore corrupt flywheel file on boot
    }
  }

  function persistToDisk() {
    if (!resolvedPath) return
    writeJsonAtomic0600(resolvedPath, {
      version: 1,
      updatedAt: new Date().toISOString(),
      candidates: Array.from(candidatesById.values()),
    })
  }

  loadFromDisk()

  return {
    statePath: resolvedPath || null,

    recordSignal({ term, variant = '', domain = 'general', tenantId = 'default', source = 'signal' } = {}) {
      const check = validateHotwordTerm(term)
      if (!check.ok) {
        return { accepted: false, reason: check.reason }
      }
      const cleanTerm = check.term
      const key = cleanTerm.toLowerCase()
      const cleanVariant = (() => {
        const vCheck = validateHotwordTerm(variant)
        return vCheck.ok && vCheck.term !== cleanTerm ? vCheck.term : ''
      })()

      const existingId = idByKey.get(key)
      const nowIso = new Date().toISOString()

      if (existingId) {
        const existing = candidatesById.get(existingId)
        if (existing.status === 'rejected') {
          return { accepted: false, reason: 'CANDIDATE_REJECTED', candidate: structuredClone(existing) }
        }
        existing.hitCount += 1
        existing.updatedAt = nowIso
        if (cleanVariant && !existing.observedVariants.includes(cleanVariant) && existing.observedVariants.length < 16) {
          existing.observedVariants.push(cleanVariant)
        }
        if (domain && !existing.domains.includes(domain)) existing.domains.push(domain)
        if (tenantId && !existing.tenants.includes(tenantId)) existing.tenants.push(tenantId)
        persistToDisk()
        return { accepted: true, candidate: structuredClone(existing) }
      }

      if (candidatesById.size >= maxCandidates) {
        return { accepted: false, reason: 'CANDIDATE_POOL_FULL' }
      }

      const id = `hw_${crypto.randomBytes(4).toString('hex')}`
      const entry = {
        id,
        canonicalKey: key,
        term: cleanTerm,
        observedVariants: cleanVariant ? [cleanVariant] : [],
        domains: [String(domain || 'general')],
        tenants: [String(tenantId || 'default')],
        source: String(source || 'signal'),
        hitCount: 1,
        status: 'candidate',
        createdAt: nowIso,
        updatedAt: nowIso,
      }
      candidatesById.set(id, entry)
      idByKey.set(key, id)
      persistToDisk()
      return { accepted: true, candidate: structuredClone(entry) }
    },

    listCandidates({ status = '', domain = '' } = {}) {
      let list = Array.from(candidatesById.values())
      if (status) list = list.filter((c) => c.status === status)
      if (domain) list = list.filter((c) => c.domains.includes(domain))
      list.sort((a, b) => b.hitCount - a.hitCount || b.updatedAt.localeCompare(a.updatedAt))
      return list.map((c) => structuredClone(c))
    },

    approveCandidate(id, { reviewer = 'operator' } = {}) {
      const entry = candidatesById.get(id)
      if (!entry) {
        throw Object.assign(new Error(`未找到热词候选 ${id}`), { status: 404, code: 'CANDIDATE_NOT_FOUND' })
      }
      entry.status = 'approved'
      entry.reviewedBy = String(reviewer || 'operator')
      entry.reviewedAt = new Date().toISOString()
      entry.updatedAt = entry.reviewedAt
      delete entry.rejectReason
      persistToDisk()
      return structuredClone(entry)
    },

    rejectCandidate(id, { reviewer = 'operator', reason = '人工驳回' } = {}) {
      const entry = candidatesById.get(id)
      if (!entry) {
        throw Object.assign(new Error(`未找到热词候选 ${id}`), { status: 404, code: 'CANDIDATE_NOT_FOUND' })
      }
      entry.status = 'rejected'
      entry.reviewedBy = String(reviewer || 'operator')
      entry.reviewedAt = new Date().toISOString()
      entry.rejectReason = String(reason || '人工驳回').slice(0, 120)
      entry.updatedAt = entry.reviewedAt
      persistToDisk()
      return structuredClone(entry)
    },

    getPublishedHotwords(domain = '') {
      const approved = Array.from(candidatesById.values())
        .filter((c) => c.status === 'approved' && (!domain || c.domains.includes(domain)))
        .sort((a, b) => b.hitCount - a.hitCount)
        .slice(0, maxPublished)
      return approved.map((c) => c.term)
    },
  }
}
