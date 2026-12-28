import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createInterface } from 'node:readline'
import type { Account } from '../shared/types'
import type { CloudReceipt } from '../shared/workbench'
import { codexBin, codexEnv } from './env'
import { readDeliveryGh, readDeliveryGit } from './deliveryGit'
import { field, githubRepo } from './workbench'
import { readFileSync } from 'node:fs'
import { writeJsonAtomic } from './atomicFile'
const exec = promisify(execFile)
const live = new Set<string>()
export async function cloudCapability() {
  const bin = await codexBin()
  if (!bin) return false
  const { stdout } = await exec(bin, ['exec', '--help'], { timeout: 5000 })
  return /(?:^|\s)--cloud(?:\s|$)/m.test(stdout) && stdout.includes('--cloud-env')
}
function receiptPath(dir: string, session: string, key: string) {
  if (!/^[\da-f-]{36}$/i.test(key)) throw Error('Invalid request ID.')
  return join(
    dir,
    'cloud-runs',
    createHash('sha256')
      .update(session + '\0' + key)
      .digest('hex') + '.json'
  )
}
export function cloudReceipt(dir: string, session: string, key: string): CloudReceipt | null {
  const path = receiptPath(dir, session, key)
  let value: CloudReceipt
  try {
    value = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw Error('The saved submission could not be verified.')
  }
  if (!value || !['failed', 'running', 'completed', 'submitting', 'unconfirmed'].includes(value.state))
    throw Error('Unknown submission state.')
  return !live.has(path) && ['submitting', 'running'].includes(value.state)
    ? { ...value, state: 'unconfirmed' }
    : value
}
export async function launchCloud(
  dir: string,
  session: string,
  cwd: string,
  key: string,
  account: Account,
  prompt: string,
  environment: string
) {
  if (account.provider !== 'codex' || !account.loggedIn) throw Error('Select a connected ChatGPT account.')
  const task = field(prompt, 12000, 'cloud task')
  if (environment && !/^[a-zA-Z0-9_~-]{1,200}$/.test(environment)) throw Error('Invalid cloud environment.')
  const path = receiptPath(dir, session, key)
  const payloadHash = createHash('sha256')
    .update(JSON.stringify([cwd, account.id, task, environment]))
    .digest('hex')
  // A receipt of an earlier version does not say what it was for: it still answers its own request.
  const saved = () => {
    const receipt: (CloudReceipt & { payloadHash?: string }) | null = cloudReceipt(dir, session, key)
    if (receipt?.payloadHash && receipt.payloadHash !== payloadHash)
      throw Error('This request ID belongs to a different cloud task.')
    return receipt
  }
  const previous = saved()
  if (previous) return previous
  const bin = await codexBin()
  if (!bin || !(await cloudCapability())) throw Error('This Codex engine does not support cloud launch.')
  const repo = await githubRepo(cwd)
  const head = (await readDeliveryGit(cwd, ['rev-parse', 'HEAD'])).trim()
  if ((await readDeliveryGit(cwd, ['status', '--porcelain'])).trim())
    throw Error('Choose a clean published checkout.')
  const published = (await readDeliveryGh([
    'api',
    'repos/' + repo + '/commits/HEAD',
    '--jq',
    '{sha:.sha}'
  ])) as { sha?: string }
  if (published?.sha !== head) throw Error('Select the published default branch for this repository.')
  const env = await codexEnv(account.configDir)
  const existing = saved()
  if (existing) return existing
  let value: CloudReceipt & { payloadHash: string } = { state: 'submitting', payloadHash }
  function save() {
    writeJsonAtomic(path, value, { mkdir: true, durable: true })
  }
  save()
  live.add(path)
  const args = ['exec', '--cloud', '--json', ...(environment ? ['--cloud-env', environment] : []), '-']
  const child = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
  child.stdin.on('error', () => {})
  child.stderr.resume()
  let finished = false
  const lines = createInterface({ input: child.stdout })
  lines.on('line', (line) => {
    try {
      const event = JSON.parse(line)
      if (event.type === 'thread.started' && /^[a-f0-9-]{36}$/i.test(event.thread_id)) {
        value = { ...value, state: 'running', thread: event.thread_id }
        const url = event.thread_url ?? event.url
        if (
          typeof url === 'string' &&
          /^https:\/\/chatgpt\.com\/[\w/~-]+$/.test(url) &&
          url.includes(event.thread_id)
        )
          value.url = url
        save()
      }
      if (
        event.type === 'item.completed' &&
        event.item?.type === 'agent_message' &&
        typeof event.item.text === 'string'
      )
        value.report = event.item.text.slice(-24000)
      if (event.type === 'turn.completed') finished = true
    } catch {
      /* Ignore incomplete or unrelated protocol events. */
    }
  })
  child.once('error', () => {
    value.state = 'failed'
    live.delete(path)
    save()
  })
  child.once('close', (code) => {
    if (value.state === 'failed') return
    value.state = code === 0 && finished && value.thread && value.report ? 'completed' : 'unconfirmed'
    live.delete(path)
    save()
  })
  child.stdin.end(
    'Before work, verify the GitHub repository ' +
      repo +
      ' and HEAD ' +
      head +
      '. Stop if either differs.\n\n' +
      task
  )
  return value
}
