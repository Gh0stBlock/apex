import { linkLocalHost } from './browser'

export type VaultFillField = 'username' | 'password' | 'totp'

export interface VaultEntrySummary {
  id: string
  label: string
  domains: string[]
  username: string
  loginUrl?: string
  notes?: string
  allowSubdomains: boolean
  hasPassword: boolean
  hasTotp: boolean
  createdAt: number
  updatedAt: number
  lastUsedAt?: number
  /** The conversation whose agent saved it. Gone once the user edits the entry. */
  savedBy?: string
}

export interface VaultEntryInput {
  label?: string
  domains: string[] | string
  username: string
  password?: string
  totpSecret?: string | null
  loginUrl?: string | null
  notes?: string | null
  allowSubdomains?: boolean
}

export interface VaultStatus {
  available: boolean
  count: number
  touchIdAvailable: boolean
  reason?: string
}

export interface VaultImportResult {
  imported: number
  updated: number
  skipped: number
  invalid: number
}

export interface VaultTotpCode {
  code: string
  remainingSeconds: number
  period: number
}

export interface VaultRevealResult {
  password: string
  totpSecret?: string
  totp?: VaultTotpCode
}

export interface VaultFillResult {
  entryId: string
  label: string
  origin: string
  filled: VaultFillField[]
  submitted: boolean
  note?: string
}

/** A login an agent needs, shown as a pop-up. It names the site only: the secret never travels here. */
export interface VaultRequest {
  id: string
  conversationId: string
  conversationTitle: string
  label: string
  domains: string[]
  loginUrl?: string
  reason?: string
  /** Already known by the agent: the user only types the password. */
  username?: string
  /** A saved login whose password would also serve this site: one click, nothing to type. Read from the vault, not from the agent. */
  reuse?: { entryId: string; label: string; username: string }
}

/** Either the click on a saved login (the id of the one that was shown), or what the user typed. */
export type VaultRequestAnswer = { reuse: string } | VaultTypedLogin

/** What the user typed in the pop-up; name and site only when they changed them. */
export interface VaultTypedLogin {
  username: string
  password: string
  totpSecret?: string
  label?: string
  domains?: string
  allowSubdomains?: boolean
}

export interface ParsedTotpConfig {
  secret: string
  digits: 6 | 8
  period: number
  algorithm: 'SHA1' | 'SHA256' | 'SHA512'
}

export interface TargetOriginInfo {
  origin: string
  hostname: string
  port: string
  hostWithPort: string
}

/**
 * Public multi-label suffixes and multi-tenant hosting domains where matching arbitrary subdomains
 * would let an unrelated tenant steal credentials (e.g. evil.vercel.app vs myapp.vercel.app).
 */
const NO_WILDCARD_DOMAINS = new Set([
  'co.uk', 'org.uk', 'gov.uk', 'ac.uk', 'me.uk', 'net.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.jp', 'ne.jp', 'or.jp', 'go.jp', 'ac.jp',
  'com.br', 'net.br', 'org.br', 'gov.br',
  'co.nz', 'org.nz', 'govt.nz', 'com.sg', 'com.hk', 'com.tw', 'com.mx', 'com.ar', 'co.in', 'co.kr', 'co.za',
  'gouv.fr', 'asso.fr', 'com.cn', 'com.es', 'com.tr', 'com.pl', 'com.ua',
  'vercel.app', 'netlify.app', 'github.io', 'gitlab.io', 'pages.dev', 'workers.dev',
  'herokuapp.com', 'appspot.com', 'web.app', 'firebaseapp.com', 'fly.dev', 'railway.app',
  'onrender.com', 'cloudfront.net', 'amazonaws.com', 'azurewebsites.net', 'replit.app',
  'ngrok.io', 'ngrok-free.app', 'trycloudflare.com', 'supabase.co', 'deno.dev', 'surge.sh', 'glitch.me'
])

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/

export function isLocalHost(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/\.$/, '')
  return LOCAL_HOSTS.has(clean)
}

export function isIpHost(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return IPV4_RE.test(clean) || clean.includes(':')
}

/** Whether a saved domain may safely match subdomains (e.g. app.example.com for example.com). */
export function canMatchSubdomains(domain: string): boolean {
  const clean = domain.trim().toLowerCase()
  if (!clean || clean.includes(':') || clean.startsWith('[')) return false
  if (isLocalHost(clean) || isIpHost(clean)) return false
  const parts = clean.split('.').filter(Boolean)
  if (parts.length < 2) return false
  if (NO_WILDCARD_DOMAINS.has(clean)) return false
  return true
}

/**
 * Normalize a user-supplied domain or URL into a canonical host (or host:port when non-default).
 * Throws on invalid, credential-bearing, or link-local metadata hosts.
 */
export function normalizeVaultDomain(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 2048 || /[\s\u0000-\u001f]/.test(trimmed)) {
    throw new Error('Domaine invalide.')
  }
  const withoutWildcard = trimmed.replace(/^\*\./, '')
  const withScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(withoutWildcard)
    ? withoutWildcard
    : `https://${withoutWildcard}`
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    throw new Error(`Domaine ou adresse invalide : ${trimmed.slice(0, 80)}`)
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Seuls les sites HTTP (localhost) et HTTPS sont pris en charge.')
  }
  if (url.username || url.password) {
    throw new Error('Ne mets pas d’identifiants dans l’adresse du site.')
  }
  let hostname = url.hostname.toLowerCase().replace(/\.$/, '')
  if (!hostname || hostname.length > 253) throw new Error('Domaine invalide.')
  if (linkLocalHost(hostname)) throw new Error('Adresse réseau réservée refusée.')
  if (!isLocalHost(hostname) && !isIpHost(hostname) && !hostname.includes('.')) {
    throw new Error(`Domaine incomplet : ${trimmed.slice(0, 80)}`)
  }
  // Normalize leading www. on standard domains so www.example.com also covers example.com.
  if (hostname.startsWith('www.') && !isIpHost(hostname)) {
    const bare = hostname.slice(4)
    if (bare.includes('.') && !NO_WILDCARD_DOMAINS.has(bare)) hostname = bare
  }
  const port = url.port
  return port ? `${hostname}:${port}` : hostname
}

export function parseVaultDomains(input: string[] | string): string[] {
  const parts = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[\n,;]+/)
      : []
  const unique: string[] = []
  for (const part of parts) {
    const trimmed = String(part ?? '').trim()
    if (!trimmed) continue
    const normalized = normalizeVaultDomain(trimmed)
    if (!unique.includes(normalized)) unique.push(normalized)
    if (unique.length > 10) throw new Error('10 domaines maximum par entrée.')
  }
  if (!unique.length) throw new Error('Indique au moins un domaine ou une adresse de site.')
  return unique
}

/** Tool parameters that carry secrets. Their names are unique so they can be hidden wherever they show. */
export const VAULT_PASSWORD_ARG = 'vault_password'
export const VAULT_TOTP_ARG = 'totp_secret'
const HIDDEN_PASSWORD = '••••••••'

/** A tool's parameters as they may be shown, stored or handed over: never the password or 2FA secret an agent saves. */
export function hideVaultPassword<T>(input: T): T {
  const json = JSON.stringify(input)
  if (!json || (!json.includes(VAULT_PASSWORD_ARG) && !json.includes(VAULT_TOTP_ARG))) return input
  // Some engines pass the parameters as JSON text inside a string.
  return JSON.parse(json, (key, value) => (key === VAULT_PASSWORD_ARG || key === VAULT_TOTP_ARG) ? HIDDEN_PASSWORD
    : typeof value === 'string'
      ? value.replace(/("(?:vault_password|totp_secret)"\s*:\s*")(?:[^"\\]|\\.)*("|$)/g, `$1${HIDDEN_PASSWORD}$2`)
      : value) as T
}

/** Validate an optional login URL saved for quick navigation. */
export function normalizeLoginUrl(raw: string | null | undefined): string | undefined {
  if (raw == null) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const candidate = /^[a-z][a-z\d+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : /^(localhost|127\.0\.0\.1)(:|\/|$)/i.test(trimmed)
      ? `http://${trimmed}`
      : `https://${trimmed}`
  let url: URL
  try {
    url = new URL(candidate)
  } catch {
    throw new Error('Adresse de connexion invalide.')
  }
  if (url.username || url.password) throw new Error('Ne mets pas d’identifiants dans l’URL de connexion.')
  if (linkLocalHost(url.hostname)) throw new Error('Adresse réseau réservée refusée.')
  if (url.protocol === 'https:') return url.href.slice(0, 2048)
  if (url.protocol === 'http:' && isLocalHost(url.hostname)) return url.href.slice(0, 2048)
  throw new Error('L’URL de connexion doit utiliser HTTPS (ou HTTP sur localhost).')
}

/**
 * Extract the security origin of a browser tab/frame eligible for credential injection.
 * Strictly requires HTTPS, or HTTP on loopback (localhost / 127.0.0.1 / [::1]).
 */
export function vaultTargetOrigin(urlString: string | undefined): TargetOriginInfo | null {
  if (typeof urlString !== 'string' || !urlString.trim()) return null
  let url: URL
  try {
    url = new URL(urlString)
  } catch {
    return null
  }
  if (url.username || url.password) return null
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '')
  if (!hostname || linkLocalHost(hostname)) return null
  const allowedProtocol = url.protocol === 'https:' || (url.protocol === 'http:' && isLocalHost(hostname))
  if (!allowedProtocol) return null
  const port = url.port
  return {
    origin: url.origin,
    hostname,
    port,
    hostWithPort: port ? `${hostname}:${port}` : hostname
  }
}

/** Strict origin/domain match between a saved vault entry and a live browser URL. */
export function vaultEntryMatchesUrl(
  entry: Pick<VaultEntrySummary, 'domains' | 'allowSubdomains'>,
  urlString: string | undefined
): boolean {
  const target = vaultTargetOrigin(urlString)
  if (!target) return false
  for (const domain of entry.domains) {
    const saved = domain.toLowerCase()
    if (!saved) continue
    // IPv6 bracketed host with optional port, or hostname:port.
    const hasExplicitPort = saved.startsWith('[')
      ? /\]:\d+$/.test(saved)
      : saved.includes(':')
    if (hasExplicitPort) {
      if (target.hostWithPort === saved) return true
      continue
    }
    if (target.hostname === saved) return true
    if (entry.allowSubdomains && canMatchSubdomains(saved) && target.hostname.endsWith(`.${saved}`)) {
      return true
    }
  }
  return false
}

/** Parse a Base32 TOTP secret or otpauth://totp/... URI into a canonical TOTP config. */
export function parseTotpConfig(raw: string): ParsedTotpConfig {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 1024) throw new Error('Secret 2FA (TOTP) invalide.')
  let secret = trimmed
  let digits: 6 | 8 = 6
  let period = 30
  let algorithm: 'SHA1' | 'SHA256' | 'SHA512' = 'SHA1'

  if (/^otpauth:\/\//i.test(trimmed)) {
    let url: URL
    try {
      url = new URL(trimmed)
    } catch {
      throw new Error('URI otpauth:// invalide.')
    }
    if (url.hostname.toLowerCase() !== 'totp') {
      throw new Error('Seuls les codes TOTP (otpauth://totp/...) sont pris en charge.')
    }
    secret = url.searchParams.get('secret') ?? ''
    const d = Number(url.searchParams.get('digits') ?? 6)
    if (d === 6 || d === 8) digits = d
    else throw new Error('Nombre de chiffres TOTP non pris en charge (6 ou 8).')
    const p = Number(url.searchParams.get('period') ?? 30)
    if (Number.isInteger(p) && p >= 15 && p <= 120) period = p
    else throw new Error('Période TOTP invalide (15 à 120 s).')
    const alg = (url.searchParams.get('algorithm') ?? 'SHA1').toUpperCase().replace(/[^A-Z0-9]/g, '')
    if (alg === 'SHA1' || alg === 'SHA256' || alg === 'SHA512') algorithm = alg
    else throw new Error('Algorithme TOTP non pris en charge (SHA1, SHA256 ou SHA512).')
  }

  const normalizedSecret = secret.replace(/[\s-]+/g, '').toUpperCase().replace(/=+$/, '')
  if (normalizedSecret.length < 8 || normalizedSecret.length > 512 || !/^[A-Z2-7]+$/.test(normalizedSecret)) {
    throw new Error('Secret 2FA Base32 invalide (caractères A-Z et 2-7 attendus).')
  }
  return { secret: normalizedSecret, digits, period, algorithm }
}

/** Serialize a parsed TOTP config back into a compact canonical form for encrypted storage. */
export function serializeTotpConfig(config: ParsedTotpConfig): string {
  if (config.digits === 6 && config.period === 30 && config.algorithm === 'SHA1') return config.secret
  return `otpauth://totp/Apex?secret=${config.secret}&digits=${config.digits}&period=${config.period}&algorithm=${config.algorithm}`
}

const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ'
const LOWER = 'abcdefghijkmnopqrstuvwxyz'
const DIGITS = '23456789'
const SYMBOLS = '!@#$%^&*()-_=+[]{}'
const ALL_CHARS = UPPER + LOWER + DIGITS + SYMBOLS

function randomIndex(max: number): number {
  const buf = new Uint32Array(1)
  const limit = Math.floor(0x100000000 / max) * max
  while (true) {
    globalThis.crypto.getRandomValues(buf)
    if (buf[0] < limit) return buf[0] % max
  }
}

/** Generate a strong random password with guaranteed character class diversity and no modulo bias. */
export function generateVaultPassword(length = 20, symbols = true): string {
  const size = Math.max(12, Math.min(64, Math.round(length)))
  const chars = [
    UPPER[randomIndex(UPPER.length)],
    LOWER[randomIndex(LOWER.length)],
    DIGITS[randomIndex(DIGITS.length)],
    ...(symbols ? [SYMBOLS[randomIndex(SYMBOLS.length)]] : [])
  ]
  const all = symbols ? ALL_CHARS : UPPER + LOWER + DIGITS
  while (chars.length < size) chars.push(all[randomIndex(all.length)])
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomIndex(i + 1)
    ;[chars[i], chars[j]] = [chars[j], chars[i]]
  }
  return chars.join('')
}

/** Parse RFC 4180 CSV text into rows of strings (handles quoted commas, quotes, newlines and BOM). */
function parseCsvRows(text: string): string[][] {
  const source = text.replace(/^\uFEFF/, '')
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') { field += '"'; i++ }
        else inQuotes = false
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"' && !field) { inQuotes = true; continue }
    if (ch === ',') { row.push(field); field = ''; continue }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && source[i + 1] === '\n') i++
      row.push(field); field = ''
      if (row.some(cell => cell.length > 0)) rows.push(row)
      row = []
      if (rows.length >= 2001) break
      continue
    }
    field += ch
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    if (row.some(cell => cell.length > 0)) rows.push(row)
  }
  return rows
}

export interface ParsedCsvVaultRow {
  label: string
  domains: string[]
  username: string
  password: string
  loginUrl?: string
  notes?: string
  totpSecret?: string
}

/**
 * Parse password exports from Apple Passwords, Chrome/Brave/Edge, Bitwarden, 1Password and KeePassXC.
 */
export function parseVaultCsv(csvText: string): { entries: ParsedCsvVaultRow[]; invalid: number } {
  if (typeof csvText !== 'string' || !csvText.trim()) return { entries: [], invalid: 0 }
  const rows = parseCsvRows(csvText)
  if (rows.length < 2) return { entries: [], invalid: 0 }

  const headers = rows[0].map(h => h.trim().toLowerCase().replace(/[\s_-]+/g, ''))
  const col = (...names: string[]) => headers.findIndex(h => names.includes(h))

  const titleCol = col('title', 'name', 'service', 'site')
  const urlCol = col('url', 'urls', 'website', 'origin', 'loginuri', 'uri', 'host', 'domain')
  const userCol = col('username', 'user', 'loginusername', 'login', 'email', 'account')
  const passCol = col('password', 'pass', 'loginpassword')
  const notesCol = col('notes', 'note', 'extra', 'comment', 'comments')
  const totpCol = col('otpauth', 'totp', 'logintotp', 'otp', '2fa', 'onetimepassword')

  if (urlCol < 0 || passCol < 0) {
    throw new Error('Format CSV non reconnu : colonnes URL et Password attendues (Apple Passwords, Chrome, Bitwarden, 1Password ou KeePassXC).')
  }

  const entries: ParsedCsvVaultRow[] = []
  let invalid = 0

  for (const row of rows.slice(1, 2001)) {
    const rawUrl = (row[urlCol] ?? '').trim()
    const password = row[passCol] ?? ''
    const username = (userCol >= 0 ? row[userCol] ?? '' : '').trim()
    const rawTitle = (titleCol >= 0 ? row[titleCol] ?? '' : '').trim()
    const rawNotes = (notesCol >= 0 ? row[notesCol] ?? '' : '').trim()
    const rawTotp = (totpCol >= 0 ? row[totpCol] ?? '' : '').trim()

    if (!rawUrl || (!password && !username)) { invalid++; continue }
    try {
      const domains = parseVaultDomains(rawUrl.split(/[\s,;]+/).filter(Boolean))
      let loginUrl: string | undefined
      const firstUrl = rawUrl.split(/[\s,;]+/).find(Boolean)
      if (firstUrl && /^https?:\/\//i.test(firstUrl)) {
        try { loginUrl = normalizeLoginUrl(firstUrl) } catch { loginUrl = undefined }
      }
      let totpSecret: string | undefined
      if (rawTotp) {
        try { totpSecret = serializeTotpConfig(parseTotpConfig(rawTotp)) } catch { totpSecret = undefined }
      }
      entries.push({
        label: (rawTitle || domains[0]).slice(0, 100),
        domains,
        username: username.slice(0, 320),
        password: password.slice(0, 4096),
        ...(loginUrl ? { loginUrl } : {}),
        ...(rawNotes ? { notes: rawNotes.slice(0, 500) } : {}),
        ...(totpSecret ? { totpSecret } : {})
      })
    } catch {
      invalid++
    }
  }
  return { entries, invalid }
}
