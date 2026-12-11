import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { TestWalletVault } from '../src/main/testWallet'

function storage() {
  const key = randomBytes(32)
  return {
    isEncryptionAvailable: () => true,
    encryptString(value: string) {
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv)
      const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted])
    },
    decryptString(value: Buffer) {
      const decipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12))
      decipher.setAuthTag(value.subarray(12, 28))
      return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8')
    }
  }
}

describe('Local test funding wallet', () => {
  it('keeps the same address after restart and exposes only public metadata', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apex-wallet-')), crypto = storage()
    const first = new TestWalletVault(dir, crypto)
    const second = new TestWalletVault(dir, crypto)
    expect(/^0x[a-fA-F0-9]{40}$/.test(first.info.address)).toBe(true)
    expect(second.info).toEqual(first.info)
    expect(Object.keys(first.info).sort()).toEqual(['address', 'portfolioUrl'])
    expect(first.info.portfolioUrl).toBe(`https://debank.com/profile/${first.info.address}`)
    const file = join(dir, 'test-wallet.vault.json')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(/0x[a-fA-F0-9]{64}/.test(readFileSync(file, 'utf8'))).toBe(false)
  })
  it('never replaces a damaged or undecryptable wallet', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apex-wallet-'))
    new TestWalletVault(dir, storage())
    const file = join(dir, 'test-wallet.vault.json'), before = readFileSync(file)
    expect(() => new TestWalletVault(dir, storage())).toThrow()
    expect(readFileSync(file).equals(before)).toBe(true)
    writeFileSync(file, '{broken')
    expect(() => new TestWalletVault(dir, storage())).toThrow()
    expect(readFileSync(file, 'utf8')).toBe('{broken')
  })
  it('refuses plaintext fallback when OS encryption is unavailable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apex-wallet-'))
    expect(() => new TestWalletVault(dir, {...storage(), isEncryptionAvailable: () => false})).toThrow('chiffrement')
    expect(existsSync(join(dir, 'test-wallet.vault.json'))).toBe(false)
  })
})
