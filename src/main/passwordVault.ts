// Local password vault backed by the OS keychain (Electron safeStorage) + per-entry AES-256-GCM
// with domain-bound AAD. Plaintext secrets never cross into LLM tool results or renderer list state.
import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from './atomicFile'
import {
  normalizeLoginUrl,
  parseTotpConfig,
  parseVaultCsv,
  parseVaultDomains,
  serializeTotpConfig,
  vaultEntryMatchesUrl,
  type VaultEntryInput,
  type VaultEntrySummary,
  type VaultImportResult,
  type VaultRevealResult,
  type VaultStatus,
  type VaultTotpCode
} from '../shared/passwordVault'

export interface VaultKeyStorage {
  isEncryptionAvailable(): boolean
  encryptString(value: string): Buffer
  decryptString(value: Buffer): string
}

interface SealedBlob {
  iv: string
  tag: string
  data: string
}

interface StoredVaultEntry extends VaultEntrySummary {
  sealed: SealedBlob
}

interface StoredVaultFile {
  version: 1
  masterKey: string
  entries: StoredVaultEntry[]
}

interface EntrySecrets {
  password: string
  totpSecret?: string
}

const MAX_FILE_BYTES = 4 * 1024 * 1024
const MAX_ENTRIES = 1000
const ENTRY_ID_RE = /^pw-[a-f0-9-]{36}$/
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

function decodeBase32(input: string): Buffer {
  const clean = input.replace(/[\s=-]+/g, '').toUpperCase()
  let bits = 0
  let value = 0
  const out: number[] = []
  for (const char of clean) {
    const idx = BASE32_ALPHABET.indexOf(char)
    if (idx < 0) throw new Error('Secret Base32 invalide.')
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  if (!out.length) throw new Error('Secret Base32 vide.')
  return Buffer.from(out)
}

/** RFC 6238 / RFC 4226 TOTP computation using Node's native crypto HMAC. */
export function computeTotp(rawSecret: string, nowMs = Date.now()): VaultTotpCode {
  const cfg = parseTotpConfig(rawSecret)
  const key = decodeBase32(cfg.secret)
  try {
    const epochSeconds = Math.floor(nowMs / 1000)
    const counter = Math.floor(epochSeconds / cfg.period)
    const counterBuf = Buffer.alloc(8)
    counterBuf.writeBigUInt64BE(BigInt(counter))
    const algo = cfg.algorithm === 'SHA256' ? 'sha256' : cfg.algorithm === 'SHA512' ? 'sha512' : 'sha1'
    const digest = createHmac(algo, key).update(counterBuf).digest()
    const offset = digest[digest.length - 1] & 0x0f
    const binary =
      ((digest[offset] & 0x7f) << 24) |
      ((digest[offset + 1] & 0xff) << 16) |
      ((digest[offset + 2] & 0xff) << 8) |
      (digest[offset + 3] & 0xff)
    const mod = 10 ** cfg.digits
    const code = String(binary % mod).padStart(cfg.digits, '0')
    const remainingSeconds = cfg.period - (epochSeconds % cfg.period)
    return { code, remainingSeconds, period: cfg.period }
  } finally {
    key.fill(0)
  }
}

function entryAad(id: string, domains: readonly string[]): Buffer {
  return Buffer.from(`apex-vault:v1:${id}:${domains.join(',')}`, 'utf8')
}

function sealSecrets(vmk: Buffer, id: string, domains: readonly string[], secrets: EntrySecrets): SealedBlob {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', vmk, iv)
  cipher.setAAD(entryAad(id, domains))
  const plain = Buffer.from(JSON.stringify(secrets), 'utf8')
  try {
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()])
    const tag = cipher.getAuthTag()
    return { iv: iv.toString('base64'), tag: tag.toString('base64'), data: encrypted.toString('base64') }
  } finally {
    plain.fill(0)
  }
}

function unsealSecrets(vmk: Buffer, id: string, domains: readonly string[], blob: SealedBlob): EntrySecrets {
  const iv = Buffer.from(blob.iv, 'base64')
  const tag = Buffer.from(blob.tag, 'base64')
  const data = Buffer.from(blob.data, 'base64')
  if (iv.length !== 12 || tag.length !== 16) throw new Error('Entrée du coffre corrompue.')
  const decipher = createDecipheriv('aes-256-gcm', vmk, iv)
  decipher.setAAD(entryAad(id, domains))
  decipher.setAuthTag(tag)
  const plain = Buffer.concat([decipher.update(data), decipher.final()])
  try {
    const parsed = JSON.parse(plain.toString('utf8')) as Partial<EntrySecrets>
    if (typeof parsed.password !== 'string') throw new Error('Format de secret invalide.')
    return {
      password: parsed.password,
      ...(typeof parsed.totpSecret === 'string' && parsed.totpSecret ? { totpSecret: parsed.totpSecret } : {})
    }
  } finally {
    plain.fill(0)
  }
}

function toSummary(entry: StoredVaultEntry): VaultEntrySummary {
  const { sealed: _sealed, ...summary } = entry
  return { ...summary, domains: [...summary.domains] }
}

function isValidStoredEntry(raw: unknown): raw is StoredVaultEntry {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const e = raw as Record<string, unknown>
  const s = e.sealed as Record<string, unknown> | undefined
  return (
    typeof e.id === 'string' && ENTRY_ID_RE.test(e.id) &&
    typeof e.label === 'string' && e.label.length > 0 && e.label.length <= 120 &&
    Array.isArray(e.domains) && e.domains.length > 0 && e.domains.length <= 10 &&
    e.domains.every(d => typeof d === 'string' && d.length > 0 && d.length <= 260) &&
    typeof e.username === 'string' && e.username.length <= 320 &&
    typeof e.allowSubdomains === 'boolean' &&
    typeof e.hasPassword === 'boolean' &&
    typeof e.hasTotp === 'boolean' &&
    typeof e.createdAt === 'number' && typeof e.updatedAt === 'number' &&
    (e.savedBy === undefined || typeof e.savedBy === 'string') &&
    !!s && typeof s.iv === 'string' && typeof s.tag === 'string' && typeof s.data === 'string'
  )
}

export class PasswordVault {
  readonly file: string

  constructor(private directory: string, private storage: VaultKeyStorage, private now: () => number = () => Date.now()) {
    this.file = join(directory, 'passwords.vault.json')
  }

  private ensureEncrypted(): void {
    if (!this.storage.isEncryptionAvailable()) {
      throw new Error('Le chiffrement local via le Trousseau macOS est indisponible. Aucun mot de passe n’est stocké en clair.')
    }
  }

  private ensureDirectory(): void {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    if (lstatSync(this.directory).isSymbolicLink()) throw new Error('Dossier du coffre invalide.')
    chmodSync(this.directory, 0o700)
  }

  private loadRaw(): StoredVaultFile | null {
    this.ensureDirectory()
    if (!existsSync(this.file)) return null
    const stat = lstatSync(this.file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_FILE_BYTES) {
      throw new Error('Coffre de mots de passe invalide. Il a été conservé.')
    }
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<StoredVaultFile>
      if (
        parsed.version !== 1 ||
        typeof parsed.masterKey !== 'string' || !parsed.masterKey || parsed.masterKey.length > 16384 ||
        !Array.isArray(parsed.entries) || parsed.entries.length > MAX_ENTRIES ||
        !parsed.entries.every(isValidStoredEntry)
      ) {
        throw new Error('Format invalide')
      }
      return { version: 1, masterKey: parsed.masterKey, entries: parsed.entries.map(e => ({ ...e, domains: [...e.domains], sealed: { ...e.sealed } })) }
    } catch {
      throw new Error('Coffre de mots de passe illisible. Il a été conservé.')
    }
  }

  private writeRaw(data: StoredVaultFile): void {
    this.ensureDirectory()
    writeJsonAtomic(this.file, data, { durable: true })
    chmodSync(this.file, 0o600)
  }

  private withMasterKey<T>(data: StoredVaultFile, fn: (vmk: Buffer) => T): T {
    this.ensureEncrypted()
    let vmk: Buffer
    try {
      const raw = this.storage.decryptString(Buffer.from(data.masterKey, 'base64'))
      vmk = Buffer.from(raw, 'base64')
      if (vmk.length !== 32) throw new Error('bad key length')
    } catch {
      throw new Error('Impossible de déverrouiller la clé du coffre via le Trousseau macOS. Le fichier est conservé.')
    }
    try {
      return fn(vmk)
    } finally {
      vmk.fill(0)
    }
  }

  private loadOrCreate(): StoredVaultFile {
    const existing = this.loadRaw()
    if (existing) return existing
    this.ensureEncrypted()
    const vmk = randomBytes(32)
    try {
      const sealedMaster = this.storage.encryptString(vmk.toString('base64')).toString('base64')
      return { version: 1, masterKey: sealedMaster, entries: [] }
    } finally {
      vmk.fill(0)
    }
  }

  status(touchIdAvailable = false): VaultStatus {
    const available = this.storage.isEncryptionAvailable()
    if (!available) {
      return { available: false, count: 0, touchIdAvailable: false, reason: 'Chiffrement Trousseau macOS indisponible.' }
    }
    try {
      const data = this.loadRaw()
      return { available: true, count: data?.entries.length ?? 0, touchIdAvailable }
    } catch (error) {
      return { available: false, count: 0, touchIdAvailable, reason: (error as Error).message }
    }
  }

  /** Metadata-only listing. Never exposes passwords or TOTP secrets. */
  list(query?: string): VaultEntrySummary[] {
    const data = this.loadRaw()
    if (!data) return []
    const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
    const list = data.entries.map(toSummary)
    const filtered = needle
      ? list.filter(e =>
          e.label.toLowerCase().includes(needle) ||
          e.username.toLowerCase().includes(needle) ||
          e.domains.some(d => d.toLowerCase().includes(needle)) ||
          (e.notes?.toLowerCase().includes(needle) ?? false)
        )
      : list
    return filtered.sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) || a.label.localeCompare(b.label))
  }

  matchingUrl(url: string | undefined): VaultEntrySummary[] {
    if (!url) return []
    const data = this.loadRaw()
    if (!data) return []
    return data.entries
      .filter(entry => vaultEntryMatchesUrl(entry, url))
      .map(toSummary)
      .sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) || a.label.localeCompare(b.label))
  }

  getSummary(id: string): VaultEntrySummary | undefined {
    if (!ENTRY_ID_RE.test(id)) return undefined
    const entry = this.loadRaw()?.entries.find(e => e.id === id)
    return entry ? toSummary(entry) : undefined
  }

  /** `savedBy`: the conversation whose agent adds it, without the user typing it. */
  add(input: VaultEntryInput, savedBy?: string): VaultEntrySummary {
    const data = this.loadOrCreate()
    if (data.entries.length >= MAX_ENTRIES) throw new Error(`Limite atteinte (${MAX_ENTRIES} entrées maximum).`)
    const domains = parseVaultDomains(input.domains)
    const username = String(input.username ?? '').trim()
    if (username.length > 320) throw new Error('Identifiant trop long (320 caractères maximum).')
    const password = typeof input.password === 'string' ? input.password : ''
    if (password.length > 4096) throw new Error('Mot de passe trop long.')
    if (!username && !password) throw new Error('Indique un identifiant ou un mot de passe.')
    const rawTotp = typeof input.totpSecret === 'string' ? input.totpSecret.trim() : ''
    const totpSecret = rawTotp ? serializeTotpConfig(parseTotpConfig(rawTotp)) : undefined
    const label = (typeof input.label === 'string' ? input.label.trim() : '') || domains[0]
    if (label.length > 120) throw new Error('Nom trop long (120 caractères maximum).')
    const loginUrl = normalizeLoginUrl(input.loginUrl)
    const notes = typeof input.notes === 'string' && input.notes.trim() ? input.notes.trim().slice(0, 500) : undefined
    const allowSubdomains = input.allowSubdomains !== false
    const now = this.now()
    const id = `pw-${randomUUID()}`

    const entry = this.withMasterKey(data, vmk => {
      const sealed = sealSecrets(vmk, id, domains, { password, ...(totpSecret ? { totpSecret } : {}) })
      return {
        id,
        label,
        domains,
        username,
        ...(loginUrl ? { loginUrl } : {}),
        ...(notes ? { notes } : {}),
        allowSubdomains,
        hasPassword: password.length > 0,
        hasTotp: !!totpSecret,
        createdAt: now,
        updatedAt: now,
        ...(savedBy ? { savedBy } : {}),
        sealed
      } satisfies StoredVaultEntry
    })
    data.entries.push(entry)
    this.writeRaw(data)
    return toSummary(entry)
  }

  /** Without `savedBy`, the entry becomes the user's own and no agent can change it any more. */
  update(id: string, patch: Partial<VaultEntryInput>, savedBy?: string): VaultEntrySummary {
    if (!ENTRY_ID_RE.test(id)) throw new Error('Entrée introuvable.')
    const data = this.loadRaw()
    if (!data) throw new Error('Entrée introuvable.')
    const index = data.entries.findIndex(e => e.id === id)
    if (index < 0) throw new Error('Entrée introuvable.')
    const prev = data.entries[index]

    const domains = patch.domains !== undefined ? parseVaultDomains(patch.domains) : [...prev.domains]
    const username = patch.username !== undefined ? String(patch.username).trim() : prev.username
    if (username.length > 320) throw new Error('Identifiant trop long.')
    const label = patch.label !== undefined ? (String(patch.label).trim() || domains[0]) : prev.label
    if (label.length > 120) throw new Error('Nom trop long.')
    const loginUrl = patch.loginUrl !== undefined ? normalizeLoginUrl(patch.loginUrl) : prev.loginUrl
    const notes = patch.notes !== undefined
      ? (typeof patch.notes === 'string' && patch.notes.trim() ? patch.notes.trim().slice(0, 500) : undefined)
      : prev.notes
    const allowSubdomains = patch.allowSubdomains !== undefined ? patch.allowSubdomains === true : prev.allowSubdomains

    const updated = this.withMasterKey(data, vmk => {
      // Unseal using the previous AAD, then re-seal with fresh IV and the new domains AAD.
      const prevSecrets = unsealSecrets(vmk, prev.id, prev.domains, prev.sealed)
      const nextPassword = patch.password !== undefined ? String(patch.password) : prevSecrets.password
      if (nextPassword.length > 4096) throw new Error('Mot de passe trop long.')
      let nextTotp = prevSecrets.totpSecret
      if (patch.totpSecret !== undefined) {
        const raw = typeof patch.totpSecret === 'string' ? patch.totpSecret.trim() : ''
        nextTotp = raw ? serializeTotpConfig(parseTotpConfig(raw)) : undefined
      }
      if (!username && !nextPassword) throw new Error('Indique un identifiant ou un mot de passe.')
      const sealed = sealSecrets(vmk, prev.id, domains, { password: nextPassword, ...(nextTotp ? { totpSecret: nextTotp } : {}) })
      return {
        id: prev.id,
        label,
        domains,
        username,
        ...(loginUrl ? { loginUrl } : {}),
        ...(notes ? { notes } : {}),
        allowSubdomains,
        hasPassword: nextPassword.length > 0,
        hasTotp: !!nextTotp,
        createdAt: prev.createdAt,
        updatedAt: this.now(),
        ...(prev.lastUsedAt ? { lastUsedAt: prev.lastUsedAt } : {}),
        ...(savedBy ? { savedBy } : {}),
        sealed
      } satisfies StoredVaultEntry
    })

    data.entries[index] = updated
    this.writeRaw(data)
    return toSummary(updated)
  }

  /**
   * After the user's click: the password of this login also serves another site. The same account keeps one entry, so one
   * password to maintain; otherwise the password goes into a new one. A 2FA secret never follows it to the new site.
   */
  share(id: string, input: Pick<VaultEntryInput, 'label' | 'loginUrl' | 'username'> & { domains: string[] }, sameAccount: boolean): VaultEntrySummary {
    const source = this.getSummary(id)
    if (!source?.hasPassword) throw new Error('Aucun mot de passe enregistré sous cet identifiant d’entrée.')
    if (sameAccount && !source.hasTotp && source.username.toLowerCase() === input.username.toLowerCase() && source.domains.length + input.domains.length <= 10) {
      return this.update(id, { domains: [...source.domains, ...input.domains] }, source.savedBy)
    }
    return this.add({ ...input, password: this.revealSecret(id).password })
  }

  remove(id: string): boolean {
    if (!ENTRY_ID_RE.test(id)) return false
    const data = this.loadRaw()
    if (!data) return false
    const next = data.entries.filter(e => e.id !== id)
    if (next.length === data.entries.length) return false
    data.entries = next
    this.writeRaw(data)
    return true
  }

  /** Reveal plaintext secret: for the local user UI (always gate with Touch ID in the caller), or to stay inside the vault. */
  revealSecret(id: string): VaultRevealResult {
    if (!ENTRY_ID_RE.test(id)) throw new Error('Entrée introuvable.')
    const data = this.loadRaw()
    const entry = data?.entries.find(e => e.id === id)
    if (!data || !entry) throw new Error('Entrée introuvable.')
    return this.withMasterKey(data, vmk => {
      const secrets = unsealSecrets(vmk, entry.id, entry.domains, entry.sealed)
      return {
        password: secrets.password,
        ...(secrets.totpSecret ? { totpSecret: secrets.totpSecret, totp: computeTotp(secrets.totpSecret, this.now()) } : {})
      }
    })
  }

  /** Compute current 2FA TOTP code for an entry without returning the seed. */
  currentTotp(id: string): VaultTotpCode | null {
    if (!ENTRY_ID_RE.test(id)) throw new Error('Entrée introuvable.')
    const data = this.loadRaw()
    const entry = data?.entries.find(e => e.id === id)
    if (!data || !entry) throw new Error('Entrée introuvable.')
    if (!entry.hasTotp) return null
    return this.withMasterKey(data, vmk => {
      const secrets = unsealSecrets(vmk, entry.id, entry.domains, entry.sealed)
      return secrets.totpSecret ? computeTotp(secrets.totpSecret, this.now()) : null
    })
  }

  /**
   * Main-process-only blind resolution for browser injection.
   * Refuses before decryption unless targetUrl strictly matches the entry's allowed domains over HTTPS (or localhost).
   */
  resolveForUrl(id: string, targetUrl: string): { entry: VaultEntrySummary; username: string; password: string; totpCode?: string } {
    if (!ENTRY_ID_RE.test(id)) throw new Error('Identifiant d’entrée de coffre invalide.')
    const data = this.loadRaw()
    const index = data?.entries.findIndex(e => e.id === id) ?? -1
    if (!data || index < 0) throw new Error('Entrée introuvable dans le coffre.')
    const entry = data.entries[index]
    if (!vaultEntryMatchesUrl(entry, targetUrl)) {
      throw new Error(`Origine refusée : l’entrée « ${entry.label} » (${entry.domains.join(', ')}) ne correspond pas à la page courante (HTTPS ou localhost requis).`)
    }
    const result = this.withMasterKey(data, vmk => {
      const secrets = unsealSecrets(vmk, entry.id, entry.domains, entry.sealed)
      const totpCode = secrets.totpSecret ? computeTotp(secrets.totpSecret, this.now()).code : undefined
      return {
        username: entry.username,
        password: secrets.password,
        ...(totpCode ? { totpCode } : {})
      }
    })
    const now = this.now()
    data.entries[index] = { ...entry, lastUsedAt: now }
    try { this.writeRaw(data) } catch { /* Best-effort lastUsedAt update; never block sign-in. */ }
    return { entry: toSummary(data.entries[index]), ...result }
  }

  /** Import credentials from an Apple Passwords, Chrome, Bitwarden, 1Password or KeePassXC CSV export. */
  importCsv(csvText: string): VaultImportResult {
    const parsed = parseVaultCsv(csvText)
    const data = this.loadOrCreate()
    let imported = 0
    let updated = 0
    let skipped = 0
    const now = this.now()

    this.withMasterKey(data, vmk => {
      for (const row of parsed.entries) {
        const keyDomain = row.domains[0]
        const existingIndex = data.entries.findIndex(e =>
          e.username.toLowerCase() === row.username.toLowerCase() &&
          e.domains.includes(keyDomain)
        )
        if (existingIndex >= 0) {
          const prev = data.entries[existingIndex]
          const prevSecrets = unsealSecrets(vmk, prev.id, prev.domains, prev.sealed)
          const sameSecret = prevSecrets.password === row.password && (prevSecrets.totpSecret ?? '') === (row.totpSecret ?? prevSecrets.totpSecret ?? '')
          if (sameSecret) {
            skipped++
            continue
          }
          const mergedDomains = [...new Set([...prev.domains, ...row.domains])].slice(0, 10)
          const nextTotp = row.totpSecret ?? prevSecrets.totpSecret
          const sealed = sealSecrets(vmk, prev.id, mergedDomains, { password: row.password, ...(nextTotp ? { totpSecret: nextTotp } : {}) })
          data.entries[existingIndex] = {
            ...prev,
            domains: mergedDomains,
            ...(row.loginUrl && !prev.loginUrl ? { loginUrl: row.loginUrl } : {}),
            ...(row.notes && !prev.notes ? { notes: row.notes } : {}),
            hasPassword: row.password.length > 0,
            hasTotp: !!nextTotp,
            updatedAt: now,
            savedBy: undefined,
            sealed
          }
          updated++
          continue
        }
        if (data.entries.length >= MAX_ENTRIES) { skipped++; continue }
        const id = `pw-${randomUUID()}`
        const sealed = sealSecrets(vmk, id, row.domains, { password: row.password, ...(row.totpSecret ? { totpSecret: row.totpSecret } : {}) })
        data.entries.push({
          id,
          label: row.label,
          domains: row.domains,
          username: row.username,
          ...(row.loginUrl ? { loginUrl: row.loginUrl } : {}),
          ...(row.notes ? { notes: row.notes } : {}),
          allowSubdomains: true,
          hasPassword: row.password.length > 0,
          hasTotp: !!row.totpSecret,
          createdAt: now,
          updatedAt: now,
          sealed
        })
        imported++
      }
    })

    if (imported > 0 || updated > 0) this.writeRaw(data)
    return { imported, updated, skipped, invalid: parsed.invalid }
  }
}
