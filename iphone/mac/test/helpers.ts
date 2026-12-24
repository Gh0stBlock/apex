// Test helpers: fake clock, temp private dirs, fake iPhone signer, pairing/auth/tailscale fixtures.

import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AuthDeps } from '../src/auth'
import type { TailscaleView, WhoisNode } from '../src/core'
import { DeviceRegistry } from '../src/devices'
import { ensurePrivateDir } from '../src/files'
import { hmac } from '../src/keys'
import { b64url, pairMacString, sha256hex, signedString, type Clock, type SignedPrefix } from '../src/protocol'
import { Epoch, FailureGate, NonceCache } from '../src/state'

export const TEST_HOST = 'mac.tail0000.ts.net'
export const TEST_PORT = 47390
export const TEST_PIN = Buffer.alloc(32, 9).toString('base64url')
export const b64Id = (n: number, bytes = 16): string => Buffer.alloc(bytes, n).toString('base64url')
export const PNG_BYTES = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==', 'base64')
export const FAKE_PNG_B64 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]).toString('base64')
export const FAKE_JPEG_B64 = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]).toString('base64')
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function waitFor(pred: () => boolean, ms = 2000): Promise<void> {
  const start = Date.now()
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error('timeout')
    await sleep(5)
  }
}

export class FakeClock implements Clock {
  w = 1_800_000_000_000
  m = 1_000
  wall(): number { return this.w }
  mono(): number { return this.m }
  advance(ms: number): void { this.w += ms; this.m += ms }
}

export function privateTempDir(prefix = 'apex-remote-test-'): { base: string; dir: string; cleanup: () => void } {
  const base = mkdtempSync(join(tmpdir(), prefix))
  const dir = join(base, 'remote')
  ensurePrivateDir(dir)
  return { base, dir, cleanup: () => removeDir(base) }
}

// The access log is written in the background and may create its file while the folder is being removed.
// rmSync's own maxRetries does not cover that case.
function removeDir(dir: string): void {
  for (let left = 3; ; left--) {
    try { return rmSync(dir, { recursive: true, force: true }) } catch (e) {
      if (!left || (e as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw e
    }
  }
}

export function p256(): { privateKey: KeyObject; spki: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  return { privateKey, spki: b64url(publicKey.export({ type: 'spki', format: 'der' })) }
}

export const signDer = (key: KeyObject, message: string): string => b64url(sign('sha256', Buffer.from(message, 'utf8'), { key, dsaEncoding: 'der' }))

export class FakePhone {
  use = p256()
  sens = p256()
  deviceId = ''
  offset = 0

  constructor(public clock: Clock, public pin: string) {}

  /** Raw headers (Node rawHeaders shape) for a signed request. */
  headers(method: string, target: string, body: Buffer, epoch: string, opts: { sensitive?: boolean; sensWithUse?: boolean; prefix?: SignedPrefix; keyId?: string; time?: number; nonce?: string } = {}): string[] {
    const keyId = opts.keyId ?? this.deviceId
    const fields = {
      pin: this.pin, epoch, deviceId: keyId, method, target, bodySha256: sha256hex(body),
      time: String(opts.time ?? this.clock.wall() + this.offset), nonce: opts.nonce ?? b64url(randomBytes(16))
    }
    const raw = [
      'Host', 'mac.example.ts.net:47390',
      'X-Apex-Device', keyId,
      'X-Apex-Epoch', epoch,
      'X-Apex-Time', fields.time,
      'X-Apex-Nonce', fields.nonce,
      'X-Apex-Body-SHA256', fields.bodySha256,
      'X-Apex-Sig', signDer(this.use.privateKey, signedString(opts.prefix ?? 'APEX-REQ-1', fields))
    ]
    if (opts.sensitive) raw.push('X-Apex-Sig-Sens', signDer((opts.sensWithUse ? this.use : this.sens).privateKey, signedString('APEX-SENS-1', fields)))
    return raw
  }

  headerMap(method: string, target: string, body: Buffer, epoch: string, opts?: Parameters<FakePhone['headers']>[4]): Record<string, string> {
    const raw = this.headers(method, target, body, epoch, opts)
    const out: Record<string, string> = {}
    for (let i = 2; i < raw.length; i += 2) out[raw[i]] = raw[i + 1]
    return out
  }
}

/** Builds a pairing submission from a QR code string and a FakePhone. */
export function pairPayload(qr: string, phone: FakePhone, name = 'iPhone d’Alex') {
  const q = new URLSearchParams(qr.slice(qr.indexOf('?') + 1))
  const psk = Buffer.from(q.get('s')!, 'base64url')
  const pid = q.get('i')!
  const body = Buffer.from(JSON.stringify({ v: 1, pid, name, kUse: phone.use.spki, kSens: phone.sens.spki, nonce: b64url(randomBytes(16)) }))
  const signed = pairMacString(body)
  const headerMap = {
    'X-Apex-Pair-Mac': b64url(hmac(psk, signed)),
    'X-Apex-Pair-Sig-Use': signDer(phone.use.privateKey, signed),
    'X-Apex-Pair-Sig-Sens': signDer(phone.sens.privateKey, signed)
  }
  return { q, psk, pid, body, headerMap, rawHeaders: Object.entries(headerMap).flat() }
}

export function makeAuthDeps(dir: string, clock: FakeClock, pin = TEST_PIN, audit?: AuthDeps['audit']) {
  const registry = new DeviceRegistry(join(dir, 'devices.json'), pin)
  registry.load()
  const failures = new FailureGate(clock)
  const deps: AuthDeps = { clock, pin, epoch: new Epoch(clock, () => undefined), nonces: new NonceCache(clock), registry, failures, audit }
  return { registry, failures, deps }
}

export class FakeTailscale implements TailscaleView {
  healthy = true
  nodes: Map<string, WhoisNode>
  constructor(private selfNode = { stableId: 'node-mac', userId: 'user-alex' }, nodes?: [string, WhoisNode][]) {
    this.nodes = new Map(nodes ?? [
      ['100.64.0.1', { stableId: 'node-mac', userId: 'user-alex', tags: [], addresses: ['100.64.0.1/32'] }],
      ['100.64.0.2', { stableId: 'node-phone', userId: 'user-alex', tags: [], addresses: ['100.64.0.2/32'] }],
      ['100.64.0.3', { stableId: 'node-other-user', userId: 'user-other', tags: [], addresses: ['100.64.0.3/32'] }],
      ['100.64.0.4', { stableId: 'node-tagged', userId: 'user-alex', tags: ['tag:server'], addresses: ['100.64.0.4/32'] }],
      ['100.64.0.5', { stableId: 'node-router', userId: 'user-alex', tags: [], addresses: ['100.64.0.9/32'] }],
      ['100.64.0.6', { stableId: 'node-laptop', userId: 'user-alex', tags: [], addresses: ['100.64.0.6/32'] }]
    ])
  }
  self() { return this.healthy ? this.selfNode : null }
  async whois(ip: string) { return this.nodes.get(ip) ?? null }
}
