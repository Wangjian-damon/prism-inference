/**
 * ASR Backend Client 回归测试：
 * 1. 验证 mlx-local 与 transcribe.py 协议对齐（请求字段 `audio`、响应 `{ text, model, duration }` 无 `ok` 字段）
 * 2. 验证 mlx-local 单请求超时后不会导致后续请求响应错位（FIFO 串话防护）
 * 3. 验证 http 后端透传 AbortSignal
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createAsrBackendClient } from '../gateway/backends/asrClient.mjs'

const PYTHON3_PATH = execFileSync('which', ['python3'], { encoding: 'utf8' }).trim()

function withTempPythonWorker(scriptBody, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-mlx-test-'))
  const scriptPath = path.join(dir, 'fake_worker.py')
  fs.writeFileSync(scriptPath, scriptBody, 'utf8')
  return Promise.resolve()
    .then(() => fn(scriptPath))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true })
    })
}

test('mlx-local 后端使用 transcribe.py 真实协议（audio 字段 + 无 ok 响应体）', async () => {
  const fakeWorker = `
import base64, json, sys
for line in sys.stdin:
    req = json.loads(line)
    raw = base64.b64decode(req["audio"], validate=True).decode("utf-8")
    print(json.dumps({"text": f"decoded:{raw}", "model": req["model"], "duration": 0.42}, ensure_ascii=False), flush=True)
`
  await withTempPythonWorker(fakeWorker, async (scriptPath) => {
    const client = createAsrBackendClient({
      backend: 'mlx-local',
      mlxPython: PYTHON3_PATH,
      mlxScript: scriptPath,
      mlxModel: '0.6b',
    })
    try {
      const res = await client.transcribe({
        audioBase64: 'data:audio/webm;base64,' + Buffer.from('hello-asr').toString('base64'),
        timeoutMs: 5000,
      })
      assert.equal(res.text, 'decoded:hello-asr')
      assert.equal(res.durationSec ?? res.duration, 0.42)
    } finally {
      client.close()
    }
  })
})

test('mlx-local 请求超时后重置 worker，后续请求不会串话拿到过期结果', async () => {
  const fakeWorker = `
import base64, json, sys, time
for line in sys.stdin:
    req = json.loads(line)
    tag = base64.b64decode(req["audio"], validate=True).decode("utf-8")
    if tag == "slow":
        time.sleep(0.35)
    print(json.dumps({"text": f"resp:{tag}", "model": req["model"], "duration": 0.1}, ensure_ascii=False), flush=True)
`
  await withTempPythonWorker(fakeWorker, async (scriptPath) => {
    const client = createAsrBackendClient({
      backend: 'mlx-local',
      mlxPython: PYTHON3_PATH,
      mlxScript: scriptPath,
      mlxModel: '0.6b',
    })
    try {
      await assert.rejects(
        () =>
          client.transcribe({
            audioBase64: Buffer.from('slow').toString('base64'),
            timeoutMs: 120,
          }),
        (err) => err?.code === 'ASR_TIMEOUT' && err?.status === 504,
      )

      const fast = await client.transcribe({
        audioBase64: Buffer.from('fast').toString('base64'),
        timeoutMs: 3000,
      })
      assert.equal(fast.text, 'resp:fast')
    } finally {
      client.close()
    }
  })
})

test('mlx-local 遇到 MP4/M4A 容器时自动转码为可流式读取的 RIFF WAV 再送入子进程', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-m4a-fixture-'))
  try {
    try {
      execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
    } catch {
      t.skip('ffmpeg 未安装，跳过 m4a 转码测试')
      return
    }
    const m4aPath = path.join(dir, 'tone.m4a')
    execFileSync(
      'ffmpeg',
      ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3', '-c:a', 'aac', m4aPath],
      { stdio: 'pipe' },
    )
    const m4aB64 = fs.readFileSync(m4aPath).toString('base64')

    const inspectWorker = `
import base64, json, sys
for line in sys.stdin:
    req = json.loads(line)
    raw = base64.b64decode(req["audio"], validate=True)
    header = raw[:4].decode("ascii", errors="ignore")
    print(json.dumps({"text": f"hdr:{header}", "model": req["model"], "duration": 0.3}, ensure_ascii=False), flush=True)
`
    await withTempPythonWorker(inspectWorker, async (scriptPath) => {
      const client = createAsrBackendClient({
        backend: 'mlx-local',
        mlxPython: PYTHON3_PATH,
        mlxScript: scriptPath,
        mlxModel: '0.6b',
      })
      try {
        const res = await client.transcribe({
          audioBase64: `data:audio/mp4;base64,${m4aB64}`,
          mimeType: 'audio/mp4',
          timeoutMs: 5000,
        })
        assert.equal(res.text, 'hdr:RIFF')
      } finally {
        client.close()
      }
    })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
