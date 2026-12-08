import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../gateway/config.mjs'
import { createPrismGateway } from '../gateway/server.mjs'
import { createPrismLiveClient } from '../sdk/prismLiveClient.mjs'

test('createPrismLiveClient v1.2 完整覆盖 traceId/tier 流式调用与 FinOps/Audit/Flywheel 管理 API', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-sdk-l5-'))
  const config = loadConfig({
    PORT: '0',
    PRISM_API_KEYS: 'sales:sales-key-01',
    PRISM_ASR_BACKEND: 'mock',
    PRISM_LLM_API_STYLE: 'mock',
    PRISM_TTS_BACKEND: 'mock',
    PRISM_AUDIT_LEDGER_PATH: path.join(dir, 'l1-ledger.jsonl'),
    PRISM_FLYWHEEL_STATE_PATH: path.join(dir, 'l1-flywheel.json'),
  })
  const gateway = createPrismGateway(config, { logger: () => {} })
  await new Promise((resolve) => gateway.server.listen(0, '127.0.0.1', resolve))
  const { port } = gateway.server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  try {
    const client = createPrismLiveClient({ baseUrl, apiKey: 'sales-key-01' })
    assert.ok(client.buildAsrStreamUrl({ traceId: 'tr_sdk_1' }).includes('traceId=tr_sdk_1'))

    const traceId = 'tr_sdk_full_01'
    const chat = await client.streamChat({
      messages: [{ role: 'user', content: '你好' }],
      tier: 'fast',
      traceId,
    })
    assert.equal(chat.traceId, traceId)
    assert.equal(chat.tier, 'fast')
    assert.ok(chat.text.length > 0)

    let chunks = 0
    const tts = await client.streamTts({
      text: '测试语音',
      traceId,
      onAudioChunk: () => {
        chunks += 1
      },
    })
    assert.equal(tts.traceId, traceId)
    assert.ok(chunks > 0)

    const usage = await client.getFinOpsUsage({ tenantId: 'sales' })
    assert.equal(usage.ok, true)
    assert.ok(usage.tenants.sales.requests >= 2)

    const sig = await client.reportFlywheelSignal({ term: '星辰智造', variant: '星尘制造', domain: 'sales' })
    assert.equal(sig.ok, true)
    const cands = await client.listFlywheelCandidates({ status: 'candidate' })
    assert.equal(cands.candidates.length, 1)
    const approved = await client.approveFlywheelCandidate(sig.candidate.id, { reviewer: 'ops' })
    assert.equal(approved.candidate.status, 'approved')
    const pub = await client.getPublishedHotwords()
    assert.deepEqual(pub.hotwords, ['星辰智造'])

    const events = await client.getAuditEvents({ traceId })
    assert.equal(events.events.length, 2)
    const verify = await client.verifyAuditChain()
    assert.equal(verify.valid, true)
  } finally {
    await new Promise((resolve) => {
      gateway.server.closeAllConnections?.()
      gateway.server.close(resolve)
    })
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
