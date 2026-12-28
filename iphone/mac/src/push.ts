// Push notifications (SECURITY.md section 11): APNs token authentication over HTTP/2, a generic
// visible text, and the title and excerpt encrypted with the device's own key (AES-256-GCM).
// Without an APNs key on the Mac, registrations are kept and nothing is sent.

import { createCipheriv, createPrivateKey, randomBytes, sign, type KeyObject } from 'node:crypto'
import { connect, type ClientHttp2Session } from 'node:http2'
import { join } from 'node:path'
import { exactKeys, fromB64url } from './protocol'
import { readPrivateFile, writePrivateFile } from './files'
import type { PushPort } from './core'

export const TOPIC = process.env.APEX_IOS_BUNDLE_ID || 'com.apex.mobile'
const ROTATE_AFTER = 2 ** 24
/** Persist send counter in conservative blocks so crash recovery never under-counts while cutting fsync 50x. */
const COUNT_PERSIST_STEP = 50

interface Registration {
  token: string
  keyId: string
  key: string
  count: number
}

export interface ApnsConfig {
  keyId: string
  teamId: string
  p8: string
  host?: string
  /** Tests only: trust this certificate authority for a local fake APNs. */
  ca?: string
}

/** The encrypted part of a notification (envelope v1). */
export function sealPush(key: Buffer, deviceId: string, keyId: string, plaintext: Record<string, unknown>): string {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(`APEX-PUSH-1\n${deviceId}\n${keyId}`, 'utf8'))
  const ct = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(plaintext), 'utf8')), cipher.final()])
  return Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString('base64url')
}

/** Provider token: ES256 JWT with the raw r||s signature JOSE requires (not DER). */
export function providerToken(cfg: { keyId: string; teamId: string }, key: KeyObject, nowSeconds: number): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const data = `${enc({ alg: 'ES256', kid: cfg.keyId })}.${enc({ iss: cfg.teamId, iat: nowSeconds })}`
  return `${data}.${sign('sha256', Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
}

export class PushService implements PushPort {
  private regs: Record<string, Registration> = {}
  /** Conservative persisted floor for each device's send count (always >= in-memory count after save). */
  private persistedCounts = new Map<string, number>()
  private dirty = false
  private file: string
  private session: ClientHttp2Session | null = null
  private token: { value: string; at: number; keyId: string } | null = null
  private key: { keyId: string; p8: string; key: KeyObject } | null = null

  constructor(dir: string, private config: () => ApnsConfig | null, private log: (line: string) => void = () => undefined) {
    this.file = join(dir, 'push.json')
    const raw = readPrivateFile(this.file)
    if (raw) {
      this.regs = JSON.parse(raw.toString('utf8'))
      for (const [id, reg] of Object.entries(this.regs)) this.persistedCounts.set(id, reg.count)
    }
  }

  configured(): boolean {
    return !!this.config()
  }

  register(deviceId: string, body: unknown): { ok: true; configured: boolean } | { ok: false; code: string } {
    if (!exactKeys(body, ['key', 'keyId', 'token'])) return { ok: false, code: 'bad_request' }
    if (typeof body.token !== 'string' || !/^[0-9a-f]{64,200}$/.test(body.token) || !fromB64url(body.keyId, 16) || !fromB64url(body.key, 32)) return { ok: false, code: 'bad_request' }
    const prev = this.regs[deviceId]
    if (prev && prev.keyId === body.keyId && prev.key !== body.key) return { ok: false, code: 'key_conflict' }
    if (prev && prev.token === body.token && prev.keyId === body.keyId && prev.key === body.key) return { ok: true, configured: this.configured() }
    const count = prev && prev.keyId === body.keyId ? prev.count : 0
    this.regs[deviceId] = { token: body.token, keyId: body.keyId as string, key: body.key as string, count }
    this.persistedCounts.set(deviceId, count)
    this.save()
    return { ok: true, configured: this.configured() }
  }

  unregister(deviceId: string): void {
    if (!this.regs[deviceId] && !this.dirty) return
    if (this.regs[deviceId]) {
      delete this.regs[deviceId]
      this.persistedCounts.delete(deviceId)
      this.dirty = true
    }
    this.save()
  }

  private save(): void {
    const out: Record<string, Registration> = {}
    for (const [id, reg] of Object.entries(this.regs)) {
      const persisted = Math.max(reg.count, this.persistedCounts.get(id) ?? reg.count)
      out[id] = { ...reg, count: persisted }
    }
    writePrivateFile(this.file, JSON.stringify(out))
    this.dirty = false
  }

  send(deviceId: string, m: { conversationId: string; title: string; excerpt: string }): void {
    const cfg = this.config()
    const reg = this.regs[deviceId]
    if (!cfg || !reg || reg.count >= ROTATE_AFTER) return
    reg.count++
    if (reg.count > (this.persistedCounts.get(deviceId) ?? 0)) {
      this.persistedCounts.set(deviceId, Math.min(ROTATE_AFTER, reg.count + COUNT_PERSIST_STEP - 1))
      this.save()
    }
    const e = sealPush(Buffer.from(reg.key, 'base64url'), deviceId, reg.keyId, {
      mid: randomBytes(16).toString('base64url'), cid: m.conversationId, title: m.title.slice(0, 120), excerpt: m.excerpt.slice(0, 300),
      exp: Math.floor(Date.now() / 1000) + 3600
    })
    const payload = JSON.stringify({ aps: { alert: { title: 'Apex', body: 'Nouvelle activité' }, 'mutable-content': 1, sound: 'default' }, v: 1, k: reg.keyId, e })
    if (Buffer.byteLength(payload) > 4000) return
    void this.post(cfg, reg.token, payload).catch((err) => this.log(`push failed: ${String(err?.message ?? err).slice(0, 80)}`))
  }

  private async post(cfg: ApnsConfig, token: string, payload: string): Promise<void> {
    const host = cfg.host ?? 'https://api.sandbox.push.apple.com'
    // A replaced APNs key (other id or content) never signs with the old one.
    if (!this.key || this.key.keyId !== cfg.keyId || this.key.p8 !== cfg.p8) {
      this.key = { keyId: cfg.keyId, p8: cfg.p8, key: createPrivateKey(cfg.p8) }
      this.token = null
    }
    const now = Math.floor(Date.now() / 1000)
    if (!this.token || this.token.keyId !== cfg.keyId || now - this.token.at > 40 * 60) this.token = { value: providerToken(cfg, this.key.key, now), at: now, keyId: cfg.keyId }
    if (!this.session || this.session.closed || this.session.destroyed) {
      this.session = connect(host, cfg.ca ? { ca: cfg.ca } : {})
      this.session.on('error', () => { this.session = null })
      this.session.unref()
    }
    const s = this.session
    await new Promise<void>((resolve, reject) => {
      const req = s.request({
        ':method': 'POST', ':path': `/3/device/${token}`, authorization: `bearer ${this.token!.value}`,
        'apns-topic': TOPIC, 'apns-push-type': 'alert', 'apns-priority': '10', 'apns-expiration': String(now + 3600)
      })
      let status = 0
      let body = ''
      req.on('response', (h) => { status = Number(h[':status']) })
      req.setEncoding('utf8')
      req.on('data', (d) => { body += d })
      req.on('end', () => (status === 200 ? resolve() : reject(new Error(`APNs ${status} ${body.slice(0, 80)}`))))
      req.on('error', reject)
      req.end(payload)
    })
  }

  close(): void {
    this.session?.close()
    this.session = null
  }
}
