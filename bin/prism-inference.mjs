#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = path.resolve(__dirname, '..')
const pkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'))

const args = process.argv.slice(2)
const rawCmd = args[0] && !args[0].startsWith('-') ? args[0] : ''
const cmd = rawCmd || (args.includes('--version') || args.includes('-v') ? 'version' : args.includes('--help') || args.includes('-h') ? 'help' : 'start')

function printHelp() {
  console.log(`${pkg.name}@${pkg.version} — Prism Inference 私有语音/多模态推理网关 CLI

用法:
  prism-inference [start]                    启动推理网关（默认：读取当前环境变量）
  prism-inference eject [dir] [--force]      释放完整源码与 Docker GPU 部署脚本到指定目录（默认 ./prism-inference）
  prism-inference smoke [audioFile]          运行一键冒烟校验脚本（PRISM_BASE_URL / PRISM_API_KEY）
  prism-inference --version | -v             输出当前包名与版本
  prism-inference --help | -h                显示本帮助

常见示例:
  # 1. 无 GPU 联调启动轻量网关
  PRISM_ASR_BACKEND=mock PRISM_API_KEYS="<强随机密钥>" npx ${pkg.name}

  # 2. 释放完整源码与 NVIDIA GPU Docker 编排到本地目录
  npx ${pkg.name} eject ./prism-inference
  cd prism-inference && cp .env.example .env && docker compose -f deploy/docker-compose.gpu.yml up -d --build
`)
}

const SKIP_DIRS = new Set(['node_modules', '__pycache__', '.git', '.archify', '.venv'])

function copyTree(src, dest) {
  const stat = fs.statSync(src)
  if (stat.isDirectory()) {
    const base = path.basename(src)
    if (SKIP_DIRS.has(base)) return
    fs.mkdirSync(dest, { recursive: true })
    for (const entry of fs.readdirSync(src)) {
      if (entry === '.DS_Store' || entry.endsWith('.pyc')) continue
      copyTree(path.join(src, entry), path.join(dest, entry))
    }
    return
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.copyFileSync(src, dest)
  const mode = stat.mode & 0o777
  if (mode & 0o111) {
    fs.chmodSync(dest, mode | 0o755)
  }
}

function runEject(restArgs) {
  const force = restArgs.includes('--force') || restArgs.includes('-f')
  const dirArg = restArgs.find((a) => !a.startsWith('-')) || 'prism-inference'
  const targetDir = path.resolve(process.cwd(), dirArg)

  if (fs.existsSync(targetDir)) {
    const st = fs.statSync(targetDir)
    if (!st.isDirectory()) {
      console.error(`[prism-inference] 错误：目标路径已存在且不是目录：${targetDir}`)
      process.exit(1)
    }
    const existing = fs.readdirSync(targetDir).filter((e) => e !== '.DS_Store')
    if (existing.length > 0 && !force) {
      console.error(`[prism-inference] 错误：目标目录非空（${targetDir}），如确定覆盖请加 --force`)
      process.exit(1)
    }
  }

  fs.mkdirSync(targetDir, { recursive: true })

  const items = [
    'bin',
    'gateway',
    'asr',
    'deploy',
    'sdk',
    'scripts',
    'docs',
    '.env.example',
    '.dockerignore',
    'README.md',
    'LICENSE',
    'package.json',
  ]

  for (const rel of items) {
    const src = path.join(PKG_ROOT, rel)
    if (fs.existsSync(src)) {
      copyTree(src, path.join(targetDir, rel))
    }
  }

  console.log(`[prism-inference] 已释放完整源码与部署编排至：${targetDir}`)
  console.log('')
  console.log('下一步：')
  console.log(`  cd ${path.relative(process.cwd(), targetDir) || '.'}`)
  console.log('  cp .env.example .env  # 设置强随机 PRISM_API_KEYS')
  console.log('  # A) 无 GPU 联调启动：PRISM_ASR_BACKEND=mock npm start')
  console.log('  # B) GPU 生产启动：   docker compose -f deploy/docker-compose.gpu.yml up -d --build')
}

if (cmd === 'help') {
  printHelp()
  process.exit(0)
}

if (cmd === 'version') {
  console.log(`${pkg.name}@${pkg.version}`)
  process.exit(0)
}

if (cmd === 'eject') {
  runEject(args.slice(1))
  process.exit(0)
}

if (cmd === 'smoke') {
  const smokeScript = path.join(PKG_ROOT, 'scripts/smoke-test.mjs')
  const res = spawnSync(process.execPath, [smokeScript, ...args.slice(1)], { stdio: 'inherit' })
  process.exit(res.status ?? 1)
}

if (cmd === 'start') {
  const entryUrl = pathToFileURL(path.join(PKG_ROOT, 'gateway/index.mjs')).href
  await import(entryUrl)
} else {
  console.error(`[prism-inference] 未知子命令: ${cmd}`)
  printHelp()
  process.exit(1)
}
