import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const tsc = require.resolve('typescript/bin/tsc')
const cacheDir = join(process.cwd(), 'node_modules', '.cache', 'tsc')
const rawArgs = process.argv.slice(2)
const clean = rawArgs.includes('--clean')
const requested = rawArgs.filter((arg) => arg !== '--clean')
if (clean) rmSync(cacheDir, { recursive: true, force: true })
mkdirSync(cacheDir, { recursive: true })

const configs = requested.length
  ? requested.map((config) => [config, `${createHash('sha1').update(config).digest('hex').slice(0, 12)}.tsbuildinfo`])
  : [
      ['tsconfig.node.json', 'node.tsbuildinfo'],
      ['tsconfig.web.json', 'web.tsbuildinfo'],
      ['tsconfig.test-dom.json', 'test-dom.tsbuildinfo']
    ]

const results = await Promise.all(
  configs.map(
    ([config, info]) =>
      new Promise((resolve) => {
        const args = [tsc, '--noEmit', '--incremental', '--tsBuildInfoFile', join(cacheDir, info), '-p', config]
        const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] })
        let out = ''
        let err = ''
        child.stdout.on('data', (chunk) => { out += chunk })
        child.stderr.on('data', (chunk) => { err += chunk })
        child.on('error', (error) => resolve({ config, code: 1, out, err: `${err}${error.message}\n` }))
        child.on('close', (code, signal) => resolve({ config, code: code ?? (signal ? 1 : 0), out, err }))
      })
  )
)

let failed = false
for (const r of results) {
  if (r.code !== 0) {
    failed = true
    process.stderr.write(`[typecheck] ${r.config} failed (exit ${r.code})\n`)
    if (r.out) process.stdout.write(r.out)
    if (r.err) process.stderr.write(r.err)
  }
}
if (failed) process.exit(1)
