// The Mac's TLS identity (SECURITY.md section 2): one P-256 key created by Node, its certificate
// issued by the system's /usr/bin/openssl (no hand-written ASN.1), renewed with the same key.
// The pin is the SHA-256 of the key's SubjectPublicKeyInfo: the iPhone trusts the key, not the name.

import { X509Certificate, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { spkiPin } from './keys'
import { readPrivateFile, writePrivateFile } from './files'

export interface Identity {
  keyPem: string
  certPem: string
  pin: string
}

const KEY = 'tls-key.pem'
const CERT = 'tls-cert.pem'
const RENEW_BEFORE_MS = 30 * 24 * 3600_000

function issue(dir: string, keyPath: string, dnsName: string): string {
  const tmp = join(dir, `.cert-${randomBytes(6).toString('hex')}.pem`)
  try {
    execFileSync('/usr/bin/openssl', [
      'req', '-new', '-x509', '-sha256', '-days', '825', '-key', keyPath, '-subj', '/CN=Apex',
      '-addext', `subjectAltName=DNS:${dnsName}`,
      '-addext', 'basicConstraints=critical,CA:FALSE',
      '-addext', 'keyUsage=critical,digitalSignature',
      '-addext', 'extendedKeyUsage=serverAuth',
      '-out', tmp
    ], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 15_000 })
    // Written with the umask inside the 0700 directory, read once, then deleted.
    return readFileSync(tmp, 'utf8')
  } finally {
    rmSync(tmp, { force: true })
  }
}

/**
 * Loads the identity from `dir` (0700), creating the key on first use and (re)issuing the
 * certificate when missing, close to expiry, or for another name. A key that exists but cannot be
 * read is an error: never replaced silently (the paired phone would lose the Mac).
 */
export function loadIdentity(dir: string, dnsName: string, now = Date.now()): Identity {
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(dnsName)) throw new Error('Invalid Tailscale name')
  const keyPath = join(dir, KEY)
  const existing = readPrivateFile(keyPath)
  if (existing && !existing.length) throw new Error('The remote TLS key file is empty: use "Reset access".')
  let keyPem = existing?.toString('utf8')
  if (!keyPem) {
    // A missing key while iPhones are still paired means the identity was lost: never replace it
    // silently (the phones would be pinned to the old key). "Reset access" revokes them first.
    const registry = readPrivateFile(join(dir, 'devices.json'))
    if (registry) {
      const devices = (JSON.parse(registry.toString('utf8')) as { devices?: { revokedAt?: number }[] }).devices ?? []
      if (devices.some((d) => !d.revokedAt)) throw new Error('The remote TLS key is missing while iPhones are paired: use "Reset access".')
    }
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    writePrivateFile(keyPath, keyPem)
  }
  const key = createPrivateKey(keyPem)
  if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('The remote TLS key is not P-256')
  const publicKey = createPublicKey(key)

  const certPath = join(dir, CERT)
  let certPem = readPrivateFile(certPath)?.toString('utf8')
  const usable = (pem: string | undefined): boolean => {
    if (!pem) return false
    try {
      const cert = new X509Certificate(pem)
      return cert.publicKey.equals(publicKey) && Date.parse(cert.validTo) - now > RENEW_BEFORE_MS
        && (cert.subjectAltName ?? '').split(', ').includes(`DNS:${dnsName}`)
    } catch {
      return false
    }
  }
  if (!usable(certPem)) {
    certPem = issue(dir, keyPath, dnsName)
    if (!usable(certPem)) throw new Error('openssl issued an unexpected certificate')
    writePrivateFile(certPath, certPem)
  }
  return { keyPem, certPem: certPem!, pin: spkiPin(publicKey) }
}

/** "Reset iPhone access": a new key, so every paired phone must pair again. */
export function resetIdentity(dir: string): void {
  rmSync(join(dir, KEY), { force: true })
  rmSync(join(dir, CERT), { force: true })
}
