// In-memory protocol state (SECURITY.md sections 6 and 7): server epoch, replay cache, operation
// table, command leases and presence. All of it belongs to one epoch: a rotation clears it, and the
// epoch in every signature makes anything signed before the rotation useless afterwards.

import { randomBytes } from 'node:crypto'
import type { Clock } from './protocol'

const JUMP_MS = 5_000

/**
 * The server epoch. Rotates on demand and whenever wall-clock progression differs from monotonic
 * progression by more than 5 s between two checks (a clock jump either way, or a sleep).
 */
export class Epoch {
  value = ''
  private lastWall = 0
  private lastMono = 0

  constructor(private clock: Clock, private onRotate: (reason: string) => void) {
    this.rotate('start')
  }

  /** Call before accepting each request. Returns the current epoch. */
  check(): string {
    const wall = this.clock.wall()
    const mono = this.clock.mono()
    const drift = (wall - this.lastWall) - (mono - this.lastMono)
    this.lastWall = wall
    this.lastMono = mono
    if (Math.abs(drift) > JUMP_MS) this.rotate('clock')
    return this.value
  }

  rotate(reason: string): void {
    this.value = randomBytes(16).toString('base64url')
    this.lastWall = this.clock.wall()
    this.lastMono = this.clock.mono()
    this.onRotate(reason)
  }
}

/** Atomic check-and-insert of `(device, nonce)`, kept `ttl` ms. Never evicts a live entry. */
export class NonceCache {
  private entries = new Map<string, number>()

  constructor(private clock: Clock, private ttl = 300_000, private capacity = 50_000) {}

  reserve(deviceId: string, nonce: string): 'ok' | 'replay' | 'full' {
    const now = this.clock.mono()
    // Entries share one ttl and `mono` only grows, so insertion order is expiry order.
    for (const [key, expiry] of this.entries) {
      if (expiry > now) break
      this.entries.delete(key)
    }
    const key = `${deviceId}:${nonce}`
    if (this.entries.has(key)) return 'replay'
    if (this.entries.size >= this.capacity) return 'full'
    this.entries.set(key, now + this.ttl)
    return 'ok'
  }

  clear(): void {
    this.entries.clear()
  }

  get size(): number {
    return this.entries.size
  }
}

export type OperationResult = { ok: true; value: unknown } | { ok: false; code: string }
type Operation = { binding: string; done: false } | { binding: string; done: true; result: OperationResult }

/**
 * Idempotency of mutations (section 6): an operation id is reserved before dispatch, bound to the
 * method, target and body digest, and kept for the whole epoch.
 */
export class Operations {
  private ops = new Map<string, Operation>()

  constructor(private capacity = 20_000) {}

  reserve(deviceId: string, operationId: string, binding: string):
    | { kind: 'new' } | { kind: 'running' } | { kind: 'done'; result: OperationResult } | { kind: 'conflict' } | { kind: 'full' } {
    const found = this.lookup(deviceId, operationId, binding)
    if (found.kind !== 'none') return found
    if (this.ops.size >= this.capacity) return { kind: 'full' }
    this.ops.set(`${deviceId}:${operationId}`, { binding, done: false })
    return { kind: 'new' }
  }

  /** Looks an operation up without reserving it (section 6: a known operation never needs step 7). */
  lookup(deviceId: string, operationId: string, binding: string):
    | { kind: 'none' } | { kind: 'running' } | { kind: 'done'; result: OperationResult } | { kind: 'conflict' } {
    const op = this.ops.get(`${deviceId}:${operationId}`)
    if (!op) return { kind: 'none' }
    if (op.binding !== binding) return { kind: 'conflict' }
    return op.done ? { kind: 'done', result: op.result } : { kind: 'running' }
  }

  get size(): number { return this.ops.size }

  complete(deviceId: string, operationId: string, result: OperationResult): void {
    const key = `${deviceId}:${operationId}`
    const op = this.ops.get(key)
    if (op && !op.done) this.ops.set(key, { binding: op.binding, done: true, result })
  }

  clear(): void { this.ops.clear() }
}

/**
 * One Face ID per use of the app (the user, 2026-10-16 and 17, SECURITY.md v3.4 section 7): the lease
 * lives while the app is used and up to 16 minutes without heartbeat (the phone allows 15 away), at
 * most 1 hour without a lease-gated request and 12 hours in total. The iPhone releases it when the
 * phone locks. Presence still follows the 60 s heartbeat rule.
 */
export const LEASE_IDLE_MS = 60 * 60_000
export const LEASE_MAX_MS = 12 * 60 * 60_000
/** 16 minutes: the iPhone asks Face ID again after 15 minutes away (v3.4), its last heartbeat being up to 20 s older. */
export const LEASE_AWAY_MS = 16 * 60_000
export const HEARTBEAT_MS = 60_000

interface Lease {
  id: string
  openedAt: number
  lastCommandAt: number
  lastHeartbeatAt: number
}

interface Foreground {
  conversationId: string | null
  foreground: boolean
  at: number
}

/**
 * Command leases and presence (section 7). Both depend on signed client heartbeats (`setActive`
 * every 20 s); presence needs one at most 60 s old, the lease one at most 5 minutes old (the app in
 * the background sends none); server heartbeats never count. Lease heartbeats and releases name
 * the lease: a message about a superseded lease never touches the current one.
 */
export class Leases {
  private leases = new Map<string, Lease>()
  private presence = new Map<string, Foreground>()
  private streams = new Map<string, number>()

  constructor(private clock: Clock) {}

  /** Opens a new lease for the device (a K_sens-signed request was verified by the caller). */
  open(deviceId: string): string {
    const now = this.clock.mono()
    const id = randomBytes(16).toString('base64url')
    this.leases.set(deviceId, { id, openedAt: now, lastCommandAt: now, lastHeartbeatAt: now })
    // Opening happens in the foreground: it counts as a presence heartbeat too.
    const p = this.presence.get(deviceId)
    this.presence.set(deviceId, { conversationId: p?.conversationId ?? null, foreground: true, at: now })
    return id
  }

  /** Whether `leaseId` is the device's live lease; when it is and `use` is set, records a command. */
  check(deviceId: string, leaseId: unknown, use = false): 'ok' | 'none' | 'stale' | 'expired' {
    const lease = this.leases.get(deviceId)
    if (!lease) return 'none'
    if (typeof leaseId !== 'string' || leaseId !== lease.id) return 'stale'
    const now = this.clock.mono()
    const expired = now - lease.lastCommandAt > LEASE_IDLE_MS || now - lease.openedAt > LEASE_MAX_MS
      || now - lease.lastHeartbeatAt > LEASE_AWAY_MS
    if (expired) {
      this.leases.delete(deviceId)
      return 'expired'
    }
    if (use) lease.lastCommandAt = now
    return 'ok'
  }

  /**
   * Signed client heartbeat (`setActive`). Presence always follows it. With the device's live
   * `leaseId`, `foreground: true` renews the lease and `foreground: false` releases it; any other or
   * no lease id leaves the lease untouched. A heartbeat never creates or revives a lease.
   */
  heartbeat(deviceId: string, conversationId: string | null, foreground: boolean, leaseId?: string): void {
    const now = this.clock.mono()
    this.presence.set(deviceId, { conversationId, foreground, at: now })
    const lease = this.leases.get(deviceId)
    if (!lease || leaseId === undefined || leaseId !== lease.id) return
    if (!foreground) {
      this.leases.delete(deviceId)
      return
    }
    // An expired lease is removed here, never renewed: a late heartbeat cannot revive it.
    if (this.check(deviceId, leaseId) === 'ok') lease.lastHeartbeatAt = now
  }

  streamOpened(deviceId: string): void {
    this.streams.set(deviceId, (this.streams.get(deviceId) ?? 0) + 1)
  }

  streamClosed(deviceId: string): void {
    const n = (this.streams.get(deviceId) ?? 1) - 1
    if (n > 0) this.streams.set(deviceId, n)
    else this.streams.delete(deviceId)
  }

  /** The conversation this device shows in the foreground, if its heartbeat and stream are live. */
  presentOn(deviceId: string): string | null {
    const p = this.presence.get(deviceId)
    if (!p || !p.foreground || !this.streams.get(deviceId) || this.clock.mono() - p.at > HEARTBEAT_MS) return null
    return p.conversationId
  }

  endDevice(deviceId: string): void {
    this.leases.delete(deviceId)
    this.presence.delete(deviceId)
  }

  /** Epoch rotation, access off, reset: every lease ends; presence must be re-announced. */
  endAll(): void {
    this.leases.clear()
    this.presence.clear()
  }
}

/** Per-address failure counter: 10 failures within 5 minutes block the address for 15 minutes. */
export class FailureGate {
  private failures = new Map<string, number[]>()
  private blocked = new Map<string, number>()

  constructor(private clock: Clock, private limit = 10, private windowMs = 5 * 60_000, private blockMs = 15 * 60_000) {}

  isBlocked(address: string): boolean {
    const until = this.blocked.get(address)
    if (until === undefined) return false
    if (this.clock.mono() < until) return true
    this.blocked.delete(address)
    return false
  }

  fail(address: string): void {
    const now = this.clock.mono()
    const recent = (this.failures.get(address) ?? []).filter((t) => now - t < this.windowMs)
    recent.push(now)
    if (recent.length >= this.limit) {
      this.blocked.set(address, now + this.blockMs)
      this.failures.delete(address)
    } else {
      this.failures.set(address, recent)
    }
  }
}
