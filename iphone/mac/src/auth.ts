// Request authentication in the core (SECURITY.md section 6, steps 1 to 6, and the sensitive
// signature of step 7). Any failure answers 401 without detail and executes nothing; only a request
// whose signature is valid can learn that its epoch or clock is off.

import type { KeyObject } from 'node:crypto'
import type { ActiveDevice, DeviceRegistry } from './devices'
import { verifySignature } from './keys'
import { AUTH_HEADERS, parseAuthHeaders, parseTarget, sha256hex, signedString, singleHeaders, type AuthHeaders, type Clock, type SignedPrefix, type Target } from './protocol'
import type { Epoch, FailureGate, NonceCache } from './state'

export const CLOCK_WINDOW_MS = 60_000

export interface AuthDeps {
  clock: Clock
  /** The Mac's pin (section 2), part of every signed string. */
  pin: string
  epoch: Epoch
  nonces: NonceCache
  registry: DeviceRegistry
  failures: FailureGate
  /** Audit hook: never receives bodies, signatures or nonces. */
  audit?: (entry: { deviceId?: string; result: string; address: string }) => void
}

export interface IncomingRequest {
  method: string
  /** Raw request target (Node `req.url`). */
  target: string
  rawHeaders: string[]
  /** Exact body bytes, or null during large-body admission (digest checked later by `verifyBody`). */
  body: Buffer | null
  address: string
  /** Tailscale stable node ID of the connection (section 3). */
  nodeId: string
}

export type Refusal = { ok: false; status: number; body: Record<string, unknown> }
export type Verified = { ok: true; headers: AuthHeaders; target: Target; epoch: string }
export type Authenticated = Verified & { device: ActiveDevice }

const UNAUTHORIZED: Refusal = { ok: false, status: 401, body: { error: 'unauthorized' } }

const requestMessage = (prefix: SignedPrefix, pin: string, req: IncomingRequest, h: AuthHeaders, deviceId: string) =>
  signedString(prefix, { pin, epoch: h.epoch, deviceId, method: req.method.toUpperCase(), target: req.target, bodySha256: h.bodySha256, time: h.time, nonce: h.nonce })

/**
 * Verifies headers, signature, epoch, clock and nonce of a request signed by `key` under `prefix`,
 * with `keyId` in the device-id position. Shared by normal requests and pairing status.
 */
export function verifyRequest(deps: AuthDeps, req: IncomingRequest, prefix: SignedPrefix, keyId: string, key: KeyObject): Verified | Refusal {
  const epoch = deps.epoch.check()
  const raw = singleHeaders(req.rawHeaders, AUTH_HEADERS)
  const headers = raw && parseAuthHeaders(raw)
  const target = parseTarget(req.target)
  if (!headers || !target || headers.deviceId !== keyId) return UNAUTHORIZED
  if (req.body !== null && sha256hex(req.body) !== headers.bodySha256) return UNAUTHORIZED
  if (!verifySignature(key, requestMessage(prefix, deps.pin, req, headers, keyId), headers.sig)) return UNAUTHORIZED
  if (headers.epoch !== epoch) return { ok: false, status: 401, body: { error: 'epoch' } }
  const now = deps.clock.wall()
  if (Math.abs(now - Number(headers.time)) > CLOCK_WINDOW_MS) return { ok: false, status: 401, body: { error: 'clock', serverTime: now } }
  const reserved = deps.nonces.reserve(keyId, headers.nonce)
  if (reserved !== 'ok') return reserved === 'full' ? { ok: false, status: 503, body: { error: 'busy' } } : UNAUTHORIZED
  return { ok: true, headers, target, epoch }
}

/** Authenticates a normal request (prefix APEX-REQ-1) from a paired device. */
export function authenticate(deps: AuthDeps, req: IncomingRequest): Authenticated | Refusal {
  if (deps.failures.isBlocked(req.address)) return UNAUTHORIZED
  const deviceId = singleHeaders(req.rawHeaders, AUTH_HEADERS)?.get('x-apex-device') ?? ''
  const device = deviceId ? deps.registry.get(deviceId) : null
  if (!device || device.record.nodeId !== req.nodeId) {
    deps.failures.fail(req.address)
    deps.audit?.({ result: 'unknown-device', address: req.address })
    return UNAUTHORIZED
  }
  const result = verifyRequest(deps, req, 'APEX-REQ-1', deviceId, device.use)
  if (!result.ok) {
    if (result.body.error === 'unauthorized') {
      deps.failures.fail(req.address)
      deps.audit?.({ deviceId, result: 'bad-request-signature', address: req.address })
    }
    return result
  }
  return { ...result, device }
}

/** Second step of a large-body admission: the received body must match the signed digest. */
export const verifyBody = (auth: Authenticated, body: Buffer): boolean => sha256hex(body) === auth.headers.bodySha256

/** The `K_sens` signature (prefix APEX-SENS-1) over the same fields, for sensitive requests. */
export function verifySensitive(deps: AuthDeps, req: IncomingRequest, auth: Authenticated): boolean {
  const h = auth.headers
  return !!h.sigSens && verifySignature(auth.device.sens, requestMessage('APEX-SENS-1', deps.pin, req, h, h.deviceId), h.sigSens)
}
