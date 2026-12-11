import { afterEach, describe, expect, it } from 'vitest'
import { authenticate, verifyBody, verifySensitive, type IncomingRequest } from '../src/auth'
import { FakeClock, FakePhone, makeAuthDeps, privateTempDir, TEST_PIN } from './helpers'

let cleanup: (() => void) | null = null
afterEach(() => cleanup?.())

function setup() {
  const t = privateTempDir(); cleanup = t.cleanup
  const clock = new FakeClock(), audit: { deviceId?: string; result: string }[] = []
  const { registry, deps } = makeAuthDeps(t.dir, clock, TEST_PIN, (e) => audit.push(e))
  const phone = new FakePhone(clock, TEST_PIN)
  phone.deviceId = registry.add({ name: 'iPhone', kUse: phone.use.spki, kSens: phone.sens.spki, nodeId: 'node-phone' }).record.id
  const req = (method: string, target: string, body = Buffer.alloc(0), opts: Parameters<FakePhone['headers']>[4] = {}, extra: Partial<IncomingRequest> = {}): IncomingRequest => ({
    method, target, body, rawHeaders: phone.headers(method, target, body, deps.epoch.value, opts), address: '100.1.1.1', nodeId: 'node-phone', ...extra
  })
  return { clock, deps, phone, req, audit, registry }
}

describe('authenticate', () => {
  it('accepts a correctly signed request once', () => {
    const { deps, req } = setup(), r = req('POST', '/v1/call/send', Buffer.from('{"a":1}'))
    expect(authenticate(deps, r).ok).toBe(true)
    expect(authenticate(deps, r)).toMatchObject({ ok: false, status: 401, body: { error: 'unauthorized' } })
  })

  it('refuses any change to what was signed', () => {
    const { deps, req } = setup(), r = req('POST', '/v1/call/send?x=1', Buffer.from('{"a":1}'))
    expect(authenticate(deps, { ...r, body: Buffer.from('{"a":2}') }).ok).toBe(false)
    expect(authenticate(deps, { ...r, target: '/v1/call/send?x=2' }).ok).toBe(false)
    expect(authenticate(deps, { ...r, method: 'PUT' }).ok).toBe(false)
    const swapped = [...r.rawHeaders]
    swapped[swapped.indexOf('X-Apex-Body-SHA256') + 1] = 'f'.repeat(64)
    expect(authenticate(deps, { ...r, rawHeaders: swapped, body: null }).ok).toBe(false)
  })

  it('refuses a signature made for another Mac (pin) or another epoch', () => {
    const { deps, phone, req } = setup()
    phone.pin = Buffer.alloc(32, 1).toString('base64url')
    expect(authenticate(deps, req('GET', '/v1/bootstrap')).ok).toBe(false)
    phone.pin = TEST_PIN
    const old = deps.epoch.value, r = req('GET', '/v1/bootstrap')
    deps.epoch.rotate('test')
    expect(authenticate(deps, r)).toMatchObject({ ok: false, body: { error: 'epoch' } })
    expect(old).not.toBe(deps.epoch.value)
  })

  it('answers a clock error only to a valid signature, and executes nothing', () => {
    const { clock, deps, phone, req } = setup()
    phone.offset = -120_000
    expect(authenticate(deps, req('GET', '/v1/bootstrap'))).toMatchObject({ ok: false, status: 401, body: { error: 'clock', serverTime: clock.wall() } })
  })

  it('refuses unknown, revoked and wrong-node devices, and duplicate headers', () => {
    const { deps, req, registry, phone } = setup()
    expect(authenticate(deps, req('GET', '/v1/bootstrap', undefined, {}, { nodeId: 'node-other' })).ok).toBe(false)
    const dup = req('GET', '/v1/bootstrap'); dup.rawHeaders.push('x-apex-nonce', 'AAAAAAAAAAAAAAAAAAAAAA')
    expect(authenticate(deps, dup).ok).toBe(false)
    registry.revoke(phone.deviceId)
    expect(authenticate(deps, req('GET', '/v1/bootstrap')).ok).toBe(false)
  })

  it('blocks an address after repeated failures', () => {
    const { deps, req } = setup()
    for (let i = 0; i < 10; i++) authenticate(deps, req('GET', '/v1/bootstrap', undefined, {}, { nodeId: 'wrong' }))
    expect(authenticate(deps, req('GET', '/v1/bootstrap')).ok).toBe(false)
  })

  it('admits a large body on its headers, then checks the received bytes', () => {
    const { deps, req } = setup(), body = Buffer.alloc(200_000, 1)
    const r = req('POST', '/v1/call/send', body), admitted = authenticate(deps, { ...r, body: null })
    expect(admitted.ok).toBe(true)
    if (!admitted.ok) return
    expect(verifyBody(admitted, body)).toBe(true)
    expect(verifyBody(admitted, Buffer.alloc(200_000, 2))).toBe(false)
  })

  it('verifies the sensitive signature with K_sens only', () => {
    const { deps, req } = setup()
    for (const [opts, ok] of [[{ sensitive: true }, true], [{ sensitive: true, sensWithUse: true }, false], [{}, false]] as const) {
      const r = req('POST', '/v1/lease', Buffer.from('{}'), opts)
      const a = authenticate(deps, r)
      expect(a.ok && verifySensitive(deps, r, a)).toBe(ok)
    }
  })

  it('writes no secret material to the audit log', () => {
    const { deps, req, audit } = setup()
    authenticate(deps, req('GET', '/v1/bootstrap', undefined, {}, { nodeId: 'wrong' }))
    expect(audit.length).toBe(1)
    expect(JSON.stringify(audit)).not.toMatch(/sig|nonce|[A-Za-z0-9_-]{40,}/i)
  })
})
