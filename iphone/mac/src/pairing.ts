// Pairing (SECURITY.md section 5): one session at a time, started in the Apex window; the first
// valid candidate is frozen, a 6-digit code is compared on both screens, the user decides on the Mac.
// Decisions are kept 10 minutes per session id, apart from the current session, so the phone can
// always learn the outcome even if a new pairing starts or the panel closes.

import { randomBytes, type KeyObject } from 'node:crypto'
import { verifyRequest, type AuthDeps, type IncomingRequest, type Refusal } from './auth'
import type { DeviceRegistry } from './devices'
import { hmac, importDeviceKey, macMatches, shortAuthString, verifySignature } from './keys'
import { PROTOCOL_VERSION, b64url, exactKeys, fromB64url, pairMacString, parseTarget, sha256hex, singleHeaders, validDeviceName, type Clock } from './protocol'
import type { FailureGate } from './state'

export const SESSION_MS = 10 * 60_000
export const CONFIRM_MS = 2 * 60_000
export const DECISION_KEEP_MS = 10 * 60_000
const MAX_FAILURES = 5
const BODY_KEYS = ['kSens', 'kUse', 'name', 'nonce', 'pid', 'v'] as const

interface Candidate { body: Buffer; hash: string; nMac: string; nodeId: string; name: string; kUse: string; kSens: string; useKey: KeyObject; frozenAt: number; code: string }
interface Session { pid: string; psk: Buffer; startedAt: number; failures: number; candidate?: Candidate }
interface Decision { pid: string; name: string; nodeId: string; hash: string; useKey: KeyObject; state: 'allowed' | 'refused'; deviceId?: string; decidedAt: number }

/** What the Apex window shows. */
export type PairingView =
  | { phase: 'idle' }
  | { phase: 'open'; qr: string; expiresAt: number }
  | { phase: 'confirm'; name: string; code: string; expiresAt: number }
  | { phase: 'allowed' | 'refused'; name: string }

export interface PairingDeps {
  clock: Clock; registry: DeviceRegistry; failures: FailureGate; auth: AuthDeps; pin: string; host: string; port: number
  changed: (view: PairingView) => void
  revoked?: (deviceIds: string[]) => void
}

type PairResponse = { ok: true; status: 200; body: Record<string, unknown> } | Refusal
const ok = (body: Record<string, unknown>): PairResponse => ({ ok: true, status: 200, body })
const refuse = (status: number, error: string): Refusal => ({ ok: false, status, body: { error } })

export class Pairing {
  private session: Session | null = null
  private decisions = new Map<string, Decision>()
  private last: Decision | null = null

  constructor(private deps: PairingDeps) {}
  private now = (): number => this.deps.clock.mono()

  /** Applies the time limits. Called before every use and by a timer of the caller. */
  tick(): void {
    const now = this.now(), s = this.session
    if (s && !s.candidate && now - s.startedAt > SESSION_MS) { this.session = null; this.deps.changed(this.view()) }
    else if (s?.candidate && now - s.candidate.frozenAt > CONFIRM_MS) this.decide(false)
    for (const [pid, d] of this.decisions) if (now - d.decidedAt > DECISION_KEEP_MS) this.decisions.delete(pid)
  }

  isOpen(): boolean { this.tick(); return this.session !== null }

  /** Sections 3 & 5 step 4: any eligible node while open; then only the frozen/decided candidate's node. */
  admitsNode(nodeId: string): boolean {
    this.tick()
    const s = this.session
    return !!(s && !s.candidate) || s?.candidate?.nodeId === nodeId || [...this.decisions.values()].some((d) => d.nodeId === nodeId)
  }

  start(): PairingView {
    this.tick()
    if (this.session) throw new Error('A pairing is already in progress')
    this.session = { pid: b64url(randomBytes(16)), psk: randomBytes(32), startedAt: this.now(), failures: 0 }
    this.last = null
    const view = this.view()
    this.deps.changed(view)
    return view
  }

  /** Closing the panel, access off or reset: refuses a frozen candidate so its phone learns via status. */
  end(): void {
    if (!this.session) return
    if (this.session.candidate) this.decide(false)
    else { this.session = null; this.deps.changed(this.view()) }
  }

  view(): PairingView {
    this.tick()
    const s = this.session
    if (s && !s.candidate) return { phase: 'open', qr: `apex-pair:1?d=${this.deps.host}&p=${this.deps.port}&k=${this.deps.pin}&i=${s.pid}&s=${b64url(s.psk)}`, expiresAt: s.startedAt + SESSION_MS }
    if (s?.candidate) return { phase: 'confirm', name: s.candidate.name, code: s.candidate.code, expiresAt: s.candidate.frozenAt + CONFIRM_MS }
    return this.last ? { phase: this.last.state, name: this.last.name } : { phase: 'idle' }
  }

  /** POST /v1/pair (section 5, steps 5-6). Identical retry from the frozen candidate's node gets the same answer. */
  submit(req: { body: Buffer; rawHeaders: string[]; nodeId: string; address: string }): PairResponse {
    this.tick()
    const s = this.session
    if (this.deps.failures.isBlocked(req.address)) return refuse(429, 'blocked')
    if (!s || req.body.length > 4096) return refuse(404, 'no_pairing')
    const h = singleHeaders(req.rawHeaders, ['x-apex-pair-mac', 'x-apex-pair-sig-use', 'x-apex-pair-sig-sens'])
    const signed = pairMacString(req.body)
    if (!h || !macMatches(hmac(s.psk, signed), h.get('x-apex-pair-mac'))) {
      // Without the QR secret: rate limited per address, never consumes the session.
      this.deps.failures.fail(req.address)
      return refuse(401, 'unauthorized')
    }
    if (s.candidate) {
      const c = s.candidate
      return c.body.equals(req.body) && c.nodeId === req.nodeId ? ok({ pid: s.pid, H: c.hash, nMac: c.nMac }) : refuse(409, 'candidate_exists')
    }
    const parsed = this.parseBody(req.body, s.pid)
    const sigUse = fromB64url(h.get('x-apex-pair-sig-use')), sigSens = fromB64url(h.get('x-apex-pair-sig-sens'))
    if (!parsed || !sigUse || !sigSens || !verifySignature(parsed.useKey, signed, sigUse) || !verifySignature(parsed.sensKey, signed, sigSens)) {
      if (++s.failures >= MAX_FAILURES) this.end()
      return refuse(400, 'invalid_candidate')
    }
    const hash = sha256hex(req.body), nMac = b64url(randomBytes(16))
    s.candidate = {
      body: Buffer.from(req.body), hash, nMac, nodeId: req.nodeId, name: parsed.name, kUse: parsed.kUse, kSens: parsed.kSens,
      useKey: parsed.useKey, frozenAt: this.now(), code: shortAuthString(s.psk, this.deps.pin, s.pid, hash, nMac)
    }
    this.deps.changed(this.view())
    return ok({ pid: s.pid, H: hash, nMac })
  }

  private parseBody(body: Buffer, pid: string) {
    let v: unknown
    try { v = JSON.parse(body.toString('utf8')) } catch { return null }
    if (!exactKeys(v, BODY_KEYS)) return null
    if (v.v !== PROTOCOL_VERSION || v.pid !== pid || !fromB64url(v.nonce, 16) || !validDeviceName(v.name) || v.kUse === v.kSens) return null
    const useKey = importDeviceKey(v.kUse), sensKey = importDeviceKey(v.kSens)
    return useKey && sensKey ? { name: v.name, kUse: v.kUse as string, kSens: v.kSens as string, useKey, sensKey } : null
  }

  /** the user's answer in the Apex window, the 2-minute timeout, or the panel closing (refusal). */
  decide(allow: boolean): void {
    const s = this.session
    if (!s?.candidate) return
    // A late Allow (past the 2 minutes) is a refusal: the deadline is checked here too.
    if (allow && this.now() - s.candidate.frozenAt > CONFIRM_MS) allow = false
    const c = s.candidate
    const decision: Decision = { pid: s.pid, name: c.name, nodeId: c.nodeId, hash: c.hash, useKey: c.useKey, state: allow ? 'allowed' : 'refused', decidedAt: this.now() }
    if (allow) {
      const added = this.deps.registry.add({ name: c.name, kUse: c.kUse, kSens: c.kSens, nodeId: c.nodeId })
      decision.deviceId = added.record.id
      if (added.revoked.length) this.deps.revoked?.(added.revoked)
    }
    this.decisions.set(s.pid, decision)
    this.last = decision
    this.session = null
    this.deps.changed(this.view())
  }

  /** GET /v1/pair/status?i=<pid>, signed by the frozen K_use with prefix APEX-PAIR-STATUS-1. */
  status(req: IncomingRequest): PairResponse {
    this.tick()
    const target = parseTarget(req.target), pid = target?.query.get('i')
    if (!target || !pid || target.query.size !== 1) return refuse(400, 'bad_request')
    const frozen = this.session?.pid === pid ? this.session.candidate ?? null : null
    const decided = this.decisions.get(pid) ?? null
    const useKey = frozen?.useKey ?? decided?.useKey, nodeId = frozen?.nodeId ?? decided?.nodeId
    if (!useKey || nodeId !== req.nodeId) return refuse(404, 'no_pairing')
    const verified = verifyRequest(this.deps.auth, req, 'APEX-PAIR-STATUS-1', pid, useKey)
    if (!verified.ok) return verified
    if (frozen) return ok({ state: 'pending' })
    return decided!.state === 'refused' ? ok({ state: 'refused' }) : ok({ state: 'allowed', deviceId: decided!.deviceId, pid, H: decided!.hash })
  }
}
