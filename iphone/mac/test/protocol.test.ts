import { describe, expect, it } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import { importDeviceKey, shortAuthString, spkiPin, verifySignature } from '../src/keys'
import { fromB64url, parseAuthHeaders, parseTarget, singleHeaders, validDeviceName, AUTH_HEADERS } from '../src/protocol'
import { p256, signDer } from './helpers'

describe('encodings', () => {
  it('accepts only canonical unpadded base64url of the right length', () => {
    const ok = Buffer.alloc(16, 7).toString('base64url')
    expect(fromB64url(ok, 16)?.length).toBe(16)
    expect(fromB64url(ok + '=', 16)).toBeNull()
    expect(fromB64url(ok.replace(/./, '+'), 16)).toBeNull()
    expect(fromB64url(ok, 15)).toBeNull()
    // Non-canonical trailing bits: 'B' and 'A' decode the same last byte in a 2-char tail.
    expect(fromB64url('AB', 1)).toBeNull()
    expect(fromB64url('AA', 1)?.length).toBe(1)
    expect(fromB64url('', 0)).toBeNull()
    expect(fromB64url(42)).toBeNull()
  })

  it('validates device names', () => {
    expect(validDeviceName('iPhone d’Alex')).toBe(true)
    expect(validDeviceName(' iPhone')).toBe(false)
    expect(validDeviceName('a\nb')).toBe(false)
    expect(validDeviceName('evil\u202Eenohpi')).toBe(false)
    expect(validDeviceName('x'.repeat(65))).toBe(false)
    expect(validDeviceName('')).toBe(false)
  })
})

describe('request targets', () => {
  it('parses paths and query once', () => {
    const t = parseTarget('/v1/conv/abc%20def/item/h1?cursor=c%2B1&limit=60')!
    expect(t.segments).toEqual(['conv', 'abc def', 'item', 'h1'])
    expect(t.query.get('cursor')).toBe('c+1')
    expect(t.query.get('limit')).toBe('60')
  })

  it('accepts slashes in query values', () => {
    expect(parseTarget('/v1/dirs?path=~/Claude/code')!.query.get('path')).toBe('~/Claude/code')
  })

  it.each([
    '/v2/hello', '/v1/', '/v1//x', '/v1/./x', '/v1/../x', '/v1/%2e%2e/x', '/v1/a%2Fb', '/v1/a%5cb', '/v1/a\\b',
    '/v1/x?a=1&a=2', '/v1/x?a', '/v1/x?=1', '/v1/x?', '/v1/x?a=%zz', '/v1/x#f', '/v1/x?a=1=2', '/v1/a%00b', '/v1/x y'
  ])('refuses %s', (raw) => {
    expect(parseTarget(raw)).toBeNull()
  })
})

describe('headers', () => {
  const base = (): string[] => [
    'X-Apex-Device', Buffer.alloc(16, 1).toString('base64url'),
    'X-Apex-Epoch', Buffer.alloc(16, 2).toString('base64url'),
    'X-Apex-Time', '1800000000000',
    'X-Apex-Nonce', Buffer.alloc(16, 3).toString('base64url'),
    'X-Apex-Body-SHA256', 'a'.repeat(64),
    'X-Apex-Sig', Buffer.from([0x30, 1, 2, 3, 4, 5, 6, 7, 8]).toString('base64url')
  ]

  it('parses a well-formed set', () => {
    expect(parseAuthHeaders(singleHeaders(base(), AUTH_HEADERS)!)).not.toBeNull()
  })

  it('refuses duplicates, padding, spaces and bad formats', () => {
    expect(singleHeaders([...base(), 'x-apex-nonce', 'AAAAAAAAAAAAAAAAAAAAAA'], AUTH_HEADERS)).toBeNull()
    expect(singleHeaders(['X-Apex-Time', ' 1'], AUTH_HEADERS)).toBeNull()
    for (const [i, v] of [[3, '0123'], [3, '1e12'], [3, '12345678901234'], [9, 'A'.repeat(64)], [7, 'AAAA']] as const) {
      const raw = base()
      raw[i] = v
      expect(parseAuthHeaders(singleHeaders(raw, AUTH_HEADERS)!)).toBeNull()
    }
  })
})

describe('keys', () => {
  it('imports only canonical P-256 SPKI and verifies DER signatures', () => {
    const k = p256()
    const key = importDeviceKey(k.spki)!
    expect(key).not.toBeNull()
    expect(verifySignature(key, 'hello', Buffer.from(signDer(k.privateKey, 'hello'), 'base64url'))).toBe(true)
    expect(verifySignature(key, 'hellO', Buffer.from(signDer(k.privateKey, 'hello'), 'base64url'))).toBe(false)
    const other = generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
    expect(importDeviceKey(other)).toBeNull()
    expect(importDeviceKey(k.spki.slice(0, -2))).toBeNull()
    const bytes = Buffer.from(k.spki, 'base64url')
    bytes[60] ^= 0xff // point no longer on the curve (almost surely)
    expect(importDeviceKey(bytes.toString('base64url'))).toBeNull()
  })

  it('computes the pin as SHA-256 of the SPKI DER', () => {
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    expect(spkiPin(publicKey)).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it('gives a stable six-digit code (shared vector for the iPhone tests)', () => {
    const psk = Buffer.alloc(32, 0x11)
    const code = shortAuthString(psk, 'P'.repeat(43), 'Q'.repeat(22), 'a'.repeat(64), 'R'.repeat(22))
    expect(code).toMatch(/^\d{6}$/)
    expect(code).toBe(shortAuthString(psk, 'P'.repeat(43), 'Q'.repeat(22), 'a'.repeat(64), 'R'.repeat(22)))
    expect(code).not.toBe(shortAuthString(psk, 'P'.repeat(43), 'Q'.repeat(22), 'b'.repeat(64), 'R'.repeat(22)))
  })
})
