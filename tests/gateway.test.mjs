/**
 * Prism Inference 自动化测试套件（node --test，零外部依赖）：
 * 1. /v1/health 免鉴权（含 ?strict=1 就绪语义）与 /v1/metrics Bearer 多密钥鉴权（401 / 403 / 200 轮换）
 * 2. BoundedGpuQueue 并发限流 + 队列溢流 429 + Retry-After 背压保护
 * 3. FormSchema 动态热词提炼（跳过协议与签名项、拆分斜杠枚举、过滤低价值词）
 * 4. 中文口语 ITN（手机号/年份/邮箱）+ 护栏同音热词纠偏 + 可审计 corrections
 * 5. 端到端联调：Node 网关（PRISM_ASR_BACKEND=http）<-> 真实 Python asr/server.py（mock 模式）+ SPI 客户端
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../gateway/config.mjs'
import { createPrismGateway } from '../gateway/server.mjs'
import { extractHotwordsFromFormSchema, postProcessTranscript } from '../gateway/hotwords.mjs'
import { createPrismSpeechProvider } from '../sdk/formSchemaSpiClient.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = path.resolve(__dirname, '..')

const SAMPLE_SCHEMA = {
  title: '客户综合建档表',
  groups: [
    {
      title: '基础信息',
      items: [
        { name: 'fullName', label: '客户姓名', type: 'input' },
        {
          name: 'housingType',
          label: '住房性质',
          type: 'radio',
          initOptions: [{ name: '按揭房' }, { name: '全款房' }, { name: '租房' }, { name: '其他' }],
        },
        {
          name: 'occupation',
          label: '职业类型',
          type: 'select',
          options: [{ label: '公务员/事业单位' }, { label: '国企员工' }, { label: '专业技术人员' }],
        },
        { name: 'agree', label: '隐私授权协议', type: 'agreement' },
        { name: 'sign', label: '手写签名', type: 'signature' },
      ],
    },
  ],
}

/** 构造合法最小 16kHz 单声道 16-bit PCM WAV（0.1 秒静音），无需 ffmpeg 也能走完完整解码链路 */
function makeMinimalWavBase64(durationSec = 0.1, sampleRate = 16000) {
  const numSamples = Math.floor(sampleRate * durationSec)
  const dataSize = numSamples * 2
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20) // PCM
  buf.writeUInt16LE(1, 22) // Mono
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataSize, 40)
  return buf.toString('base64')
}

test('extractHotwordsFromFormSchema 提取枚举与字段专词并过滤协议/低价值词', () => {
  const words = extractHotwordsFromFormSchema(SAMPLE_SCHEMA, ['华发新城', '香洲区'])
  assert.ok(words.includes('华发新城'))
  assert.ok(words.includes('香洲区'))
  assert.ok(words.includes('按揭房'))
  assert.ok(words.includes('公务员'))
  assert.ok(words.includes('事业单位'))
  assert.ok(words.includes('专业技术人员'))
  assert.ok(!words.includes('其他'), '应过滤“其他”等低信噪比词')
  assert.ok(!words.includes('隐私授权协议'), '应跳过 agreement 字段')
  assert.ok(!words.includes('手写签名'), '应跳过 signature 字段')
})

test('postProcessTranscript 完成中文口语 ITN 与护栏同音热词纠偏且不误伤普通文本', () => {
  const hotwords = ['按揭房', '华发新城', '专业技术人员']
  const out = postProcessTranscript(
    '我叫林小禾，二零二一年搬进珠海花发新成按接房，电话幺三八零零一三八零零零，邮箱 linxiaohe 艾特扣扣点康姆',
    hotwords,
  )
  assert.match(out.text, /2021年/)
  assert.match(out.text, /华发新城/)
  assert.match(out.text, /按揭房/)
  assert.match(out.text, /13800138000/)
  assert.match(out.text, /linxiaohe@qq\.com/)
  assert.equal(out.corrections.length, 2)
  assert.deepEqual(
    out.corrections.map((c) => `${c.from}->${c.to}`),
    ['花发新成->华发新城', '按接房->按揭房'],
  )

  // 无关文本不应被误改
  const untouched = postProcessTranscript('今天天气不错，准备去海边散步', hotwords)
  assert.equal(untouched.text, '今天天气不错，准备去海边散步')
  assert.equal(untouched.corrections.length, 0)
})

test('Gateway 鉴权、多 Key 轮换、热词路由与 /v1/health 免鉴权验证', async () => {
  const logs = []
  const config = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    PRISM_API_KEYS: 'key_primary_001, key_rotation_002',
    PRISM_DEV_OPEN_AUTH: '0',
    PRISM_ASR_BACKEND: 'mock',
  })
  const gw = createPrismGateway(config, { logger: (e) => logs.push(e) })
  const { origin } = await gw.start()
  try {
    // 1) /v1/health 免鉴权
    const healthRes = await fetch(`${origin}/v1/health?strict=1`)
    assert.equal(healthRes.status, 200)
    const health = await healthRes.json()
    assert.equal(health.ok, true)
    assert.equal(health.asr.ready, true)

    // 2) 缺少凭证 -> 401
    const noAuthRes = await fetch(`${origin}/v1/metrics`)
    assert.equal(noAuthRes.status, 401)

    // 3) 错误密钥 -> 403
    const badAuthRes = await fetch(`${origin}/v1/metrics`, {
      headers: { Authorization: 'Bearer wrong_secret' },
    })
    assert.equal(badAuthRes.status, 403)

    // 4) 轮换密钥（第二个 Key）-> 200
    const metricsRes = await fetch(`${origin}/v1/metrics`, {
      headers: { 'X-API-Key': 'key_rotation_002' },
    })
    assert.equal(metricsRes.status, 200)
    const metrics = await metricsRes.json()
    assert.equal(metrics.ok, true)
    assert.equal(metrics.queues.asr.maxConcurrency, 2)

    // 5) FormSchema 热词提炼接口
    const hwRes = await fetch(`${origin}/v1/asr/hotwords/from-schema`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer key_primary_001' },
      body: JSON.stringify({ schema: SAMPLE_SCHEMA, extraHotwords: ['华发新城'] }),
    })
    assert.equal(hwRes.status, 200)
    const hwData = await hwRes.json()
    assert.equal(hwData.ok, true)
    assert.ok(hwData.hotwords.includes('按揭房'))
    assert.ok(hwData.hotwords.includes('华发新城'))

    // 6) 审计日志绝不泄漏完整密钥
    assert.equal(
      logs.some((entry) => JSON.stringify(entry).includes('key_primary_001')),
      false,
    )
  } finally {
    await gw.stop()
  }
})

test('BoundedGpuQueue 并发控制与队列打满返回 429 QUEUE_OVERLOADED + Retry-After', async () => {
  let releaseFirst
  const firstBlocked = new Promise((r) => {
    releaseFirst = r
  })
  let callCount = 0

  const config = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    PRISM_API_KEYS: 'k_queue_test',
    PRISM_ASR_BACKEND: 'mock',
    PRISM_ASR_MAX_CONCURRENCY: '1',
    PRISM_ASR_MAX_QUEUE: '1',
  })

  const gw = createPrismGateway(config, {
    logger: () => {},
    asrClient: {
      id: 'slow-test-asr',
      async health() {
        return { ready: true, backend: 'slow-test' }
      },
      async transcribe() {
        callCount += 1
        if (callCount === 1) await firstBlocked
        return { text: `ok_${callCount}`, durationSec: 0.5 }
      },
    },
  })

  const { origin } = await gw.start()
  try {
    const reqInit = () => ({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer k_queue_test' },
      body: JSON.stringify({ audioBase64: 'AAAA', mockText: 'hi' }),
    })

    // 请求 1 占满唯一活跃槽位
    const p1 = fetch(`${origin}/v1/asr/transcribe`, reqInit())
    await new Promise((r) => setTimeout(r, 30))
    // 请求 2 占满唯一等待槽位
    const p2 = fetch(`${origin}/v1/asr/transcribe`, reqInit())
    await new Promise((r) => setTimeout(r, 30))
    // 请求 3 立即触发 429 背压保护
    const res3 = await fetch(`${origin}/v1/asr/transcribe`, reqInit())
    assert.equal(res3.status, 429)
    assert.ok(Number(res3.headers.get('retry-after')) >= 1)
    const body3 = await res3.json()
    assert.equal(body3.code, 'QUEUE_OVERLOADED')

    // 放行请求 1，前两个请求正常成功
    releaseFirst()
    const [res1, res2] = await Promise.all([p1, p2])
    assert.equal(res1.status, 200)
    assert.equal(res2.status, 200)
  } finally {
    await gw.stop()
  }
})

test('端到端联调：Node Gateway (http) -> Python asr/server.py (mock) + form-schema SPI 客户端', async () => {
  const pyPort = 18080 + Math.floor(Math.random() * 1000)
  const pyProc = spawn('python3', [path.join(ROOT_DIR, 'asr/server.py')], {
    env: {
      ...process.env,
      ASR_HOST: '127.0.0.1',
      ASR_PORT: String(pyPort),
      PRISM_PYTHON_ASR_BACKEND: 'mock',
      PRISM_ASR_WARMUP: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  // 等待 Python 服务输出 listening 日志
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Python ASR 启动超时')), 8000)
    let out = ''
    pyProc.stdout.setEncoding('utf8')
    pyProc.stdout.on('data', (chunk) => {
      out += chunk
      if (out.includes('asr_listening')) {
        clearTimeout(timer)
        resolve()
      }
    })
    pyProc.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`Python ASR 提前退出 (${code})`))
    })
  })

  const config = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    PRISM_API_KEYS: 'k_e2e_secret',
    PRISM_ASR_BACKEND: 'http',
    PRISM_ASR_UPSTREAM_URL: `http://127.0.0.1:${pyPort}`,
  })
  const gw = createPrismGateway(config, { logger: () => {} })
  const { origin } = await gw.start()

  try {
    // 验证 /v1/health 穿透到 Python 微服务
    const healthRes = await fetch(`${origin}/v1/health?strict=1`)
    assert.equal(healthRes.status, 200)
    const health = await healthRes.json()
    assert.equal(health.asr.ready, true)
    assert.equal(health.asr.backend, 'python-mock')

    // 使用 form-schema Drop-in SPI Client 调用完整链路
    const speech = createPrismSpeechProvider({
      baseUrl: origin,
      apiKey: 'k_e2e_secret',
      schema: SAMPLE_SCHEMA,
      hotwords: ['华发新城'],
    })

    const res = await speech.transcribe({
      audioBase64: makeMinimalWavBase64(0.2),
      mimeType: 'audio/wav',
      language: 'zh',
    })

    // Python Mock 返回："我叫林小禾，住在珠海花发新成，按接房，手机号一三八零零一三八零零零"
    // 经 Gateway ITN + 热词同音纠偏后应变成标准文本：
    assert.match(res.text, /华发新城/)
    assert.match(res.text, /按揭房/)
    assert.match(res.text, /13800138000/)
    assert.equal(res.isFinal, true)
    assert.equal(res.durationSec, 0.2)
  } finally {
    await gw.stop()
    pyProc.kill('SIGTERM')
  }
})
