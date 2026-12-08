#!/usr/bin/env node
/**
 * 一键验收已部署的 L1–L5 Prism Enterprise Stack（零外部依赖）：
 *   PRISM_GATEWAY_URL=http://127.0.0.1:8080 \
 *   PRISM_LIVE_URL=http://127.0.0.1:3001 \
 *   PRISM_API_KEY=<gateway-key> \
 *   PRISM_AUTH_JWT_SECRET=<jwt-secret> \
 *   node scripts/verify-enterprise-stack.mjs
 */
import crypto from 'node:crypto'
import { createPrismLiveClient } from '../sdk/prismLiveClient.mjs'

const gatewayUrl = String(process.env.PRISM_GATEWAY_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '')
const liveUrl = String(process.env.PRISM_LIVE_URL || 'http://127.0.0.1:3001').replace(/\/+$/, '')
const apiKey = String(process.env.PRISM_API_KEY || '').trim()
const jwtSecret = String(process.env.PRISM_AUTH_JWT_SECRET || '').trim()

function mintVerifyJwt(secret) {
  const now = Math.floor(Date.now() / 1000)
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const p = Buffer.from(
    JSON.stringify({
      sub: 'smoke_verifier',
      tenantId: 'enterprise',
      userId: 'smoke_verifier',
      roles: ['operator', 'approver', 'admin'],
      dataScopes: ['*'],
      iat: now,
      exp: now + 300,
    }),
  ).toString('base64url')
  const s = crypto.createHmac('sha256', secret).update(`${h}.${p}`, 'utf8').digest('base64url')
  return `${h}.${p}.${s}`
}

async function main() {
  const report = { ok: false, gatewayUrl, liveUrl, checks: {} }

  // 1. L1 Gateway health + FinOps + Audit + Flywheel
  const gwHealth = await fetch(`${gatewayUrl}/v1/health`).then((r) => r.json())
  if (!gwHealth.ok) throw new Error(`L1 /v1/health failed: ${JSON.stringify(gwHealth)}`)
  report.checks.l1Health = { version: gwHealth.version, asr: gwHealth.asr?.backend }

  const l1 = createPrismLiveClient({ baseUrl: gatewayUrl, apiKey })
  const finops = await l1.getFinOpsUsage()
  const l1Audit = await l1.verifyAuditChain()
  const l1Pub = await l1.getPublishedHotwords()
  if (!l1Audit.valid) throw new Error(`L1 audit chain broken at seq=${l1Audit.brokenAtSeq}`)
  report.checks.l1Governance = {
    finopsRequests: finops.totalRequests,
    auditEnabled: l1Audit.enabled,
    auditValid: l1Audit.valid,
    auditEntries: l1Audit.totalEntries,
    publishedHotwords: l1Pub.count,
  }

  // 2. L2-L5 Prism Live health + JWT whoami + Audit + Flywheel
  const liveHealth = await fetch(`${liveUrl}/api/health`).then((r) => r.json())
  if (!liveHealth.ok) throw new Error(`L2 /api/health failed: ${JSON.stringify(liveHealth)}`)
  report.checks.liveHealth = {
    service: liveHealth.service,
    inferenceConfigured: Boolean(liveHealth.inference?.enabled),
  }

  const liveHeaders = jwtSecret
    ? { Authorization: `Bearer ${mintVerifyJwt(jwtSecret)}` }
    : {}
  const whoami = await fetch(`${liveUrl}/api/auth/whoami`, { headers: liveHeaders }).then((r) => r.json())
  if (!whoami.ok) throw new Error(`/api/auth/whoami failed: ${JSON.stringify(whoami)}`)

  const liveAudit = await fetch(`${liveUrl}/api/audit/verify`, { headers: liveHeaders }).then((r) => r.json())
  if (!liveAudit.valid) throw new Error(`Live audit chain broken at seq=${liveAudit.brokenAtSeq}`)

  const liveFw = await fetch(`${liveUrl}/api/flywheel/stats`, { headers: liveHeaders }).then((r) => r.json())
  report.checks.liveGovernance = {
    authMode: whoami.authMode,
    principal: `${whoami.principal.tenantId}/${whoami.principal.userId}`,
    auditValid: liveAudit.valid,
    auditEntries: liveAudit.totalEntries,
    flywheelPublishedHotwords: liveFw.stats?.publishedHotwordCount ?? 0,
  }

  report.ok = true
  console.log(JSON.stringify(report, null, 2))
}

main().catch((err) => {
  console.error('[verify-enterprise-stack] FAILED:', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
