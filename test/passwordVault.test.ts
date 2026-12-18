import { createRequire } from 'node:module'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { pageCommand } from '../src/main/browserAgent'
import { computeTotp, PasswordVault, type VaultKeyStorage } from '../src/main/passwordVault'
import {
  canMatchSubdomains,
  generateVaultPassword,
  normalizeVaultDomain,
  parseTotpConfig,
  parseVaultCsv,
  vaultEntryMatchesUrl,
  vaultTargetOrigin
} from '../src/shared/passwordVault'

const { JSDOM } = createRequire(import.meta.url)('jsdom')

function mockStorage(available = true): VaultKeyStorage {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (v: string) => Buffer.from(`sealed:${Buffer.from(v, 'utf8').toString('hex')}`, 'utf8'),
    decryptString: (b: Buffer) => {
      const s = b.toString('utf8')
      if (!s.startsWith('sealed:')) throw new Error('decrypt failed')
      return Buffer.from(s.slice(7), 'hex').toString('utf8')
    }
  }
}

const dirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'apex-vault-test-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length) {
    try { rmSync(dirs.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('PasswordVault domain rules, TOTP, generator and CSV import', () => {
  it('normalizes domains and enforces strict HTTPS / localhost origin matching', () => {
    expect(normalizeVaultDomain('https://www.GitHub.com/login?return=1')).toBe('github.com')
    expect(normalizeVaultDomain('*.vercel.com')).toBe('vercel.com')
    expect(normalizeVaultDomain('http://localhost:3000/signin')).toBe('localhost:3000')
    expect(() => normalizeVaultDomain('https://user:pass@example.com')).toThrow()
    expect(() => normalizeVaultDomain('http://169.254.169.254/latest')).toThrow()
    expect(() => normalizeVaultDomain('ftp://example.com')).toThrow()

    expect(canMatchSubdomains('example.com')).toBe(true)
    expect(canMatchSubdomains('vercel.app')).toBe(false)
    expect(canMatchSubdomains('github.io')).toBe(false)
    expect(canMatchSubdomains('co.uk')).toBe(false)
    expect(canMatchSubdomains('localhost:3000')).toBe(false)

    expect(vaultTargetOrigin('https://app.example.com/login')?.origin).toBe('https://app.example.com')
    expect(vaultTargetOrigin('http://example.com/login')).toBeNull()
    expect(vaultTargetOrigin('http://localhost:3000/login')?.hostWithPort).toBe('localhost:3000')
    expect(vaultTargetOrigin('file:///etc/passwd')).toBeNull()

    const entry = { domains: ['example.com'], allowSubdomains: true }
    expect(vaultEntryMatchesUrl(entry, 'https://example.com/login')).toBe(true)
    expect(vaultEntryMatchesUrl(entry, 'https://app.example.com/auth')).toBe(true)
    expect(vaultEntryMatchesUrl(entry, 'https://example.com.evil.com/auth')).toBe(false)
    expect(vaultEntryMatchesUrl(entry, 'https://notexample.com/auth')).toBe(false)
    expect(vaultEntryMatchesUrl(entry, 'http://example.com/login')).toBe(false)
    expect(vaultEntryMatchesUrl({ domains: ['example.com'], allowSubdomains: false }, 'https://app.example.com/auth')).toBe(false)
    expect(vaultEntryMatchesUrl({ domains: ['vercel.app'], allowSubdomains: true }, 'https://evil.vercel.app/')).toBe(false)
    expect(vaultEntryMatchesUrl({ domains: ['localhost:3000'], allowSubdomains: true }, 'http://localhost:3000/login')).toBe(true)
    expect(vaultEntryMatchesUrl({ domains: ['localhost:3000'], allowSubdomains: true }, 'http://localhost:4000/login')).toBe(false)
  })

  it('computes RFC 6238 TOTP vectors and parses otpauth URIs', () => {
    // RFC 6238 SHA-1 test seed "12345678901234567890" -> Base32 GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ.
    // At Unix time 59s, RFC 6238 8-digit TOTP is 94287082, 6-digit is 287082.
    const rfcSeed = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
    expect(computeTotp(rfcSeed, 59_000).code).toBe('287082')
    expect(computeTotp(`otpauth://totp/Example:user?secret=${rfcSeed}&digits=8&period=30&algorithm=SHA1`, 59_000).code).toBe('94287082')
    expect(parseTotpConfig('jbsw-y3dp ehpk 3pxp').secret).toBe('JBSWY3DPEHPK3PXP')
    expect(() => parseTotpConfig('not-base32!!!')).toThrow()
  })

  it('generates strong passwords with all character classes', () => {
    const p1 = generateVaultPassword(20)
    const p2 = generateVaultPassword(20)
    expect(p1).toHaveLength(20)
    expect(p1).not.toBe(p2)
    expect(/[A-Z]/.test(p1)).toBe(true)
    expect(/[a-z]/.test(p1)).toBe(true)
    expect(/[0-9]/.test(p1)).toBe(true)
    expect(/[^A-Za-z0-9]/.test(p1)).toBe(true)
  })

  it('parses Apple Passwords, Chrome and KeePassXC CSV exports including quoted multiline notes', () => {
    const csv = [
      'Title,URL,Username,Password,Notes,OTPAuth',
      '"Example App","https://app.example.com/login","alice@example.com","S3cr3t,Pass!","Line 1\nLine 2","otpauth://totp/Example?secret=JBSWY3DPEHPK3PXP"',
      'BadRow,"not a url","","","skip",""',
      'Local Dev,http://localhost:3000/admin,dev,devpass,,'
    ].join('\n')
    const parsed = parseVaultCsv(csv)
    expect(parsed.entries).toHaveLength(2)
    expect(parsed.invalid).toBe(1)
    expect(parsed.entries[0]).toMatchObject({
      label: 'Example App',
      domains: ['app.example.com'],
      username: 'alice@example.com',
      password: 'S3cr3t,Pass!',
      notes: 'Line 1\nLine 2',
      totpSecret: 'JBSWY3DPEHPK3PXP'
    })
    expect(parsed.entries[1].domains).toEqual(['localhost:3000'])
  })
})

describe('PasswordVault encrypted storage and tamper resistance', () => {
  it('fails closed when OS keychain encryption is unavailable (cold failure state)', () => {
    const vault = new PasswordVault(tempDir(), mockStorage(false))
    expect(vault.status(false)).toMatchObject({ available: false, count: 0 })
    expect(() => vault.add({ domains: 'example.com', username: 'a', password: 'secret' })).toThrow('Trousseau macOS')
  })

  it('encrypts secrets at rest with 0600 permissions, never leaks them in list(), and rejects AAD domain tampering', () => {
    const dir = tempDir()
    const vault = new PasswordVault(dir, mockStorage(true), () => 1_700_000_000_000)
    const created = vault.add({
      label: 'Example',
      domains: 'https://app.example.com/login',
      username: 'alice@example.com',
      password: 'SuperSecretPassword!99',
      totpSecret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
      notes: 'Use email button'
    })

    // File permissions and ciphertext opacity.
    expect(statSync(vault.file).mode & 0o777).toBe(0o600)
    const rawOnDisk = readFileSync(vault.file, 'utf8')
    expect(rawOnDisk).not.toContain('SuperSecretPassword!99')
    expect(rawOnDisk).not.toContain('GEZDGNBVGY3TQOJQ')

    // List metadata never contains secrets.
    const listed = vault.list()
    expect(listed).toHaveLength(1)
    expect(JSON.stringify(listed)).not.toContain('SuperSecretPassword!99')
    expect(listed[0]).toMatchObject({ id: created.id, hasPassword: true, hasTotp: true, domains: ['app.example.com'] })

    // Strict origin enforcement on resolveForUrl.
    expect(() => vault.resolveForUrl(created.id, 'https://evil.com/login')).toThrow('Origine refusée')
    expect(() => vault.resolveForUrl(created.id, 'http://app.example.com/login')).toThrow('Origine refusée')
    const resolved = vault.resolveForUrl(created.id, 'https://app.example.com/signin')
    expect(resolved.username).toBe('alice@example.com')
    expect(resolved.password).toBe('SuperSecretPassword!99')
    expect(resolved.totpCode).toMatch(/^\d{6}$/)

    // Tamper with domains on disk: AES-256-GCM AAD verification must reject decryption!
    const parsed = JSON.parse(rawOnDisk)
    parsed.entries[0].domains = ['evil.com']
    writeFileSync(vault.file, JSON.stringify(parsed))
    expect(() => vault.resolveForUrl(created.id, 'https://evil.com/login')).toThrow()
    expect(() => vault.revealSecret(created.id)).toThrow()
  })

  it('re-seals entries under updated AAD on domain edits and deduplicates CSV imports', () => {
    const vault = new PasswordVault(tempDir(), mockStorage(true))
    const entry = vault.add({ domains: 'old.example.com', username: 'u@example.com', password: 'pw1' })
    const updated = vault.update(entry.id, { domains: 'new.example.com', label: 'New Site' })
    expect(updated.domains).toEqual(['new.example.com'])
    expect(vault.resolveForUrl(entry.id, 'https://new.example.com/').password).toBe('pw1')
    expect(() => vault.resolveForUrl(entry.id, 'https://old.example.com/')).toThrow('Origine refusée')

    const csv = 'Title,URL,Username,Password\nNew Site,https://new.example.com,u@example.com,pw1\nSecond,https://two.example.com,b@example.com,pw2'
    expect(vault.importCsv(csv)).toEqual({ imported: 1, updated: 0, skipped: 1, invalid: 0 })
    expect(vault.list()).toHaveLength(2)
  })
})

describe('PAGE_AGENT blind vaultFill and anti-exfiltration guard', () => {
  function runPage(html: string) {
    const dom = new JSDOM(html, { url: 'https://example.com/login', runScripts: 'outside-only' })
    const win = dom.window
    for (const el of win.document.querySelectorAll('input,button,textarea')) {
      Object.defineProperty(el, 'getBoundingClientRect', { value: () => ({ left: 10, top: 10, width: 200, height: 32, right: 210, bottom: 42 }) })
    }
    const exec = (cmd: string, args: Record<string, unknown> = {}) => win.eval(pageCommand(cmd, args))
    return { dom, win, exec }
  }

  it('auto-fills login forms, hides secret even if type flips to text, and tracks vaultGuard until cleared', () => {
    const { win, exec } = runPage(`
      <form>
        <input id="email" type="email" autocomplete="username" />
        <input id="pass" type="password" autocomplete="current-password" />
        <button type="submit">Sign in</button>
      </form>
    `)
    const res = exec('vaultFill', { wantUsername: true, wantPassword: true, username: 'alice@example.com', password: 'MySecretValue!', submit: true })
    expect(res.ok).toBe(true)
    expect(res.filled).toEqual(['username', 'password'])
    expect(res.hasPasswordFilled).toBe(true)
    expect(res.submitPoint).toMatchObject({ x: 110, y: 26 })
    expect(JSON.stringify(res)).not.toContain('MySecretValue!')

    const emailEl = win.document.getElementById('email') as HTMLInputElement
    const passEl = win.document.getElementById('pass') as HTMLInputElement
    expect(emailEl.value).toBe('alice@example.com')
    expect(passEl.value).toBe('MySecretValue!')
    expect(exec('vaultGuard')).toEqual({ present: true })

    // Even if a malicious page toggles the password input to type="text", read() still redacts it and vaultGuard stays true!
    passEl.type = 'text'
    const read = exec('read', { firstRef: 1 })
    const passEntry = read.elements.find((e: any) => e.label === 'pass')
    expect(passEntry.value).toBe('(hidden)')
    expect(exec('vaultGuard')).toEqual({ present: true })

    // Once the form unmounts or clears, vaultGuard releases browser_evaluate.
    passEl.remove()
    expect(exec('vaultGuard')).toEqual({ present: false })
  })

  it('refuses injecting a vault password into a non-password field (anti prompt-injection)', () => {
    const { exec } = runPage(`
      <form>
        <textarea id="comment" placeholder="Leave a comment"></textarea>
        <input id="search" type="text" placeholder="Search" />
      </form>
    `)
    const read = exec('read', { firstRef: 1 })
    const commentRef = read.elements.find((e: any) => e.tag === 'textarea').ref
    const searchRef = read.elements.find((e: any) => e.tag === 'input').ref
    expect(exec('vaultFill', { wantPassword: true, password: 'Secret', passwordRef: commentRef }).error).toBe('field_type')
    expect(exec('vaultFill', { wantPassword: true, password: 'Secret', passwordRef: searchRef }).error).toBe('field_type')
  })

  it('fills split 6-digit single-character 2FA/OTP boxes', () => {
    const { win, exec } = runPage(`
      <form>
        <input autocomplete="one-time-code" maxlength="1" />
        <input maxlength="1" />
        <input maxlength="1" />
        <input maxlength="1" />
        <input maxlength="1" />
        <input maxlength="1" />
      </form>
    `)
    const res = exec('vaultFill', { wantTotp: true, totp: '482910' })
    expect(res.ok).toBe(true)
    expect(res.filled).toEqual(['totp'])
    const values = [...win.document.querySelectorAll('input')].map(el => (el as HTMLInputElement).value)
    expect(values).toEqual(['4', '8', '2', '9', '1', '0'])
  })
})
