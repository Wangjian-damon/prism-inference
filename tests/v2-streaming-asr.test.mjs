/**
 * V2 WebSocket 流式 ASR 回归测试（零外部依赖，兼容 Node 20/22 CI）：
 * 1. 未鉴权升级被 HTTP 401 拒绝
 * 2. 合法连接支持 start(schema/hotwords) -> 二进制 PCM16 音频帧 -> partial 预览 -> end 输出全量拼音纠偏与 ITN 的 final 结果
 * 3. 支持同一条长连接多轮对话与 barge_in/cancel 即时清空缓冲
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import crypto from 'node:crypto'
import { loadConfig } from '../gateway/config.mjs'
import { createPrismGateway } from '../gateway/server.mjs'

/** 极简 RFC 6455 客户端（兼容 Node 20+ 无实验标志） */
function connectRawWs(urlStr, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr)
    const key = crypto.randomBytes(16).toString('base64')
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
        ...headers,
      },
    })
    req.on('response', (res) => {
      reject(Object.assign(new Error(`WS upgrade rejected (${res.statusCode})`), { statusCode: res.statusCode }))
    })
    req.on('error', reject)
    req.on('upgrade', (_res, socket, head) => {
      let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0)
      const listeners = []
      const inbox = []

      function emitMsg(msg) {
        if (listeners.length > 0) listeners.shift()(msg)
        else inbox.push(msg)
      }

      function drain() {
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f
          let len = buf[1] & 0x7f
          let offset = 2
          if (len === 126) {
            if (buf.length < 4) return
            len = buf.readUInt16BE(2)
            offset = 4
          } else if (len === 127) {
            if (buf.length < 10) return
            len = Number(buf.readBigUInt64BE(2))
            offset = 10
          }
          if (buf.length < offset + len) return
          const payload = buf.subarray(offset, offset + len)
          buf = buf.subarray(offset + len)
          if (opcode === 0x01) emitMsg(JSON.parse(payload.toString('utf8')))
        }
      }

      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        drain()
      })
      if (buf.length > 0) drain()

      function sendMasked(opcode, payloadBuf) {
        const mask = crypto.randomBytes(4)
        let header
        if (payloadBuf.length < 126) {
          header = Buffer.alloc(2)
          header[0] = 0x80 | opcode
          header[1] = 0x80 | payloadBuf.length
        } else if (payloadBuf.length < 65536) {
          header = Buffer.alloc(4)
          header[0] = 0x80 | opcode
          header[1] = 0x80 | 126
          header.writeUInt16BE(payloadBuf.length, 2)
        } else {
          header = Buffer.alloc(10)
          header[0] = 0x80 | opcode
          header[1] = 0x80 | 127
          header.writeBigUInt64BE(BigInt(payloadBuf.length), 2)
        }
        const masked = Buffer.alloc(payloadBuf.length)
        for (let i = 0; i < payloadBuf.length; i++) {
          masked[i] = payloadBuf[i] ^ mask[i % 4]
        }
        socket.write(Buffer.concat([header, mask, masked]))
      }

      resolve({
        sendJson: (obj) => sendMasked(0x01, Buffer.from(JSON.stringify(obj), 'utf8')),
        sendBinary: (b) => sendMasked(0x02, b),
        nextJson: (timeoutMs = 5000) =>
          new Promise((resMsg, rejMsg) => {
            if (inbox.length > 0) return resMsg(inbox.shift())
            const t = setTimeout(() => rejMsg(new Error('WS nextJson timeout')), timeoutMs)
            listeners.push((m) => {
              clearTimeout(t)
              resMsg(m)
            })
          }),
        close: () => {
          try {
            sendMasked(0x08, Buffer.alloc(0))
          } catch {}
          socket.destroy()
        },
      })
    })
    req.end()
  })
}

test('WS /v2/asr/stream 拦截未鉴权连接（401），鉴权通过后完成 PCM16 流式识别、热词纠偏与 barge_in 取消', async () => {
  const config = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    PRISM_API_KEYS: 'k_ws_asr',
    PRISM_ASR_BACKEND: 'mock',
  })
  const gw = createPrismGateway(config, {
    logger: () => {},
    asrClient: {
      id: 'stream-test-asr',
      async health() {
        return { ready: true, backend: 'stream-test' }
      },
      async transcribe({ partial, audioBase64 }) {
        const wavBytes = Buffer.from(audioBase64, 'base64')
        assert.equal(wavBytes.subarray(0, 4).toString('ascii'), 'RIFF', 'PCM16 流应自动封装为合法 RIFF WAV')
        return {
          text: partial ? '我叫林小何，按街' : '我叫林小何，住在珠海华发新城按街坊，手机号一三八零零一三八零零零',
          durationSec: 1.0,
        }
      },
    },
  })

  const { origin } = await gw.start()
  try {
    // 1) 缺密钥 -> 401
    await assert.rejects(() => connectRawWs(`${origin}/v2/asr/stream`), (err) => err?.statusCode === 401)

    // 2) 带密钥连接并跑一轮完整流式会话
    const ws = await connectRawWs(`${origin}/v2/asr/stream`, { Authorization: 'Bearer k_ws_asr' })
    try {
      const ready = await ws.nextJson()
      assert.equal(ready.type, 'ready')

      ws.sendJson({
        type: 'start',
        sampleRate: 16000,
        hotwords: ['林小禾', '华发新城', '按揭房'],
        partialIntervalMs: 10,
      })
      const started = await ws.nextJson()
      assert.equal(started.type, 'started')

      // 发送 0.5 秒 16kHz PCM16 音频帧（16000 字节）触发 partial 预览
      ws.sendBinary(Buffer.alloc(16000))
      const partial = await ws.nextJson()
      assert.equal(partial.type, 'partial')
      assert.match(partial.text, /林小/)

      // 结束说话 -> 触发 final + 6763 字全量拼音纠偏与 ITN
      ws.sendJson({ type: 'end' })
      const finalMsg = await ws.nextJson()
      assert.equal(finalMsg.type, 'final')
      assert.match(finalMsg.text, /林小禾/)
      assert.match(finalMsg.text, /按揭房/)
      assert.match(finalMsg.text, /13800138000/)
      assert.equal(finalMsg.corrections.length, 2)
      assert.ok(typeof finalMsg.asrMs === 'number')

      // 3) 同一连接第二轮发音频后执行 barge_in 取消
      ws.sendBinary(Buffer.alloc(6400))
      ws.sendJson({ type: 'barge_in' })
      const cancelled = await ws.nextJson()
      assert.equal(cancelled.type, 'cancelled')
    } finally {
      ws.close()
    }
  } finally {
    await gw.stop()
  }
})
