import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_DIR = path.resolve(__dirname, '..')
const CLI_PATH = path.join(REPO_DIR, 'bin/prism-inference.mjs')
const pkg = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8'))

test('prism-inference CLI supports --help and --version', () => {
  const verOut = execFileSync(process.execPath, [CLI_PATH, '--version'], { encoding: 'utf8' }).trim()
  assert.equal(verOut, `${pkg.name}@${pkg.version}`)

  const helpOut = execFileSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8' })
  assert.match(helpOut, /eject/)
  assert.match(helpOut, /start/)
  assert.match(helpOut, /smoke/)
})

test('prism-inference CLI ejects full source & Docker GPU deployment bundle and guards non-empty dirs', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-inf-eject-'))
  try {
    const outDir = path.join(tmpRoot, 'exported')
    const ejectOut = execFileSync(process.execPath, [CLI_PATH, 'eject', outDir], { encoding: 'utf8' })
    assert.match(ejectOut, /docker-compose\.gpu\.yml/)

    for (const rel of [
      'bin/prism-inference.mjs',
      'gateway/index.mjs',
      'gateway/server.mjs',
      'asr/server.py',
      'deploy/docker-compose.gpu.yml',
      'deploy/Dockerfile.gateway',
      'deploy/Dockerfile.asr-gpu',
      'sdk/formSchemaSpiClient.mjs',
      'scripts/smoke-test.mjs',
      '.env.example',
      '.dockerignore',
      'package.json',
      'LICENSE',
    ]) {
      assert.ok(fs.existsSync(path.join(outDir, rel)), `Expected ejected file ${rel}`)
    }

    // Re-running eject into non-empty dir without --force must fail
    assert.throws(() => {
      execFileSync(process.execPath, [CLI_PATH, 'eject', outDir], { stdio: 'pipe' })
    })

    // Re-running with --force succeeds
    execFileSync(process.execPath, [CLI_PATH, 'eject', outDir, '--force'], { stdio: 'pipe' })
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})
