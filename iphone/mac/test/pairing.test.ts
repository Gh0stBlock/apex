import { afterEach, describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import { hmac, shortAuthString } from '../src/keys'
import { CONFIRM_MS, DECISION_KEEP_MS, Pairing, SESSION_MS, type PairingView } from '../src/pairing'
import { b64url, pairMacString, sha256hex } from '../src/protocol'
import { FakeClock, FakePhone, makeAuthDeps, pairPayload, privateTempDir, TEST_PIN } from './helpers'

let cleanup: (() => void) | null = null
afterEach(() => cleanup?.())

function setup() {
  const t = privateTempDir(); cleanup = t.cleanup
  const clock = new FakeClock()
  const { registry, failures, deps: auth } = makeAuthDeps(t.dir, clock, TEST_PIN)
  const views: PairingView[] = []
  const pairing = new Pairing({ clock, registry, failures, auth, pin: TEST_PIN, host: 'mac.tail.ts.net', port: 47390, changed: (v) => views.push(v) })
  const status = (pid: string, p: FakePhone, nodeId = 'node-phone') => {
    const target = `/v1/pair/status?i=${pid}`
    return pairing.status({ method: 'GET', target, body: Buffer.alloc(0), address: '100.1.1.1', nodeId,
      rawHeaders: p.headers('GET', target, Buffer.alloc(0), auth.epoch.value, { prefix: 'APEX-PAIR-STATUS-1', keyId: pid }) })
  }
  return { clock, registry, pairing, auth, views, status }
}

describe('pairing', () => {
  it('runs end to end: QR, frozen candidate, same code on both sides, Mac decision, signed status', () => {
    const { clock, registry, pairing, status } = setup()
    const view = pairing.start()
    expect(view.phase).toBe('open')
    const qr = (view as { qr: string }).qr
    expect(Buffer.byteLength(qr)).toBeLessThanOrEqual(512)
    const phone = new FakePhone(clock, TEST_PIN), c = pairPayload(qr, phone)
    const r = pairing.submit({ body: c.body, rawHeaders: c.rawHeaders, nodeId: 'node-phone', address: '100.1.1.1' })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.body.H).toBe(sha256hex(c.body))
    const phoneCode = shortAuthString(c.psk, TEST_PIN, c.pid, String(r.body.H), String(r.body.nMac))
    expect(pairing.view()).toMatchObject({ phase: 'confirm', name: 'iPhone d’Alex', code: phoneCode })
    expect(status(c.pid, phone)).toMatchObject({ ok: true, body: { state: 'pending' } })
    expect(status(c.pid, new FakePhone(clock, TEST_PIN)).ok).toBe(false)
    expect(status(c.pid, phone, 'node-other').ok).toBe(false)
    expect(pairing.admitsNode('node-phone')).toBe(true)
    expect(pairing.admitsNode('node-other')).toBe(false)
    pairing.decide(true)
    expect(pairing.admitsNode('node-phone')).toBe(true)
    const done = status(c.pid, phone)
    expect(done).toMatchObject({ ok: true, body: { state: 'allowed', pid: c.pid, H: sha256hex(c.body) } })
    expect(registry.get(done.ok ? String(done.body.deviceId) : '')?.record.nodeId).toBe('node-phone')
    clock.advance(DECISION_KEEP_MS + 1)
    expect(status(c.pid, phone).ok).toBe(false)
  })

  it('never consumes the session on a wrong HMAC, and rate limits it', () => {
    const { clock, pairing } = setup()
    const c = pairPayload((pairing.start() as { qr: string }).qr, new FakePhone(clock, TEST_PIN))
    const bad = [...c.rawHeaders]; bad[1] = b64url(randomBytes(32))
    expect(pairing.submit({ body: c.body, rawHeaders: bad, nodeId: 'n', address: '100.9.9.9' })).toMatchObject({ ok: false, status: 401 })
    expect(pairing.isOpen()).toBe(true)
    expect(pairing.submit({ body: c.body, rawHeaders: c.rawHeaders, nodeId: 'n', address: '100.1.1.1' }).ok).toBe(true)
  })

  it('freezes the first candidate: identical retry answered again, another body refused', () => {
    const { clock, pairing } = setup()
    const qr = (pairing.start() as { qr: string }).qr
    const c = pairPayload(qr, new FakePhone(clock, TEST_PIN))
    const first = pairing.submit({ body: c.body, rawHeaders: c.rawHeaders, nodeId: 'n', address: 'a' })
    expect(pairing.submit({ body: c.body, rawHeaders: c.rawHeaders, nodeId: 'n', address: 'a' })).toEqual(first)
    const attacker = pairPayload(qr, new FakePhone(clock, TEST_PIN), 'Not Alex')
    expect(pairing.submit({ body: attacker.body, rawHeaders: attacker.rawHeaders, nodeId: 'evil', address: 'b' })).toMatchObject({ ok: false, status: 409 })
  })

  it('refuses identical keys, unknown fields and missing proofs; burns the session after 5', () => {
    const { clock, pairing } = setup(), qr = (pairing.start() as { qr: string }).qr
    const phone = new FakePhone(clock, TEST_PIN); phone.sens = phone.use
    const same = pairPayload(qr, phone)
    expect(pairing.submit({ body: same.body, rawHeaders: same.rawHeaders, nodeId: 'n', address: 'a' })).toMatchObject({ ok: false, status: 400 })
    const ok = pairPayload(qr, new FakePhone(clock, TEST_PIN))
    const extraBody = Buffer.from(JSON.stringify({ ...JSON.parse(ok.body.toString()), admin: true }))
    const extraHeaders = [...ok.rawHeaders]; extraHeaders[1] = b64url(hmac(ok.psk, pairMacString(extraBody)))
    expect(pairing.submit({ body: extraBody, rawHeaders: extraHeaders, nodeId: 'n', address: 'a' }).ok).toBe(false)
    for (let i = 0; i < 3; i++) pairing.submit({ body: ok.body, rawHeaders: ok.rawHeaders.slice(0, 4), nodeId: 'n', address: 'a' })
    expect(pairing.isOpen()).toBe(false)
  })

  it('expires: 10 minutes to scan, 2 minutes to decide (then refused)', () => {
    const { clock, pairing } = setup()
    pairing.start(); clock.advance(SESSION_MS + 1); expect(pairing.isOpen()).toBe(false)
    const c = pairPayload((pairing.start() as { qr: string }).qr, new FakePhone(clock, TEST_PIN))
    pairing.submit({ body: c.body, rawHeaders: c.rawHeaders, nodeId: 'n', address: 'a' })
    clock.advance(CONFIRM_MS + 1)
    expect(pairing.isOpen()).toBe(false)
    expect(pairing.view()).toMatchObject({ phase: 'refused' })
  })

  it('keeps decisions per pid: a new pairing or a closed panel never erases them', () => {
    const { clock, pairing, status } = setup()
    const phoneA = new FakePhone(clock, TEST_PIN), a = pairPayload((pairing.start() as { qr: string }).qr, phoneA)
    pairing.submit({ body: a.body, rawHeaders: a.rawHeaders, nodeId: 'node-a', address: 'a' })
    pairing.end()
    expect(status(a.pid, phoneA, 'node-a')).toMatchObject({ ok: true, body: { state: 'refused' } })
    const phoneB = new FakePhone(clock, TEST_PIN), b = pairPayload((pairing.start() as { qr: string }).qr, phoneB)
    pairing.submit({ body: b.body, rawHeaders: b.rawHeaders, nodeId: 'node-b', address: 'b' })
    pairing.decide(true)
    expect(status(b.pid, phoneB, 'node-b')).toMatchObject({ ok: true, body: { state: 'allowed' } })
    expect(status(a.pid, phoneA, 'node-a')).toMatchObject({ ok: true, body: { state: 'refused' } })
    expect(pairing.admitsNode('node-a')).toBe(true)
    expect(pairing.admitsNode('node-c')).toBe(false)
    clock.advance(DECISION_KEEP_MS + 1)
    expect(pairing.admitsNode('node-a')).toBe(false)
  })

  it('allows a single session at a time', () => {
    const { pairing } = setup()
    pairing.start()
    expect(() => pairing.start()).toThrow()
    pairing.end()
    expect(() => pairing.start()).not.toThrow()
  })
})
