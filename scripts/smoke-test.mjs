#!/usr/bin/env node
/**
 * Prism Inference 线上/本机部署一键冒烟验证脚本：
 * 用法：
 *   PRISM_BASE_URL=https://prism-inference-xxxx.a.run.app \
 *   PRISM_API_KEY=prism_live_xxx \
 *   node scripts/smoke-test.mjs [可选本地音频路径.m4a/.wav/.mp3]
 */
import fs from 'node:fs'
import assert from 'node:assert/strict'

const baseUrl = String(process.env.PRISM_BASE_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '')
const apiKey = String(process.env.PRISM_API_KEY || '').trim()
const audioFile = process.argv[2] || ''

function makeMinimalWavBase64(durationSec = 0.25, sampleRate = 16000) {
  const numSamples = Math.floor(sampleRate * durationSec)
  const dataSize = numSamples * 2
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataSize, 40)
  return buf.toString('base64')
}

function guessMime(filePath) {
  const p = filePath.toLowerCase()
  if (p.endsWith('.m4a') || p.endsWith('.mp4')) return 'audio/mp4'
  if (p.endsWith('.mp3')) return 'audio/mpeg'
  if (p.endsWith('.webm')) return 'audio/webm'
  if (p.endsWith('.ogg')) return 'audio/ogg'
  return 'audio/wav'
}

console.log(`▶ [1/4] 检查严格就绪探针 GET ${baseUrl}/v1/ready ...`)
const readyRes = await fetch(`${baseUrl}/v1/ready`)
const readyData = await readyRes.json().catch(() => ({}))
console.log('   status:', readyRes.status, 'asr:', JSON.stringify(readyData.asr))
assert.equal(readyRes.status, 200, `服务未就绪：${JSON.stringify(readyData)}`)
assert.equal(readyData.asr?.ready, true)

if (apiKey) {
  console.log('▶ [2/4] 校验 Bearer 鉴权护栏（无 Key -> 401，错 Key -> 403）...')
  const r401 = await fetch(`${baseUrl}/v1/metrics`)
  assert.equal(r401.status, 401, `预期 401，实际 ${r401.status}`)
  const r403 = await fetch(`${baseUrl}/v1/metrics`, { headers: { Authorization: 'Bearer invalid_smoke_key' } })
  assert.equal(r403.status, 403, `预期 403，实际 ${r403.status}`)
} else {
  console.log('▶ [2/4] 未传 PRISM_API_KEY，跳过 401/403 鉴权校验（开发免鉴权模式）')
}

const authHeaders = {
  'Content-Type': 'application/json',
  ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
}

console.log('▶ [3/4] 校验 POST /v1/asr/transcribe 推理链路与热词应用...')
const audioBase64 = audioFile ? fs.readFileSync(audioFile).toString('base64') : makeMinimalWavBase64()
const mimeType = audioFile ? guessMime(audioFile) : 'audio/wav'
const t0 = Date.now()
const asrRes = await fetch(`${baseUrl}/v1/asr/transcribe`, {
  method: 'POST',
  headers: authHeaders,
  body: JSON.stringify({
    audioBase64,
    mimeType,
    language: 'zh',
    hotwords: ['林小禾', '香洲区', '华发新城', '按揭房', '专业技术人员'],
  }),
})
const asrData = await asrRes.json().catch(() => ({}))
console.log(
  `   status: ${asrRes.status} (${Date.now() - t0}ms)`,
  JSON.stringify({
    ok: asrData.ok,
    backend: asrData.backend,
    durationSec: asrData.durationSec,
    hotwordsApplied: asrData.hotwordsApplied,
    corrections: asrData.corrections,
    textPreview: String(asrData.text || '').replace(/[\u0000-\u001f]/g, '').slice(0, 120),
  }),
)
assert.equal(asrRes.status, 200, `ASR 调用失败：${JSON.stringify(asrData)}`)
assert.equal(asrData.ok, true)

console.log('▶ [4/4] 校验 GET /v1/metrics 队列监控指标...')
const metricsRes = await fetch(`${baseUrl}/v1/metrics`, { headers: authHeaders })
const metricsData = await metricsRes.json().catch(() => ({}))
assert.equal(metricsRes.status, 200)
console.log('   queues.asr:', JSON.stringify(metricsData.queues?.asr))
console.log('✅ Prism Inference 线上冒烟验证全部通过！')
