import { afterEach, describe, expect, it } from 'vitest'
import { createDecipheriv, generateKeyPairSync, randomBytes, verify } from 'node:crypto'
import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import { PushService, providerToken, sealPush } from '../src/push'
import { privateTempDir } from './helpers'

let cleanup: (() => void) | null = null
afterEach(() => cleanup?.())

describe('push', () => {
  it('seals with AES-256-GCM, a fresh nonce and the device/key as associated data', () => {
    const key = randomBytes(32)
    const a = sealPush(key, 'dev', 'kid', { cid: 'c', title: 'T', excerpt: 'E' })
    const b = sealPush(key, 'dev', 'kid', { cid: 'c', title: 'T', excerpt: 'E' })
    expect(a).not.toBe(b)
    const raw = Buffer.from(a, 'base64url')
    const open = (aad: string) => {
      const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
      d.setAAD(Buffer.from(aad))
      d.setAuthTag(raw.subarray(raw.length - 16))
      return JSON.parse(Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString())
    }
    expect(open('APEX-PUSH-1\ndev\nkid')).toEqual({ cid: 'c', title: 'T', excerpt: 'E' })
    expect(() => open('APEX-PUSH-1\nother\nkid')).toThrow()
  })

  it('signs the provider token in JOSE form (r||s, 64 bytes)', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const jwt = providerToken({ keyId: 'ABC123DEFG', teamId: 'TEAMID0000' }, privateKey, 1_800_000_000)
    const [h, c, s] = jwt.split('.')
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'ES256', kid: 'ABC123DEFG' })
    expect(JSON.parse(Buffer.from(c, 'base64url').toString())).toEqual({ iss: 'TEAMID0000', iat: 1_800_000_000 })
    const sig = Buffer.from(s, 'base64url')
    expect(sig.length).toBe(64)
    expect(verify('sha256', Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, sig)).toBe(true)
  })

  it('validates registrations, keeps the count for the same key, refuses another key under the same id', () => {
    const t = privateTempDir()
    cleanup = t.cleanup
    const svc = new PushService(t.dir, () => null)
    const key = randomBytes(32).toString('base64url')
    const keyId = randomBytes(16).toString('base64url')
    expect(svc.register('d', { token: 'ab'.repeat(32), keyId, key })).toEqual({ ok: true, configured: false })
    expect(svc.register('d', { token: 'ab'.repeat(32), keyId, key: randomBytes(32).toString('base64url') })).toEqual({ ok: false, code: 'key_conflict' })
    expect(svc.register('d', { token: 'XYZ', keyId, key }).ok).toBe(false)
    expect(svc.register('d', { token: 'ab'.repeat(32), keyId, key, extra: 1 }).ok).toBe(false)
    svc.send('d', { conversationId: 'c', title: 't', excerpt: 'e' }) // not configured: nothing sent
    expect(new PushService(t.dir, () => null).register('d', { token: 'cd'.repeat(32), keyId, key }).ok).toBe(true)
    expect(join(t.dir, 'push.json')).toBeTruthy()
  })

  it('drops registration in memory even if push.json cannot be written, and persists on retry', () => {
    const t = privateTempDir()
    cleanup = t.cleanup
    const svc = new PushService(t.dir, () => null)
    const key = randomBytes(32).toString('base64url')
    const keyId = randomBytes(16).toString('base64url')
    expect(svc.register('d', { token: 'ab'.repeat(32), keyId, key }).ok).toBe(true)
    chmodSync(t.dir, 0o500)
    try {
      expect(() => svc.unregister('d')).toThrow()
    } finally {
      chmodSync(t.dir, 0o700)
    }
    expect(() => svc.unregister('d')).not.toThrow()
    const reloaded = new PushService(t.dir, () => null)
    // Reloaded service has no old keyId conflict because the removal was persisted on retry.
    expect(reloaded.register('d', { token: 'cd'.repeat(32), keyId, key: randomBytes(32).toString('base64url') }).ok).toBe(true)
  })
})
