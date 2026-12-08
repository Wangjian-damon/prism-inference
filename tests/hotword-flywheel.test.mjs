import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHotwordFlywheel } from '../gateway/hotwordFlywheel.mjs'
import { loadConfig } from '../gateway/config.mjs'
import { createPrismGateway } from '../gateway/server.mjs'

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'prism-flywheel-'))
}

async function startServer(gateway) {
  await new Promise((resolve) => gateway.server.listen(0, '127.0.0.1', resolve))
  const { port } = gateway.server.address()
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        gateway.server.closeAllConnections?.()
        gateway.server.close(resolve)
      }),
  }
}

test('L1 HotwordFlywheel 聚类候选热词、硬拦截 PII/密钥、审核前绝不生效、审核通过即热发布并支持 0o600 持久化', () => {
  const dir = makeTmpDir()
  try {
    const statePath = path.join(dir, 'flywheel.json')
    const fw = createHotwordFlywheel({ statePath })

    // 1. Sensitive terms must be strictly rejected before entering candidate pool
    assert.equal(fw.recordSignal({ term: '13800138000', variant: '13800138000' }).accepted, false)
    assert.equal(fw.recordSignal({ term: 'sk-1234567890abcdefghij' }).accepted, false)
    assert.equal(fw.recordSignal({ term: '11010519491231002X' }).accepted, false)
    assert.equal(fw.listCandidates().length, 0)

    // 2. Cluster recurring domain term across two variants
    const r1 = fw.recordSignal({ term: '星辰智造', variant: '星尘制造', domain: 'finance', tenantId: 'corp_a' })
    const r2 = fw.recordSignal({ term: '星辰智造', variant: '新晨智造', domain: 'finance', tenantId: 'corp_a' })
    assert.equal(r1.accepted, true)
    assert.equal(r2.candidate.hitCount, 2)
    assert.deepEqual(r2.candidate.observedVariants.sort(), ['星尘制造', '新晨智造'].sort())

    // Candidate is NOT active before human approval
    assert.deepEqual(fw.getPublishedHotwords(), [])

    // 3. Human approves candidate -> immediately active + persisted with 0o600
    const approved = fw.approveCandidate(r1.candidate.id, { reviewer: 'alice' })
    assert.equal(approved.status, 'approved')
    assert.deepEqual(fw.getPublishedHotwords(), ['星辰智造'])
    assert.equal(fs.statSync(statePath).mode & 0o777, 0o600)

    // 4. Reload from disk preserves approved state
    const fwReloaded = createHotwordFlywheel({ statePath })
    assert.deepEqual(fwReloaded.getPublishedHotwords(), ['星辰智造'])

    // 5. Rejected candidate is suppressed and will not be re-proposed
    const bad = fwReloaded.recordSignal({ term: '测试误报词', variant: '误报' })
    fwReloaded.rejectCandidate(bad.candidate.id, { reviewer: 'alice', reason: '噪音词' })
    const retry = fwReloaded.recordSignal({ term: '测试误报词', variant: '误报2' })
    assert.equal(retry.accepted, false)
    assert.equal(retry.reason, 'CANDIDATE_REJECTED')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Gateway 端到端飞轮：上报漏识词 -> 审核热发布 -> 后续 /v1/asr/transcribe 零重启自动纠偏并写入 L1 审计账本', async () => {
  const dir = makeTmpDir()
  const statePath = path.join(dir, 'flywheel.json')
  const ledgerPath = path.join(dir, 'l1-ledger.jsonl')
  const config = loadConfig({
    PORT: '0',
    PRISM_API_KEYS: 'finance:fin-key',
    PRISM_ASR_BACKEND: 'mock',
    PRISM_LLM_API_STYLE: 'mock',
    PRISM_TTS_BACKEND: 'mock',
    PRISM_FLYWHEEL_STATE_PATH: statePath,
    PRISM_AUDIT_LEDGER_PATH: ledgerPath,
  })
  const gateway = createPrismGateway(config, { logger: () => {} })
  const { baseUrl, close } = await startServer(gateway)
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer fin-key' }

  try {
    // 1. Before hot-publish: ASR without caller hotwords does NOT correct "按街坊" -> "按揭房"
    const beforeAsr = await fetch(`${baseUrl}/v1/asr/transcribe`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mockText: '客户申请按街坊抵押' }),
    }).then((r) => r.json())
    assert.equal(beforeAsr.text, '客户申请按街坊抵押')

    // 2. Report correction signal to flywheel -> creates candidate (still inactive!)
    const sigRes = await fetch(`${baseUrl}/v1/flywheel/signals`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ term: '按揭房', variant: '按街坊', domain: 'credit' }),
    }).then((r) => r.json())
    assert.equal(sigRes.ok, true)
    assert.equal(sigRes.accepted, true)
    const candId = sigRes.candidate.id

    // Still not active before approve
    const midAsr = await fetch(`${baseUrl}/v1/asr/transcribe`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mockText: '客户申请按街坊抵押' }),
    }).then((r) => r.json())
    assert.equal(midAsr.text, '客户申请按街坊抵押')

    // 3. Approve candidate -> hot-publishes immediately!
    const approveRes = await fetch(`${baseUrl}/v1/flywheel/candidates/${candId}/approve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ reviewer: 'ops_lead' }),
    }).then((r) => r.json())
    assert.equal(approveRes.ok, true)
    assert.equal(approveRes.candidate.status, 'approved')

    // 4. Subsequent ASR call with NO explicit hotwords automatically corrects "按街坊" -> "按揭房"!
    const afterAsr = await fetch(`${baseUrl}/v1/asr/transcribe`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mockText: '客户申请按街坊抵押' }),
    }).then((r) => r.json())
    assert.equal(afterAsr.text, '客户申请按揭房抵押')
    assert.ok(afterAsr.corrections.length >= 1)

    // 5. Published endpoint & audit ledger reflect the hot-publish approval
    const pub = await fetch(`${baseUrl}/v1/flywheel/published`, { headers }).then((r) => r.json())
    assert.deepEqual(pub.hotwords, ['按揭房'])

    const audit = await fetch(`${baseUrl}/v1/audit/events?action=l1.flywheel`, { headers }).then((r) => r.json())
    assert.ok(audit.events.some((e) => e.action === 'l1.flywheel.approved'))
    const verify = await fetch(`${baseUrl}/v1/audit/verify`, { headers }).then((r) => r.json())
    assert.equal(verify.valid, true)
  } finally {
    await close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
