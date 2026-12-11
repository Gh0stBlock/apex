// Device public keys, signature checks, pairing HMAC and the short authentication string
// (SECURITY.md sections 4 and 5). Node's own crypto only.

import { createHash, createHmac, createPublicKey, timingSafeEqual, verify, type KeyObject } from 'node:crypto'
import { fromB64url } from './protocol'

/** DER header of a P-256 SubjectPublicKeyInfo; the 65-byte uncompressed point follows. */
const P256_SPKI_HEADER = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex')

/**
 * Imports a device key sent as base64url SPKI DER. Only the canonical 91-byte P-256 encoding of a
 * valid point is accepted, so one key has exactly one textual form.
 */
export function importDeviceKey(text: unknown): KeyObject | null {
  const der = fromB64url(text, 91)
  if (!der || !der.subarray(0, 26).equals(P256_SPKI_HEADER) || der[26] !== 0x04) return null
  try {
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' })
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return null
    return key
  } catch {
    return null
  }
}

/** ECDSA P-256 over SHA-256 of the UTF-8 message, DER signature (iOS .ecdsaSignatureMessageX962SHA256). */
export function verifySignature(key: KeyObject, message: string, sig: Buffer): boolean {
  try {
    return verify('sha256', Buffer.from(message, 'utf8'), { key, dsaEncoding: 'der' }, sig)
  } catch {
    return false
  }
}

/** SHA-256 of the SPKI DER, base64url: the pin carried by the QR code (section 2). */
export function spkiPin(key: KeyObject): string {
  return createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('base64url')
}

export function hmac(key: Uint8Array, message: string): Buffer {
  return createHmac('sha256', key).update(message, 'utf8').digest()
}

/** Constant-time comparison of a received base64url MAC with the expected bytes. */
export function macMatches(expected: Buffer, receivedText: unknown): boolean {
  const received = fromB64url(receivedText, expected.length)
  return !!received && timingSafeEqual(expected, received)
}

/**
 * Short authentication string shown on both screens (section 5, step 7):
 * HMAC-SHA256(psk, transcript) as a big-endian integer, mod 10^6, six digits.
 */
export function shortAuthString(psk: Uint8Array, pin: string, pid: string, bodyHash: string, nMac: string): string {
  const mac = hmac(psk, ['APEX-SAS-1', pin, pid, bodyHash, nMac].join('\n'))
  return (BigInt(`0x${mac.toString('hex')}`) % 1_000_000n).toString().padStart(6, '0')
}
