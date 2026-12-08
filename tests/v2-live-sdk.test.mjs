/**
 * V2 Prism Live SDK 端到端集成测试（流式 LLM + 流式 TTS + WS URL 构造）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadConfig } from '../gateway/config.mjs'
import { createPrismGateway } from '../gateway/server.mjs'
import { createPrismLiveClient } from '../sdk/prismLiveClient.mjs'

test('createPrismLiveClient 端到端串联 V2 流式 LLM (SSE) 与 V2 流式 TTS (PCM16 Int16Array)', async () => {
  const config = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    PRISM_API_KEYS: 'k_live_sdk',
    PRISM_ASR_BACKEND: 'mock',
    PRISM_LLM_API_STYLE: 'mock',
    PRISM_TTS_BACKEND: 'mock',
    PRISM_TTS_SAMPLE_RATE: '24000',
  })
  const gw = createPrismGateway(config, { logger: () => {} })
  const { origin } = await gw.start()
  try {
    const live = createPrismLiveClient({ baseUrl: origin, apiKey: 'k_live_sdk' })
    assert.match(live.buildAsrStreamUrl({ includeQueryKey: true }), /^ws:\/\/127\.0\.0\.1:\d+\/v2\/asr\/stream\?apiKey=k_live_sdk$/)

    const deltas = []
    const chatRes = await live.streamChat({
      messages: [{ role: 'user', content: '帮我查一下华南区季度报表' }],
      onDelta: (d) => deltas.push(d),
    })
    assert.ok(deltas.length >= 1)
    assert.match(chatRes.text, /华南区季度报表/)
    assert.ok(typeof chatRes.llmTtftMs === 'number')

    const pcmChunks = []
    const ttsRes = await live.streamTts({
      text: chatRes.text,
      voice: '中文女',
      format: 'pcm',
      onAudioChunk: ({ pcm16, sampleRate }) => {
        assert.ok(pcm16 instanceof Int16Array)
        assert.equal(sampleRate, 24000)
        pcmChunks.push(pcm16)
      },
    })
    assert.ok(pcmChunks.length >= 1)
    assert.ok(ttsRes.totalBytes >= 4800)
    assert.ok(typeof ttsRes.ttsFirstAudioMs === 'number')
  } finally {
    await gw.stop()
  }
})
