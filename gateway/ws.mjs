/**
 * 零第三方依赖 RFC 6455 WebSocket 服务端核心（专供 V2 实时全双工音频流 WS /v2/asr/stream）：
 * - 完整支持 WebSocket 握手、客户端掩码解包、分片重组、Ping/Pong 保活与 Close 优雅关闭；
 * - 提供 `pcm16ToWavBuffer()` 将流式 16kHz PCM16 字节零拷贝封装为标准 44 字节 RIFF WAV。
 */
import crypto from 'node:crypto'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_FRAME_BYTES = 8 * 1024 * 1024

export function rejectUpgrade(socket, status, reason = 'Error') {
  const safeReason = String(reason).replace(/[\r\n]/g, ' ')
  try {
    socket.write(`HTTP/1.1 ${status} ${safeReason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  } catch {}
  socket.destroy()
}

function encodeServerFrame(opcode, payloadBuf) {
  const len = payloadBuf.length
  let header
  if (len < 126) {
    header = Buffer.alloc(2)
    header[0] = 0x80 | opcode
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payloadBuf])
}

export function acceptWebSocket(req, socket, head, handlers = {}) {
  const wsKey = String(req.headers['sec-websocket-key'] || '').trim()
  if (!wsKey) {
    rejectUpgrade(socket, 400, 'Missing Sec-WebSocket-Key')
    return null
  }
  const accept = crypto.createHash('sha1').update(wsKey + WS_GUID).digest('base64')
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  )

  let closed = false
  let buffer = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0)
  let fragOpcode = 0
  let fragChunks = []

  const conn = {
    sendText(text) {
      if (closed || socket.destroyed) return
      socket.write(encodeServerFrame(0x01, Buffer.from(String(text), 'utf8')))
    },
    sendJson(obj) {
      conn.sendText(JSON.stringify(obj))
    },
    sendBinary(buf) {
      if (closed || socket.destroyed) return
      socket.write(encodeServerFrame(0x02, Buffer.isBuffer(buf) ? buf : Buffer.from(buf)))
    },
    close(code = 1000, reason = '') {
      if (closed) return
      closed = true
      if (!socket.destroyed) {
        const reasonBuf = Buffer.from(String(reason || ''), 'utf8')
        const payload = Buffer.alloc(2 + reasonBuf.length)
        payload.writeUInt16BE(code, 0)
        reasonBuf.copy(payload, 2)
        try {
          socket.write(encodeServerFrame(0x08, payload))
        } catch {}
        socket.end()
      }
      handlers.onClose?.()
    },
  }

  function dispatchMessage(opcode, payload) {
    if (opcode === 0x01) {
      handlers.onText?.(payload.toString('utf8'))
    } else if (opcode === 0x02) {
      handlers.onBinary?.(payload)
    } else if (opcode === 0x08) {
      conn.close(1000)
    } else if (opcode === 0x09) {
      if (!closed && !socket.destroyed) {
        socket.write(encodeServerFrame(0x0a, payload))
      }
    }
  }

  function parseFrames() {
    while (buffer.length >= 2) {
      const b0 = buffer[0]
      const b1 = buffer[1]
      const fin = Boolean(b0 & 0x80)
      const opcode = b0 & 0x0f
      const masked = Boolean(b1 & 0x80)
      let payloadLen = b1 & 0x7f
      let offset = 2

      if (payloadLen === 126) {
        if (buffer.length < 4) return
        payloadLen = buffer.readUInt16BE(2)
        offset = 4
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return
        payloadLen = Number(buffer.readBigUInt64BE(2))
        offset = 10
      }

      if (payloadLen > MAX_FRAME_BYTES) {
        conn.close(1009, 'Frame too large')
        return
      }

      const maskBytes = masked ? 4 : 0
      if (buffer.length < offset + maskBytes + payloadLen) return

      let payload = buffer.subarray(offset + maskBytes, offset + maskBytes + payloadLen)
      if (masked) {
        const mask = buffer.subarray(offset, offset + 4)
        const unmasked = Buffer.alloc(payloadLen)
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i] ^ mask[i % 4]
        }
        payload = unmasked
      } else {
        payload = Buffer.from(payload)
      }
      buffer = buffer.subarray(offset + maskBytes + payloadLen)

      if (opcode >= 0x08) {
        dispatchMessage(opcode, payload)
        continue
      }

      if (!fin) {
        if (opcode !== 0x00) {
          fragOpcode = opcode
          fragChunks = [payload]
        } else {
          fragChunks.push(payload)
        }
      } else if (opcode === 0x00) {
        fragChunks.push(payload)
        const full = Buffer.concat(fragChunks)
        const op = fragOpcode
        fragOpcode = 0
        fragChunks = []
        dispatchMessage(op, full)
      } else {
        dispatchMessage(opcode, payload)
      }
    }
  }

  socket.on('data', (chunk) => {
    if (closed) return
    buffer = Buffer.concat([buffer, chunk])
    parseFrames()
  })
  socket.on('close', () => {
    if (!closed) {
      closed = true
      handlers.onClose?.()
    }
  })
  socket.on('error', () => {
    if (!closed) {
      closed = true
      handlers.onClose?.()
    }
  })

  if (buffer.length > 0) parseFrames()
  return conn
}

/** 将裸 PCM16LE 单声道字节封装为标准 44 字节 RIFF WAV */
export function pcm16ToWavBuffer(pcmBuf, sampleRate = 16000) {
  const sr = Number(sampleRate) || 16000
  const dataSize = pcmBuf.length
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + dataSize, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(sr, 24)
  header.writeUInt32LE(sr * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(dataSize, 40)
  return Buffer.concat([header, pcmBuf])
}
