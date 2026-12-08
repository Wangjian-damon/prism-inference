import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAuditLedger } from '../gateway/auditLedger.mjs'
import { loadConfig } from '../gateway/config.mjs'
import { createPrismGateway } from '../gateway/server.mjs'

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'prism-inf-audit-'))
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

test('L1 AuditLedger 生成 0o600 SHA-256 哈希链并在 1 字节篡改或删行时精确报告 brokenAtSeq', () => {
  const dir = makeTmpDir()
  try {
    const filePath = path.join(dir, 'l1-ledger.jsonl')
    const ledger = createAuditLedger({ filePath })

    for (let i = 1; i <= 20; i += 1) {
      ledger.append({
        traceId: `tr_l1_${i}`,
        tenantId: 'finance',
        userId: 'key_fin',
        action: 'l1.llm.stream',
        resource: '/v2/llm/chat/stream',
        decision: 'allow',
        detail: { index: i, tier: 'fast' },
      })
    }

    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600)
    const ok = ledger.verifyChain()
    assert.equal(ok.valid, true)
    assert.equal(ok.totalEntries, 20)
    assert.equal(ok.brokenAtSeq, null)

    const lines = fs.readFileSync(filePath, 'utf8').trimEnd().split('\n')

    // Tamper line 7
    const tampered = [...lines]
    tampered[6] = tampered[6].replace('"index":7', '"index":8')
    fs.writeFileSync(filePath, `${tampered.join('\n')}\n`, 'utf8')
    const tamperRes = ledger.verifyChain()
    assert.equal(tamperRes.valid, false)
    assert.equal(tamperRes.brokenAtSeq, 7)

    // Delete line 7
    const deleted = [...lines.slice(0, 6), ...lines.slice(7)]
    fs.writeFileSync(filePath, `${deleted.join('\n')}\n`, 'utf8')
    const delRes = ledger.verifyChain()
    assert.equal(delRes.valid, false)
    assert.equal(delRes.brokenAtSeq, 7)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('L1 AuditLedger 强制脱敏身份证、手机号、银行卡、密钥与原始音频 Base64', () => {
  const dir = makeTmpDir()
  try {
    const filePath = path.join(dir, 'redact.jsonl')
    const ledger = createAuditLedger({ filePath })
    const fakeAudio = Buffer.alloc(160, 0x42).toString('base64')

    ledger.append({
      traceId: 'tr_redact',
      tenantId: 'corp',
      userId: 'svc',
      action: 'l1.asr.transcribe',
      resource: '/v1/asr/transcribe',
      decision: 'allow',
      detail: {
        audioBase64: fakeAudio,
        note: '手机 13800138000 身份证 11010519491231002X 银行卡 6222021234567890123 密钥 sk-1234567890abcdefghij',
        apiKey: 'AIzaSyTestKey1234567890abcdefghij',
      },
    })

    const raw = fs.readFileSync(filePath, 'utf8')
    assert.equal(raw.includes(fakeAudio), false)
    assert.equal(raw.includes('13800138000'), false)
    assert.equal(raw.includes('11010519491231002X'), false)
    assert.equal(raw.includes('6222021234567890123'), false)
    assert.equal(raw.includes('sk-1234567890abcdefghij'), false)
    assert.equal(raw.includes('AIzaSyTestKey1234567890abcdefghij'), false)
    assert.equal(ledger.verifyChain().valid, true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Gateway 透传 X-Prism-Trace-Id 写入 L1 审计账本并通过 /v1/audit/events 与 /v1/audit/verify 回溯验链', async () => {
  const dir = makeTmpDir()
  const ledgerPath = path.join(dir, 'audit', 'l1-ledger.jsonl')
  const config = loadConfig({
    PORT: '0',
    PRISM_API_KEYS: 'finance:fin-key-123',
    PRISM_ASR_BACKEND: 'mock',
    PRISM_LLM_API_STYLE: 'mock',
    PRISM_TTS_BACKEND: 'mock',
    PRISM_AUDIT_LEDGER_PATH: ledgerPath,
  })
  const gateway = createPrismGateway(config, { logger: () => {} })
  const { baseUrl, close } = await startServer(gateway)

  try {
    const traceId = 'tr_cross_e2e_9001'
    const headers = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer fin-key-123',
      'X-Prism-Trace-Id': traceId,
    }

    // 1. ASR
    const asrRes = await fetch(`${baseUrl}/v1/asr/transcribe`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mockText: '查一下华南异常订单', hotwords: ['华南'] }),
    })
    assert.equal(asrRes.status, 200)
    assert.equal(asrRes.headers.get('x-prism-trace-id'), traceId)

    // 2. LLM Stream
    const llmRes = await fetch(`${baseUrl}/v2/llm/chat/stream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ messages: [{ role: 'user', content: '总结华南异常订单' }] }),
    })
    assert.equal(llmRes.status, 200)
    assert.equal(llmRes.headers.get('x-prism-trace-id'), traceId)
    await llmRes.text()

    // 3. TTS Stream
    const ttsRes = await fetch(`${baseUrl}/v2/tts/synthesize/stream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: '已查到华南异常订单。' }),
    })
    assert.equal(ttsRes.status, 200)
    assert.equal(ttsRes.headers.get('x-prism-trace-id'), traceId)
    await ttsRes.arrayBuffer()

    // Query L1 audit ledger by traceId
    const evRes = await fetch(`${baseUrl}/v1/audit/events?traceId=${encodeURIComponent(traceId)}`, {
      headers: { Authorization: 'Bearer fin-key-123' },
    }).then((r) => r.json())
    assert.equal(evRes.ok, true)
    assert.equal(evRes.enabled, true)
    assert.equal(evRes.events.length, 3)
    assert.deepEqual(
      evRes.events.map((e) => e.resource),
      ['/v1/asr/transcribe', '/v2/llm/chat/stream', '/v2/tts/synthesize/stream'],
    )
    assert.ok(evRes.events.every((e) => e.tenantId === 'finance' && e.traceId === traceId))

    // Verify chain endpoint
    const verRes = await fetch(`${baseUrl}/v1/audit/verify`, {
      headers: { Authorization: 'Bearer fin-key-123' },
    }).then((r) => r.json())
    assert.equal(verRes.ok, true)
    assert.equal(verRes.enabled, true)
    assert.equal(verRes.valid, true)
    assert.equal(verRes.totalEntries, 3)
  } finally {
    await close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('未配置 PRISM_AUDIT_LEDGER_PATH 时默认只输出脱敏 stdout 日志不落盘，/v1/audit/verify 返回 enabled=false', async () => {
  const config = loadConfig({
    PORT: '0',
    PRISM_API_KEYS: 'default-key',
    PRISM_ASR_BACKEND: 'mock',
    PRISM_LLM_API_STYLE: 'mock',
    PRISM_TTS_BACKEND: 'mock',
  })
  assert.equal(config.auditLedgerPath, '')
  const gateway = createPrismGateway(config, { logger: () => {} })
  const { baseUrl, close } = await startServer(gateway)
  try {
    const ver = await fetch(`${baseUrl}/v1/audit/verify`, {
      headers: { Authorization: 'Bearer default-key' },
    }).then((r) => r.json())
    assert.equal(ver.ok, true)
    assert.equal(ver.enabled, false)
    assert.equal(ver.valid, true)
    assert.equal(ver.totalEntries, 0)
  } finally {
    await close()
  }
})
