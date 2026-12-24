// Approval registry (SECURITY.md section 8): fed synchronously from Apex's `emit`, it gives every
// pending engine request a fresh single-use id bound to the exact request object, its complete
// input and its sensitivity. The phone approves what it was shown, or nothing happens.

import { createHash, randomBytes } from 'node:crypto'
import { hideVaultPassword } from '../../../src/shared/passwordVault'
import type { PermissionRequest, Provider, RelaisEvent } from '../../../src/shared/types'
import { capMap, compact } from './protocol'

export interface ApprovalRecord {
  approvalId: string
  conversationId: string
  provider: Provider
  accountId: string | null
  requestId: string
  /** The engine's own pending request object: identity is checked again just before answering. */
  ref: PermissionRequest
  toolName: string
  sensitive: boolean
  /** Exact bytes served at `conv/<id>/request/<approvalId>`; `digest` is their SHA-256. */
  display: Buffer
  digest: string
  createdAt: number
}

export interface ApprovalDeps {
  mono: () => number
  accountOf: (conversationId: string) => string | null
  /** Sensitivity decided by the core from its own state (section 7). */
  isSensitive: (conversationId: string, request: PermissionRequest) => boolean
}

export const APPROVAL_TTL_MS = 10 * 60_000

type ConsumeResult = { ok: true; record: ApprovalRecord } | { ok: false; code: 'not_found' | 'stale' | 'digest' | 'replaced' }

export class Approvals {
  private byId = new Map<string, ApprovalRecord>()
  private consumed = new Map<string, string>()

  constructor(private deps: ApprovalDeps) {}

  /** Called synchronously from `emit`, before any queue. */
  observe(e: RelaisEvent): void {
    if (e.type === 'session-removed') {
      for (const r of [...this.byId.values()]) if (r.conversationId === e.sessionId) this.byId.delete(r.approvalId)
      return
    }
    if (e.type !== 'session') return
    const ev = e.event
    if (ev.type === 'permission') {
      this.revoke(e.sessionId, ev.request.requestId)
      this.create(e.sessionId, ev.request)
    } else if (ev.type === 'permission-cleared') {
      this.revoke(e.sessionId, ev.requestId)
    }
  }

  /** The approval id to announce when an engine request is cleared (live, or just consumed). */
  clearedId(conversationId: string, requestId: string): string | null {
    const live = this.byRequest(conversationId, requestId)
    if (live) return live.approvalId
    const key = `${conversationId}:${requestId}`
    const id = this.consumed.get(key) ?? null
    this.consumed.delete(key)
    return id
  }

  /** The live record of an engine request, if any. */
  byRequest(conversationId: string, requestId: string): ApprovalRecord | null {
    for (const r of this.byId.values()) if (r.conversationId === conversationId && r.requestId === requestId) return r
    return null
  }

  /** Creates a record for a pending request the registry has not seen (e.g. found in a snapshot). */
  ensure(conversationId: string, request: PermissionRequest): ApprovalRecord {
    const known = this.byRequest(conversationId, request.requestId)
    if (known?.ref === request) return known
    if (known) this.byId.delete(known.approvalId)
    return this.create(conversationId, request)
  }

  private revoke(conversationId: string, requestId: string): void {
    for (const r of [...this.byId.values()]) if (r.conversationId === conversationId && r.requestId === requestId) this.byId.delete(r.approvalId)
  }

  private create(conversationId: string, request: PermissionRequest): ApprovalRecord {
    const approvalId = randomBytes(16).toString('base64url')
    const sensitive = this.deps.isSensitive(conversationId, request)
    const provider = request.provider ?? 'claude'
    const display = Buffer.from(JSON.stringify(compact({
      approvalId, conversationId, provider, toolName: request.toolName,
      description: request.description || undefined, input: hideVaultPassword(request.input), sensitive
    })), 'utf8')
    const record: ApprovalRecord = {
      approvalId, conversationId, provider, accountId: this.deps.accountOf(conversationId),
      requestId: request.requestId, ref: request, toolName: request.toolName, sensitive, display,
      digest: createHash('sha256').update(display).digest('hex'), createdAt: this.deps.mono()
    }
    this.byId.set(approvalId, record)
    return record
  }

  private expired = (r: ApprovalRecord): boolean => this.deps.mono() - r.createdAt > APPROVAL_TTL_MS

  /** An active, unexpired record, read without consuming it (checks happen before `consume`). */
  get(conversationId: string, approvalId: string): ApprovalRecord | null {
    const r = this.byId.get(approvalId)
    return r && r.conversationId === conversationId && !this.expired(r) ? r : null
  }

  /**
   * Pending approvals of a conversation for its first page (section 8, recovery). An expired record
   * whose engine request is still the same pending object is reissued with a new id, new bytes and
   * a new expiry; the expired id is never reactivated. Expired records of gone requests are dropped.
   */
  snapshot(conversationId: string, current: (requestId: string) => PermissionRequest | undefined): ApprovalRecord[] {
    const out: ApprovalRecord[] = []
    for (const r of [...this.byId.values()]) {
      if (r.conversationId !== conversationId) continue
      if (!this.expired(r)) { out.push(r); continue }
      this.byId.delete(r.approvalId)
      if (current(r.requestId) === r.ref) out.push(this.create(conversationId, r.ref))
    }
    return out
  }

  /** Any record of this conversation not yet answered or cleared, expired ones included. */
  hasAny(conversationId: string): boolean {
    for (const r of this.byId.values()) if (r.conversationId === conversationId) return true
    return false
  }

  pending(conversationId: string): ApprovalRecord[] {
    return [...this.byId.values()].filter((r) => r.conversationId === conversationId && !this.expired(r))
  }

  /**
   * Single-use: the record must exist, belong to the conversation, match the digest the phone
   * computed over the bytes it displayed, and still be the engine's current pending object.
   * On success the record is removed before the caller answers the engine (same tick).
   */
  consume(conversationId: string, approvalId: string, digest: string, current: (requestId: string) => PermissionRequest | undefined): ConsumeResult {
    const r = this.byId.get(approvalId)
    if (!r || r.conversationId !== conversationId) return { ok: false, code: 'not_found' }
    // An expired record stays for `snapshot`, which reissues it if the request is still pending.
    if (this.expired(r)) return { ok: false, code: 'stale' }
    if (r.digest !== digest) return { ok: false, code: 'digest' }
    if (current(r.requestId) !== r.ref) {
      this.byId.delete(approvalId)
      return { ok: false, code: 'replaced' }
    }
    this.byId.delete(approvalId)
    this.consumed.set(`${r.conversationId}:${r.requestId}`, approvalId)
    capMap(this.consumed, 256)
    return { ok: true, record: r }
  }

  /**
   * Only for a reset of the whole remote identity. Switching access off does not clear the registry
   * (section 8: the observer lives from Apex's start), and epochs do not matter here: records are
   * bound to engine objects.
   */
  clear(): void { this.byId.clear() }
}
