// One canonical secret-path denylist for every surface that hands a local file to an agent, a web page,
// GitHub or a native viewer. Judges the given path and the file it really opens, case-folded (APFS is
// case-insensitive), and compares (dev, ino) so hard links to protected files never slip through.
import { lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve as resolvePath } from 'node:path'

const fold = (path: string) => path.normalize('NFC').toLowerCase()

/** Directory segments that only ever hold credentials, keys or private engine state. */
const SECRET_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.codex', '.azure', '.password-store', 'keychains'])
/** Two-segment directories (`a/b`) that hold credentials. */
const SECRET_PAIRS = ['.config/gh', '.config/gcloud', '.config/op', '.config/hub', '.config/doctl', '.config/configstore', '.claude/settings.json', '.claude/settings.local.json', '.claude/.credentials.json']
/** Browser profile stores: cookies, saved passwords and site storage of the user's real browsers. */
const BROWSER_PROFILES = [
  'library/application support/google/chrome', 'library/application support/google/chrome beta', 'library/application support/google/chrome canary',
  'library/application support/chromium', 'library/application support/bravesoftware', 'library/application support/arc',
  'library/application support/firefox', 'library/application support/microsoft edge', 'library/application support/vivaldi',
  'library/application support/com.operasoftware.opera', 'library/application support/orion', 'library/safari', 'library/cookies',
  'library/containers/com.apple.safari'
]
const SECRET_NAMES = new Set([
  '.npmrc', '.netrc', '_netrc', '.git-credentials', '.pgpass', '.my.cnf', '.envrc', '.claude.json', '.credentials.json', 'auth.json',
  'credentials', 'credentials.json', 'client_secret.json', 'service-account.json', 'hosts.yml', '.pypirc', '.gem/credentials', '.boto', '.s3cfg',
  'login data', 'login data for account', 'cookies', 'web data', 'key4.db', 'logins.json', 'cookies.sqlite', 'cookies.binarycookies',
  '.zsh_history', '.bash_history', '.sh_history', '.history', '.python_history', '.node_repl_history', '.psql_history', '.mysql_history',
  '.sqlite_history', '.irb_history', '.lesshst', '.viminfo', '.wget-hsts'
])

/** True for credential, key, env, history or browser-profile files judged on one already-normalized path. */
function sensitiveByName(folded: string): boolean {
  const segments = folded.split('/').filter(Boolean)
  const name = segments.at(-1) ?? ''
  if (segments.slice(0, -1).some(segment => SECRET_SEGMENTS.has(segment)) || SECRET_SEGMENTS.has(name)) return true
  const joined = '/' + segments.join('/')
  if (SECRET_PAIRS.some(pair => joined.endsWith('/' + pair) || joined.includes('/' + pair + '/'))) return true
  if (BROWSER_PROFILES.some(profile => joined.includes('/' + profile + '/') || joined.endsWith('/' + profile))) return true
  if (SECRET_NAMES.has(name)) return true
  if (name === '.env' || name.startsWith('.env.') || name.endsWith('.env')) return true
  if (/\.(?:pem|key|p8|p12|pfx|jks|keystore|kdbx|keychain|keychain-db|ppk|asc|gpg|ovpn|mobileprovision)$/.test(name)) return true
  if (/^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\.|$)/.test(name)) return true
  if (/(?:\.vault\.json|-oauth-token|_history)$/.test(name)) return true
  return false
}

const identity = (path: string): string | undefined => {
  try { const s = lstatSync(path); return s.isSymbolicLink() ? undefined : `${s.dev}:${s.ino}` } catch { return undefined }
}
const real = (path: string): string => { try { return realpathSync.native(path) } catch { return path } }
const within = (candidate: string, root: string) => candidate === root || candidate.startsWith(root.endsWith('/') ? root : root + '/')

export interface SensitivePathOptions {
  /** Protected directories (anything inside is refused), e.g. Apex data, profiles, runtime tokens. */
  protectedDirs?: readonly string[]
  /** Home folder whose root dotfiles are judged; defaults to the current user. */
  home?: string
}

/**
 * Canonical secret-path check. `extraProtected` lists individual protected files (vaults, tokens): matched by
 * folded path, by the file they really are, and by (dev, ino) so a hard link cannot alias them.
 */
export function isSensitivePath(resolvedPath: string, extraProtected: readonly string[] = [], options: SensitivePathOptions = {}): boolean {
  if (typeof resolvedPath !== 'string' || !resolvedPath || resolvedPath.includes('\0')) return true
  const normal = resolvePath(resolvedPath)
  const candidates = [...new Set([normal, real(normal)].map(fold))]
  if (candidates.some(sensitiveByName)) return true
  const dirs = [...new Set((options.protectedDirs ?? []).filter(Boolean).flatMap(dir => [resolvePath(dir), real(resolvePath(dir))]).map(fold))]
  if (candidates.some(candidate => dirs.some(dir => within(candidate, dir)))) return true
  const files = extraProtected.filter(Boolean)
  const guarded = new Set(files.flatMap(file => [resolvePath(file), real(resolvePath(file))]).map(fold))
  if (candidates.some(candidate => guarded.has(candidate))) return true
  const own = identity(real(normal))
  if (own && files.some(file => identity(real(resolvePath(file))) === own)) return true
  const home = fold(options.home ?? homedir())
  // Any dotfile directly in a home ending in "rc" or "credentials" is configuration that often embeds tokens.
  if (candidates.some(candidate => within(candidate, home) && /^\/\.[^/]*(?:credentials|token|secret)[^/]*$/.test(candidate.slice(home.length)))) return true
  return false
}

/** User-facing refusal shared by every caller. */
export const SENSITIVE_PATH_MESSAGE = 'Fichier sensible refusé : clés, identifiants, historiques, profils de navigateur ou données privées d’Apex.'
