// Paths, the login-shell environment, and where the official `claude` binary lives.

import { execFile } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import {installedManagedRuntimes} from './managedRuntimes'
import {compareVersions} from '../shared/managedRuntimes'

export const HOME = homedir()

function resolved(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** ~/.claude, resolved through any symlink. */
export function claudeHome(): string {
  return resolved(join(homedir(), '.claude'))
}

/** The config file of the plain `claude` command (~/.claude.json), resolved. */
export function cliGlobalConfigPath(): string {
  return resolved(join(HOME, '.claude.json'))
}

export function projectsDir(): string {
  return join(claudeHome(), 'projects')
}

/** Where the official desktop app keeps the metadata of its Code sessions. */
export function desktopSessionsDir(): string {
  return join(HOME, 'Library', 'Application Support', 'Claude', 'claude-code-sessions')
}

const LEGACY_USER_DATA_ENTRIES = ['state.json', 'remote', 'google-accounts', 'Partitions'] as const

/**
 * Keeps existing Relais Electron userData profiles on upgrade (including repo installs where
 * state.json lives outside userData while iPhone pairing/TLS, browser sessions and extra Google
 * homes stay under Relais), while fresh installs default to Apex.
 */
export function resolveUserDataDir(appData: string, hasEntry: (path: string) => boolean = existsSync): string {
  const legacy = join(appData, 'Relais')
  return LEGACY_USER_DATA_ENTRIES.some((entry) => hasEntry(join(legacy, entry))) ? legacy : join(appData, 'Apex')
}

/**
 * Apex's own data: state, profiles, caches. Override with APEX_DATA_DIR or RELAIS_DATA_DIR.
 */
export function dataDir(): string {
  if (process.env.APEX_DATA_DIR) return process.env.APEX_DATA_DIR
  if (process.env.RELAIS_DATA_DIR) return process.env.RELAIS_DATA_DIR
  const legacy = join(HOME, 'Library', 'Application Support', 'Relais')
  if (existsSync(join(legacy, 'state.json'))) return legacy
  return join(HOME, 'Library', 'Application Support', 'Apex')
}

function run(cmd: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout) => resolve(err ? '' : String(stdout)))
  })
}

let shellPath: string | null = null

/** PATH of the user's login shell, so agents' Bash tool finds git, node, pnpm as in a terminal. */
export async function loginShellPath(): Promise<string> {
  if (shellPath !== null) return shellPath
  const shell = process.env.SHELL || '/bin/zsh'
  const out = (await run(shell, ['-l', '-c', 'printf "__RELAIS__%s" "$PATH"'], 8000)).split('__RELAIS__')[1]?.trim()
  const extra = [join(HOME, '.local', 'bin'), '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']
  const parts = (out || process.env.PATH || '').split(':').filter(Boolean)
  for (const e of extra) if (!parts.includes(e)) parts.push(e)
  shellPath = parts.join(':')
  return shellPath
}

/** The one list of variables no Claude process inherits: another sign-in, gateway or model route, and Apex's own process. */
const STRIP_EXACT = new Set([
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CONFIG_DIR',
  'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'CLAUDE_CODE_SUBSCRIPTION_TYPE', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_AGENT_SDK_VERSION',
  'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR', 'CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR', 'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_GATEWAY', 'CLAUDE_CODE_REMOTE',
  'CLAUDE_CODE_SUBAGENT_MODEL', 'CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'NODE_CHANNEL_FD',
  'ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE'
])
export function strippedVariable(name: string): boolean {
  return STRIP_EXACT.has(name) || name.startsWith('ANTHROPIC_') || name.startsWith('CLAUDE_CODE_OAUTH') || name.startsWith('GROK_') || name.startsWith('XAI_') || name.startsWith('VITE_') || name.startsWith('ELECTRON_RENDERER')
}

let engineExtras: () => Record<string, string> = () => ({})
/** Variables the user's settings add to the local engines, read again at each start. */
export function setEngineEnv(read: () => Record<string, string>): void { engineExtras = read }

/**
 * Environment for one `claude` process. Credentials never pass through here: the CLI reads its own
 * login from the keychain entry of its config dir. Anything that would override that login is removed.
 */
export async function childEnv(configDir: string | null): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (strippedVariable(k)) continue
    env[k] = v
  }
  env.PATH = await loginShellPath()
  env.DISABLE_AUTOUPDATER='1'
  Object.assign(env, engineExtras())
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir
  return env
}

let cachedBin: string | null | undefined
let cachedCodexBin:Promise<string|null>|undefined
let cachedGrokBin:Promise<string|null>|undefined
export function refreshBinaryDiscovery():void {cachedBin=undefined;cachedCodexBin=undefined;cachedGrokBin=undefined;shellPath=null}

/** Version of an installed `claude`: the native installer names its target after it, else ask the binary. */
async function binaryVersion(bin: string): Promise<string> {
  try { const name = basename(realpathSync(bin)); if (/^\d+\.\d+\.\d+$/.test(name)) return name } catch { /* Ask the binary below. */ }
  return (await run(bin, ['--version'], 15000)).trim().split(' ')[0] ?? ''
}

/** The `claude` launcher: the Mac's own install, or the newer official engine Apex prepared (see engineUpdates.ts). */
export async function claudeBin(): Promise<string | null> {
  if (cachedBin !== undefined) return cachedBin
  const candidates = [join(HOME, '.local', 'bin', 'claude'), '/usr/local/bin/claude', '/opt/homebrew/bin/claude']
  const native = candidates.find((c) => existsSync(c)), managed = installedManagedRuntimes(dataDir(), 'claude')[0]
  if (native && managed) return (cachedBin = compareVersions(managed.version, await binaryVersion(native)) > 0 ? managed.path : native)
  if (native) return (cachedBin = native)
  if (managed) return (cachedBin = managed.path)
  const shell = process.env.SHELL || '/bin/zsh'
  const found = (await run(shell, ['-l', '-c', 'command -v claude'], 8000)).trim()
  cachedBin = found && existsSync(found) ? found : null
  return cachedBin
}

/** Version of the engine conversations run on, read from the path `claudeBin()` picked; null when unknown. */
export async function claudeEngineVersion(): Promise<string | null> {
  const bin = await claudeBin()
  if (!bin) return null
  const version = installedManagedRuntimes(dataDir(), 'claude').find((row) => row.path === bin)?.version ?? await binaryVersion(bin)
  return /^\d+\.\d+\.\d+$/.test(version) ? version : null
}

export async function claudeVersion(): Promise<string | null> {
  const bin = await claudeBin()
  if (!bin) return null
  const out = (await run(bin, ['--version'], 15000)).trim()
  return out ? out.split(' ')[0] : null
}

async function codexVersion(bin:string):Promise<string|null> {
  return (await run(bin,['--version'],15000)).match(/^codex-cli\s+(\d+\.\d+\.\d+)(?:[-\s]|$)/)?.[1] ?? null
}

/** Prefer the newest official engine. Ties retain the ChatGPT bundle's existing priority. */
async function discoverCodexBin(): Promise<string | null> {
  const candidates = [
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
    '/Applications/Codex.app/Contents/Resources/codex',
    join(HOME, '.local', 'bin', 'codex'),
    ...installedManagedRuntimes(dataDir(),'codex').map(row=>row.path),
    ...((await loginShellPath()).split(':').map((p) => join(p, 'codex')))
  ]
  const paths=[...new Set(candidates)].filter(path=>existsSync(path))
  const versions=await Promise.all(paths.map(async path=>({path,version:await codexVersion(path)})))
  return versions.sort((a,b)=>compareVersions(b.version ?? '',a.version ?? ''))[0]?.path ?? null
}

export function codexBin():Promise<string|null> {return cachedCodexBin ??= discoverCodexBin().catch(()=>null)}
export async function codexEngineVersion():Promise<string|null> {const bin=await codexBin();return bin?codexVersion(bin):null}

/** Codex owns its ChatGPT login. Never inherit an API key or another engine's profile. */
export async function codexEnv(configDir: string | null): Promise<NodeJS.ProcessEnv> {
  const env = await childEnv(null)
  for (const k of Object.keys(env)) {
    if (k.startsWith('OPENAI_') || k.startsWith('CODEX_') || k === 'GROK_HOME' || k === 'XAI_API_KEY') delete env[k]
  }
  env.CODEX_HOME = configDir ?? join(HOME, '.codex')
  return env
}

async function grokVersion(bin: string): Promise<string | null> {
  return (await run(bin, ['--version'], 15000)).match(/^grok\s+(\d+\.\d+\.\d+)(?:[-\s]|$)/i)?.[1] ?? null
}

/** Prefer the newest official Grok binary (managed runtime or user install). */
async function discoverGrokBin(): Promise<string | null> {
  const candidates = [
    ...installedManagedRuntimes(dataDir(), 'grok').map(row => row.path),
    join(HOME, '.grok', 'bin', 'grok'),
    join(HOME, '.local', 'bin', 'grok'),
    '/usr/local/bin/grok',
    '/opt/homebrew/bin/grok',
    ...((await loginShellPath()).split(':').map(p => join(p, 'grok')))
  ]
  const paths = [...new Set(candidates)].filter(path => existsSync(path))
  const versions = (await Promise.all(paths.map(async path => ({ path, version: await grokVersion(path) })))).filter(row => !!row.version)
  return versions.sort((a, b) => compareVersions(b.version ?? '', a.version ?? ''))[0]?.path ?? null
}

export function grokBin(): Promise<string | null> { return cachedGrokBin ??= discoverGrokBin().catch(() => null) }
export async function grokEngineVersion(): Promise<string | null> { const bin = await grokBin(); return bin ? grokVersion(bin) : null }

/**
 * Isolated environment for one `grok` process. Strips Anthropic, OpenAI, Codex, Cursor, and ambient
 * Grok/xAI credentials. Passes `XAI_API_KEY` ONLY when explicitly supplied for an API-key account,
 * and sets `GROK_DISABLE_API_KEY_AUTH=1` for OAuth subscription accounts so they can never fall back to a key.
 */
export async function grokEnv(
  grokHome: string,
  options?: { apiKey?: string; noBrowser?: string; pathPrefix?: string }
): Promise<NodeJS.ProcessEnv> {
  const env = await childEnv(null)
  for (const k of Object.keys(env)) {
    if (k.startsWith('OPENAI_') || k.startsWith('CODEX_') || k.startsWith('GROK_') || k.startsWith('XAI_') || k.startsWith('CURSOR_')) {
      delete env[k]
    }
  }
  const prefixes = [options?.noBrowser, options?.pathPrefix].filter(Boolean)
  if (prefixes.length) env.PATH = [...prefixes, env.PATH ?? ''].filter(Boolean).join(':')
  env.GROK_HOME = grokHome
  env.GROK_DISABLE_AUTOUPDATER = '1'
  if (options?.apiKey) env.XAI_API_KEY = options.apiKey
  else env.GROK_DISABLE_API_KEY_AUTH = '1'
  return env
}
