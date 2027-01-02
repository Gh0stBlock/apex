import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join, sep } from 'node:path'
import { createInterface } from 'node:readline'
import type { PermissionMode } from '../shared/types'
import { AcpError, type AcpConnection, type AcpHandlers } from './antigravityRpc'
import { writeFileAtomic } from './atomicFile'
import { PendingCalls } from './engineRuntime'
import { grokEnv } from './env'

type AcpId = number | string
const cancelled = { outcome: { outcome: 'cancelled' } }
const SAFE_ACCOUNT_ID = /^(?:grok|gr)-[A-Za-z0-9-]{4,80}$/

export function grokProfilesRoot(storeDir: string): string {
  return join(storeDir, 'grok-profiles')
}

export function grokProfileDir(storeDir: string, accountId: string): string {
  if (!SAFE_ACCOUNT_ID.test(accountId)) throw new Error('Identifiant de compte Grok invalide.')
  return join(grokProfilesRoot(storeDir), accountId)
}

function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  if (lstatSync(path).isSymbolicLink() || !lstatSync(path).isDirectory()) {
    throw new Error('Dossier du profil Grok invalide.')
  }
  chmodSync(path, 0o700)
}

const API_KEY_CONFIG_BLOCK = '[grok_com_config]\npreferred_method = "api_key"\n'

/**
 * Prepares an account's isolated GROK_HOME (`<storeDir>/grok-profiles/<accountId>`).
 * API-key accounts pin `preferred_method = "api_key"` and remove any OAuth token files;
 * OAuth subscription accounts never keep `preferred_method = "api_key"`.
 */
export function ensureGrokProfile(storeDir: string, accountId: string, apiKeyMode: boolean): string {
  ensurePrivateDir(grokProfilesRoot(storeDir))
  const dir = grokProfileDir(storeDir, accountId)
  ensurePrivateDir(dir)
  const configFile = join(dir, 'config.toml')
  if (existsSync(configFile) && lstatSync(configFile).isSymbolicLink()) {
    throw new Error('Fichier de configuration Grok invalide.')
  }
  if (apiKeyMode) {
    clearGrokAuthFiles(dir)
    const existing = existsSync(configFile) ? readFileSync(configFile, 'utf8') : ''
    if (!/^\s*preferred_method\s*=\s*"api_key"\s*$/m.test(existing)) {
      const stripped = existing.replace(/^\s*preferred_method\s*=.*\r?\n?/gm, '')
      const next = /^\s*\[grok_com_config\]\s*$/m.test(stripped)
        ? stripped.replace(/^(\s*\[grok_com_config\]\s*\r?\n?)/m, '$1preferred_method = "api_key"\n')
        : `${stripped}${stripped && !stripped.endsWith('\n') ? '\n' : ''}${stripped ? '\n' : ''}${API_KEY_CONFIG_BLOCK}`
      writeFileAtomic(configFile, next, { mode: 0o600 })
      chmodSync(configFile, 0o600)
    }
  } else if (existsSync(configFile)) {
    const existing = readFileSync(configFile, 'utf8')
    if (/preferred_method\s*=\s*"api_key"/.test(existing)) {
      const next = existing.replace(/^\s*preferred_method\s*=\s*"api_key"\s*\r?\n?/gm, '')
      writeFileAtomic(configFile, next, { mode: 0o600 })
      chmodSync(configFile, 0o600)
    }
  }
  return dir
}

/** Removes cached OAuth credential files inside an account's isolated GROK_HOME. */
export function clearGrokAuthFiles(grokHome: string): void {
  for (const name of ['auth.json', 'auth-xai-subscription-token.json']) {
    const file = join(grokHome, name)
    if (existsSync(file) && !lstatSync(file).isSymbolicLink()) rmSync(file, { force: true })
  }
}

export function removeGrokProfile(storeDir: string, accountId: string): void {
  const root = grokProfilesRoot(storeDir)
  const dir = grokProfileDir(storeDir, accountId)
  if (!dir.startsWith(root + sep)) return
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
}

/** Removes any accidental echo of an API key from error messages or diagnostics. */
export function scrubSecret(text: string, secret?: string): string {
  if (!secret || secret.length < 4 || !text) return text
  return text.split(secret).join('[REDACTED]')
}

/**
 * With the connector guard on, bypass mode keeps Grok's permission callbacks so Apex grants unguarded
 * requests once and lets the user decide guarded connector actions.
 */
export function grokArgs(mode?: PermissionMode, guardConnectors = true): string[] {
  const args = ['agent', '--no-leader']
  if (mode === 'bypassPermissions' && !guardConnectors) args.push('--always-approve')
  args.push('stdio')
  return args
}

export interface GrokRpcOptions {
  mode?: PermissionMode
  guardConnectors?: boolean
  apiKey?: string
  noBrowser?: string
  load?: { env: Record<string, string>; pathPrefix: string }
}

export class GrokRpc implements AcpConnection {
  private counter = 0
  private closed = false
  private pending = new PendingCalls<AcpId, unknown>()

  static async open(
    bin: string,
    cwd: string,
    grokHome: string,
    handlers: AcpHandlers,
    options: GrokRpcOptions = {}
  ): Promise<GrokRpc> {
    const baseEnv = await grokEnv(grokHome, {
      apiKey: options.apiKey,
      noBrowser: options.noBrowser,
      pathPrefix: options.load?.pathPrefix
    })
    const env: NodeJS.ProcessEnv = { ...baseEnv }
    if (options.load?.env) {
      for (const [k, v] of Object.entries(options.load.env)) {
        if (k === 'XAI_API_KEY' || k === 'GROK_HOME' || k === 'GROK_DISABLE_API_KEY_AUTH' || k === 'GROK_DISABLE_AUTOUPDATER') continue
        env[k] = v
      }
    }
    return new GrokRpc(
      spawn(bin, grokArgs(options.mode, options.guardConnectors ?? true), {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32'
      }),
      handlers,
      options.apiKey
    )
  }

  private constructor(
    private child: ChildProcessWithoutNullStreams,
    private handlers: AcpHandlers,
    private secret?: string
  ) {
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => this.receive(line))
    child.stderr.resume()
    child.stdin.on('error', () => this.close())
    child.on('error', () => this.close())
    child.on('close', () => this.close())
  }

  get pid(): number | undefined { return this.child.pid }

  request<T>(method: string, params: object, timeoutMs = 30_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error('La connexion au moteur Grok est fermée.'))
    const id = ++this.counter
    const reply = this.pending.open(id, timeoutMs > 0 ? timeoutMs : undefined, () => new Error('Le moteur Grok ne répond pas. Réessaie.'))
    this.write({ jsonrpc: '2.0', id, method, params })
    return reply as Promise<T>
  }

  notify(method: string, params: object): void {
    this.write({ jsonrpc: '2.0', method, params })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.child.stdin.destroy()
    if (this.child.exitCode === null && this.child.signalCode === null && this.child.pid) {
      const pid = this.child.pid
      const signalTree = (sig: NodeJS.Signals) => {
        if (process.platform !== 'win32') {
          try { process.kill(-pid, sig); return } catch { /* Fall back to direct child signal. */ }
        }
        try { this.child.kill(sig) } catch { /* Already exited. */ }
      }
      signalTree('SIGTERM')
      const timer = setTimeout(() => signalTree('SIGKILL'), 1500)
      timer.unref()
      this.child.once('exit', () => clearTimeout(timer))
    }
    this.pending.rejectAll(() => new Error('Le moteur Grok s’est arrêté.'))
    this.handlers.close?.()
  }

  private write(message: object): void {
    if (!this.closed && this.child.stdin.writable) this.child.stdin.write(JSON.stringify(message) + '\n')
  }

  private receive(line: string): void {
    let message: any
    try { message = JSON.parse(line) } catch { return }
    if (!message || message.jsonrpc !== '2.0') return
    if (typeof message.method === 'string') {
      const id = message.id as AcpId | undefined
      if (id === undefined) {
        if (message.method === 'session/update') this.handlers.update?.(message.params)
        return
      }
      if (message.method !== 'session/request_permission') {
        this.write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unsupported ACP client method' } })
        return
      }
      void Promise.resolve()
        .then(() => this.handlers.permission?.(message.params) ?? cancelled)
        .catch(() => cancelled)
        .then(result => this.write({ jsonrpc: '2.0', id, result }))
      return
    }
    const { error } = message
    const errText = error && typeof error.message === 'string' ? scrubSecret(error.message, this.secret) : ''
    this.pending.settle(message.id, error ? new AcpError(Number(error.code), errText) : undefined, message.result)
  }
}
