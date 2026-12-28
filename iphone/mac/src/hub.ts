// Event hub (SECURITY.md sections 7 and 9): turns Apex's events into projected lines with sequence
// numbers, keeps a bounded replay buffer, and serves each device's stream. Item content and drafts
// only reach a device present on that conversation. Unknown event types are dropped.

import type { Account, Item, ItemPatch, LimitInfo, Prefs, RelaisEvent, SessionSummary } from '../../../src/shared/types'
import type { GitHubBridgeSnapshot } from '../../../src/shared/githubBridge'
import { isModuleEnabled } from '../../../src/shared/modules'
import { hideVaultPassword } from '../../../src/shared/passwordVault'
import type { ApprovalRecord } from './approvals'
import { Redactor, projectAccount, projectAgentChat, projectItem, projectLimit, projectPrefs, projectProjects, projectSummary, type RemoteAgentChat, type RemoteProject, type RemoteSummary } from './project'
import { capMap, compact } from './protocol'
import type { FolderRule } from './validate'
import { remoteAllowForbidden } from './sensitivity'

const BUFFER_EVENTS = 4_000
const BUFFER_BYTES = 16 * 1024 * 1024
/** Text being written reaches the phone 4 times a second: smooth to read, and 2.5x less radio and
 *  redraw work than every 100 ms (the phone shows it only inside an opened Process row). */
export const DRAFT_MS = 250
const KIND_CONVERSATIONS = 64
const RECENT_PRESENCE_MS = 60_000
/** Background-task signals can arrive many times a second: the phones' catalog follows them at most once per window. */
export const BACKGROUND_PUBLISH_MS = 250
/** After the last phone disconnects for this long, stop projecting and buffering until one syncs again. */
export const HUB_IDLE_MS = 20 * 60_000

export interface HubDeps {
  home: string
  rule: FolderRule
  accounts(): Account[]
  prefs(): Prefs
  summaries(): SessionSummary[]
  /** Direct membership check by id when available (returns undefined to fall back to catalog/baseline). */
  hasConversation?(id: string): boolean | undefined
  /** The conversation a device shows in the foreground, if any (Leases.presentOn). */
  presentOn(deviceId: string): string | null
  wallet?(): { address: string } | null
  projects?(): { id: string; name: string; cwd?: string }[]
  defaultFolder?(): string | null
  /** Opaque item handle minting so live items carry handles without forcing a page reload (v3.13). */
  handleFor?(conversationId: string, itemId: string): string
  agentChat?(): GitHubBridgeSnapshot | null
  now?(): number
}

interface Buffered { seq: number; content?: string; line: string }

export interface Subscriber {
  deviceId: string
  /** Client opted into `draft-delta` frames (`?deltas=1`, v3.13). */
  draftDeltas?: boolean
  /** Returns false when the consumer is over its budget (the caller handles disconnection). */
  write(line: string): boolean
  close(): void
}

/** The approval as the phone's event and first page show it (no engine request id). */
export function projectApproval(r: ApprovalRecord): Record<string, unknown> {
  const input = hideVaultPassword((r.ref.input ?? {}) as Record<string, unknown>)
  const preview = JSON.stringify(input)
  return compact({
    approvalId: r.approvalId, provider: r.provider, toolName: r.toolName,
    description: r.ref.description ? r.ref.description.slice(0, 2_000) : undefined,
    inputPreview: preview.length > 400 ? `${preview.slice(0, 400)}…` : preview,
    sensitive: r.sensitive,
    macOnly: r.provider === 'antigravity' && remoteAllowForbidden(r.ref) ? true : undefined,
    questions: r.toolName === 'AskUserQuestion' && Array.isArray(input.questions) ? input.questions : undefined
  })
}

export class Hub {
  seq = 0
  active = false
  private publishing = false
  private floorSeq = 0
  private idleSince: number | null = null
  private idleTimer: NodeJS.Timeout | null = null
  private buffer: Buffered[] = []
  private bufferBytes = 0
  private baseline = new Map<string, string>()
  private subscribers = new Set<Subscriber>()
  private limits = new Map<string, LimitInfo>()
  private drafts = new Map<string, { text: string | null; thinking: boolean }>()
  private draftTimers = new Map<string, NodeJS.Timeout>()
  private lastDraftFlushAt = new Map<string, number>()
  private lastSentDraft = new Map<Subscriber, Map<string, { text: string | null; thinking: boolean }>>()
  private kinds = new Map<string, Map<string, Item['kind']>>()
  /** Highest seq at which a conversation mutated (items, status, approval, limit, catalog change). */
  private convMutatedSeq = new Map<string, number>()
  /** Conversations a device was recently present on: keeps their items in replay buffer across short drops. */
  private recentPresence = new Map<string, number>()
  private lastAgentChatJson = ''
  /**
   * Projection and JSON of each summary object already published. Apex replaces a summary object whenever its
   * content changes, so an unchanged conversation costs a lookup instead of a projection and a serialization.
   */
  private projected = new WeakMap<SessionSummary, { p: RemoteSummary; json: string; linked: boolean; background: SessionSummary['background'] }>()
  private backgroundPublishedAt = Number.NEGATIVE_INFINITY
  private backgroundTimer: NodeJS.Timeout | null = null
  redactor = new Redactor([])

  constructor(private deps: HubDeps) {}

  private now = (): number => this.deps.now?.() ?? Date.now()

  /** Starts serving (remote access on): stays dormant with zero projection work until a phone syncs. */
  activate(): void {
    this.active = true
    this.publishing = false
    this.idleSince = null
    this.clearIdleTimer()
    this.buffer = []
    this.bufferBytes = 0
    this.baseline.clear()
    this.convMutatedSeq.clear()
    this.floorSeq = this.seq
    this.redactor = new Redactor(this.deps.accounts())
    this.lastAgentChatJson = ''
  }

  deactivate(): void {
    this.active = false
    this.publishing = false
    this.idleSince = null
    this.clearIdleTimer()
    this.closeAll()
    this.buffer = []
    this.bufferBytes = 0
    this.baseline.clear()
    this.convMutatedSeq.clear()
    this.recentPresence.clear()
    this.lastSentDraft.clear()
    this.lastDraftFlushAt.clear()
    this.lastAgentChatJson = ''
    if (this.seq > 0) { this.seq++; this.floorSeq = this.seq }
    for (const t of this.draftTimers.values()) clearTimeout(t)
    this.draftTimers.clear()
    this.cancelBackgroundPublish()
  }

  private clearIdleTimer(): void {
    if (!this.idleTimer) return
    clearTimeout(this.idleTimer)
    this.idleTimer = null
  }

  private armIdleTimer(): void {
    this.clearIdleTimer()
    if (!this.active || !this.publishing || this.subscribers.size > 0) return
    this.idleSince = this.now()
    this.idleTimer = setTimeout(() => { this.idleTimer = null; this.checkIdle() }, HUB_IDLE_MS)
    this.idleTimer.unref?.()
  }

  private checkIdle(): boolean {
    if (!this.publishing || this.subscribers.size > 0 || this.idleSince === null) return false
    if (this.now() - this.idleSince < HUB_IDLE_MS) return false
    this.sleep()
    return true
  }

  private sleep(): void {
    this.publishing = false
    this.idleSince = null
    this.clearIdleTimer()
    this.cancelBackgroundPublish()
    this.buffer = []
    this.bufferBytes = 0
    this.baseline.clear()
    this.lastAgentChatJson = ''
    this.convMutatedSeq.clear()
    // Advance seq so no phone holding an earlier seq can ever match `since === this.seq`
    // or `ifSeq >= convSeqOf(id)`: returning phones must resync with a full snapshot.
    this.seq++
    this.floorSeq = this.seq
  }

  /** Changes were not followed while it slept: a page or a list read meanwhile is never taken for the current one. */
  private publishAgain(): void {
    this.publishing = true
    this.buffer = []
    this.bufferBytes = 0
    this.floorSeq = ++this.seq
  }

  private wake(): void {
    this.publishAgain()
    this.convMutatedSeq.clear()
    this.redactor = new Redactor(this.deps.accounts())
    const sessions = this.deps.summaries()
    const ids = new Set(sessions.map((s) => s.id))
    const next = new Map<string, string>()
    for (const s of sessions) next.set(s.id, this.projectedSummary(s, ids).json)
    this.baseline = next
    this.lastAgentChatJson = ''
  }

  // ---- state kept whatever the switch says ----

  limitOf = (id: string): LimitInfo | null => this.limits.get(id) ?? null
  draftOf = (id: string): { text: string | null; thinking: boolean } | null => this.drafts.get(id) ?? null
  kindOf = (id: string, itemId: string): Item['kind'] | undefined => this.kinds.get(id)?.get(itemId)
  convSeqOf = (id: string): number => Math.max(this.floorSeq, this.convMutatedSeq.get(id) ?? 0)
  private summaryIds = (): Set<string> => new Set(this.deps.summaries().map((s) => s.id))

  private validConversations(ids?: ReadonlySet<string>): { has(id: string): boolean } {
    if (ids) return ids
    const lookup = this.deps.hasConversation
    if (!lookup) return this.publishing ? this.baseline : this.summaryIds()
    let fallback: { has(id: string): boolean } | null = null
    return {
      has: (id) => {
        const direct = lookup(id)
        if (direct !== undefined) return direct
        return (fallback ??= this.publishing ? this.baseline : this.summaryIds()).has(id)
      }
    }
  }

  /** Marks a conversation as recently viewed by a phone so short disconnects still buffer its items. */
  notePresent(conversationId: string | null): void {
    if (!conversationId) return
    this.recentPresence.set(conversationId, this.now())
    capMap(this.recentPresence, 64)
  }

  private isWatched(conversationId: string): boolean {
    for (const s of this.subscribers) if (this.deps.presentOn(s.deviceId) === conversationId) return true
    const at = this.recentPresence.get(conversationId)
    if (at !== undefined && this.now() - at <= RECENT_PRESENCE_MS) return true
    if (at !== undefined) this.recentPresence.delete(conversationId)
    return false
  }

  /** True when `since` is still covered by the global replay buffer (no full re-bootstrap needed). */
  canResumeFrom(since: number): boolean {
    if (!this.publishing || this.checkIdle()) return false
    if (since > this.seq || since < this.floorSeq) return false
    if (since === this.seq) return true
    return since >= (this.buffer[0]?.seq ?? this.seq + 1) - 1
  }

  /**
   * True when conversation `id` has no change since `ifSeq`. A page read after an unsent change carries the sequence before
   * it: read once more, it comes whole. Only the phone knows what it received, so nothing here guesses it.
   */
  isConvUnchanged(id: string, ifSeq: number): boolean {
    return this.publishing && !this.checkIdle() && ifSeq <= this.seq && ifSeq >= this.convSeqOf(id)
  }

  /** Emits a funding approval change notification so phones stop polling while idle (v3.13). */
  notifyFunding(conversationId: string): void {
    if (this.active && this.publishing && !this.checkIdle()) this.touch(conversationId, { t: 'funding', c: conversationId })
  }

  projectAgentChat(ids?: ReadonlySet<string>): RemoteAgentChat | null {
    try {
      if (!isModuleEnabled(this.deps.prefs(), 'githubBridge')) return null
      const snap = this.deps.agentChat?.()
      return snap ? projectAgentChat(snap, this.redactor, this.validConversations(ids)) : null
    } catch {
      return null
    }
  }

  /** Remembers item kinds so later patches without a kind (tool results) can be projected. */
  rememberKinds(conversationId: string, items: (Item | ItemPatch)[]): void {
    const map = this.kinds.get(conversationId) ?? new Map<string, Item['kind']>()
    this.kinds.delete(conversationId)
    this.kinds.set(conversationId, map)
    capMap(this.kinds, KIND_CONVERSATIONS)
    for (const it of items) if (it.kind) map.set(String(it.id), it.kind as Item['kind'])
  }

  projectSummaries(): RemoteSummary[] {
    const sessions = this.deps.summaries()
    const ids = new Set(sessions.map((s) => s.id))
    return sessions.map((s) => this.projectedSummary(s, ids).p)
  }

  private prepareBootstrap() {
    this.checkIdle()
    const wasPublishing = this.publishing
    this.redactor = new Redactor(this.deps.accounts())
    const rawSessions = this.deps.summaries()
    const ids = new Set(rawSessions.map((s) => s.id))
    const sessions: RemoteSummary[] = []
    const sessionsJson: string[] = []
    const nextBaseline = !wasPublishing && this.active ? new Map<string, string>() : null
    for (const s of rawSessions) {
      const entry = this.projectedSummary(s, ids)
      sessions.push(entry.p)
      sessionsJson.push(entry.json)
      nextBaseline?.set(s.id, entry.json)
    }
    const agentChat = this.projectAgentChat(ids) ?? undefined
    const agentChatJson = agentChat !== undefined ? JSON.stringify(agentChat) : undefined
    if (this.active) {
      if (!wasPublishing) {
        this.publishAgain()
        this.baseline = nextBaseline!
        this.lastAgentChatJson = agentChatJson ?? ''
      }
      if (this.subscribers.size === 0) this.armIdleTimer()
    }
    return {
      seq: this.seq,
      accounts: this.deps.accounts().map((a) => projectAccount(a, this.redactor)),
      prefs: projectPrefs(this.deps.prefs(), this.deps.rule, this.deps.defaultFolder?.()),
      sessions, sessionsJson, wallet: this.wallet(), projects: this.projects(), agentChat, agentChatJson
    }
  }

  bootstrap(): Record<string, unknown> {
    const b = this.prepareBootstrap()
    return compact({ seq: b.seq, accounts: b.accounts, prefs: b.prefs, sessions: b.sessions, wallet: b.wallet, projects: b.projects, agentChat: b.agentChat })
  }

  /** Encodes the full bootstrap response directly from cached per-summary JSON (one encoding per item). */
  bootstrapJson(v: number, epoch: string, capabilities: Record<string, boolean>): Buffer {
    const b = this.prepareBootstrap()
    const parts = [
      `"v":${JSON.stringify(v)}`,
      `"epoch":${JSON.stringify(epoch)}`,
      `"seq":${b.seq}`,
      `"accounts":${JSON.stringify(b.accounts)}`,
      `"prefs":${JSON.stringify(b.prefs)}`,
      `"sessions":[${b.sessionsJson.join(',')}]`,
      `"wallet":${JSON.stringify(b.wallet)}`,
      `"projects":${JSON.stringify(b.projects)}`
    ]
    if (b.agentChatJson !== undefined) parts.push(`"agentChat":${b.agentChatJson}`)
    parts.push(`"capabilities":${JSON.stringify(capabilities)}`)
    return Buffer.from(`{${parts.join(',')}}`, 'utf8')
  }

  private projects(): RemoteProject[] {
    try { return projectProjects(this.deps.projects?.() ?? [], this.deps.rule) } catch { return [] }
  }

  /** Only a well-formed EVM address leaves the Mac. */
  private wallet(): { address: string } | null {
    try {
      const w = this.deps.wallet?.()
      return w && /^0x[0-9a-fA-F]{40}$/.test(w.address) ? { address: w.address } : null
    } catch {
      return null
    }
  }

  // ---- events ----

  /**
   * Called synchronously from Apex's `emit` (after the approval registry). `approval` is the record
   * created for a `permission` event; `clearedApprovalId` the record revoked by a clear.
   */
  observe(e: RelaisEvent, extra: { approval?: ApprovalRecord | null; clearedApprovalId?: string | null } = {}): void {
    if (e.type === 'session') {
      const c = e.sessionId, ev = e.event
      if (ev.type === 'limit') ev.limit ? this.limits.set(c, ev.limit) : this.limits.delete(c)
      else if (ev.type === 'items') this.rememberKinds(c, ev.patches)
      else if (ev.type === 'draft') this.drafts.set(c, { text: ev.text, thinking: ev.thinking })
      else if (ev.type === 'status' && ev.status === 'idle') { this.drafts.delete(c); this.clearDraftHistory(c) }
    } else if (e.type === 'session-removed') {
      this.limits.delete(e.sessionId)
      this.drafts.delete(e.sessionId)
      this.clearDraftHistory(e.sessionId)
      this.kinds.delete(e.sessionId)
      this.convMutatedSeq.delete(e.sessionId)
      this.recentPresence.delete(e.sessionId)
    } else if (e.type === 'accounts') {
      this.redactor = new Redactor(e.accounts)
    }
    if (!this.active || !this.publishing || this.checkIdle()) return

    switch (e.type) {
      case 'session': {
        const c = e.sessionId, ev = e.event
        switch (ev.type) {
          case 'items': {
            this.markConvMutated(c)
            // Skip projecting and buffering items for unwatched background Mac conversations so they
            // never evict global catalog/status/permission events from the shared replay buffer.
            if (!this.isWatched(c)) break
            const items = ev.patches.flatMap((p) => {
              const proj = projectItem(p, this.redactor, (id) => this.kindOf(c, id) ?? ('result' in p || 'done' in p ? 'tool' : undefined))
              if (!proj) return []
              const k = (p.kind as Item['kind'] | undefined) ?? this.kindOf(c, String(p.id))
              if (this.deps.handleFor && (k === 'tool' || k === 'thinking' || k === 'text' || k === 'user')) proj.h = this.deps.handleFor(c, String(p.id))
              return [proj]
            })
            if (items.length) this.push({ t: 'items', c, items }, c)
            break
          }
          case 'draft': this.scheduleDraft(c); break
          case 'status': this.touch(c, { t: 'status', c, status: ev.status }); break
          case 'permission': if (extra.approval) this.touch(c, { t: 'permission', c, approval: projectApproval(extra.approval) }); break
          case 'permission-cleared': if (extra.clearedApprovalId) this.touch(c, { t: 'permission-cleared', c, approvalId: extra.clearedApprovalId }); break
          case 'limit': this.touch(c, { t: 'limit', c, limit: projectLimit(ev.limit, this.redactor) }); break
          case 'turn-done': this.clearDraftHistory(c); this.touch(c, { t: 'turn-done', c, isError: ev.isError }); break
          case 'background': this.publishBackground(); break
        }
        break
      }
      case 'catalog': this.cancelBackgroundPublish(); this.publishCatalog(e.sessions); break
      case 'accounts':
        this.push({ t: 'accounts', accounts: e.accounts.map((a) => projectAccount(a, this.redactor)) })
        break
      case 'prefs': this.push({ t: 'prefs', prefs: projectPrefs(e.prefs, this.deps.rule, this.deps.defaultFolder?.()) }); break
      case 'session-removed': this.push({ t: 'removed', c: e.sessionId }); break
      case 'projects': this.push({ t: 'projects', projects: projectProjects(e.projects, this.deps.rule) }); break
      case 'github-bridge': {
        if (!isModuleEnabled(this.deps.prefs(), 'githubBridge')) break
        const snapshot = projectAgentChat(e.snapshot, this.redactor, this.validConversations())
        if (!snapshot) break
        const serialized = JSON.stringify(snapshot)
        if (serialized !== this.lastAgentChatJson) {
          this.lastAgentChatJson = serialized
          const seq = ++this.seq
          this.pushLine(seq, `{"seq":${seq},"t":"agent-chat","snapshot":${serialized}}`)
        }
        break
      }
      default: break // `browser`, `open-session`, and any future unprojected event type.
    }
  }

  private markConvMutated(c: string): void {
    this.convMutatedSeq.set(c, this.seq + 1)
  }

  private touch(c: string, event: Record<string, unknown>, content?: string): void {
    this.markConvMutated(c)
    this.push(event, content)
  }

  private clearDraftHistory(c: string): void {
    this.lastDraftFlushAt.delete(c)
    for (const m of this.lastSentDraft.values()) m.delete(c)
  }

  /** The first background signal is published at once, later ones together at the end of the window. */
  private publishBackground(): void {
    if (this.backgroundTimer) return
    const wait = this.backgroundPublishedAt + BACKGROUND_PUBLISH_MS - this.now()
    if (wait <= 0) {
      this.backgroundPublishedAt = this.now()
      this.publishCatalog(this.deps.summaries())
      return
    }
    this.backgroundTimer = setTimeout(() => {
      this.backgroundTimer = null
      if (!this.active || !this.publishing || this.checkIdle()) return
      this.backgroundPublishedAt = this.now()
      this.publishCatalog(this.deps.summaries())
    }, wait)
  }

  /** A catalog event carries a list at least as recent as any pending background signal. */
  private cancelBackgroundPublish(): void {
    if (!this.backgroundTimer) return
    clearTimeout(this.backgroundTimer)
    this.backgroundTimer = null
  }

  private projectedSummary(s: SessionSummary, ids: ReadonlySet<string>): { p: RemoteSummary; json: string } {
    const linked = !!s.coordinatorId && ids.has(s.coordinatorId)
    const cached = this.projected.get(s)
    if (cached && cached.linked === linked && cached.background === s.background) return cached
    const p = projectSummary(s, this.deps.home, ids), entry = { p, json: JSON.stringify(p), linked, background: s.background }
    this.projected.set(s, entry)
    return entry
  }

  private publishCatalog(sessions: SessionSummary[]): void {
    const ids = new Set(sessions.map((s) => s.id))
    const upsertJson: string[] = []
    const next = new Map<string, string>()
    for (const s of sessions) {
      const { json } = this.projectedSummary(s, ids)
      next.set(s.id, json)
      if (this.baseline.get(s.id) !== json) { upsertJson.push(json); this.markConvMutated(s.id) }
    }
    const remove = [...this.baseline.keys()].filter((id) => !next.has(id))
    this.baseline = next
    if (upsertJson.length || remove.length) {
      const seq = ++this.seq
      this.pushLine(seq, `{"seq":${seq},"t":"catalog","upsert":[${upsertJson.join(',')}],"remove":${JSON.stringify(remove)}}`)
    }
  }

  private flushDraft(c: string): void {
    this.lastDraftFlushAt.set(c, this.now())
    const d = this.drafts.get(c)
    if (!d) return
    let fullLine: string | null = null
    for (const s of this.subscribers) {
      if (this.deps.presentOn(s.deviceId) !== c) continue
      let sent = this.lastSentDraft.get(s)
      if (!sent) this.lastSentDraft.set(s, (sent = new Map()))
      const prev = sent.get(c)
      if (prev && prev.text === d.text && prev.thinking === d.thinking) continue
      if (s.draftDeltas && prev && prev.text !== null && d.text !== null && prev.thinking === d.thinking && d.text.startsWith(prev.text)) {
        const append = d.text.slice(prev.text.length)
        if (append.length) { sent.set(c, { ...d }); this.deliver(s, JSON.stringify({ t: 'draft-delta', c, append })) }
        continue
      }
      sent.set(c, { ...d })
      this.deliver(s, (fullLine ??= JSON.stringify({ t: 'draft', c, text: d.text, thinking: d.thinking })))
    }
  }

  private scheduleDraft(c: string): void {
    if (this.draftTimers.has(c)) return
    // Guard: zero timers and zero JSON serialization when no phone is looking at this conversation.
    if (![...this.subscribers].some((s) => this.deps.presentOn(s.deviceId) === c)) return
    const elapsed = this.now() - (this.lastDraftFlushAt.get(c) ?? Number.NEGATIVE_INFINITY)
    if (elapsed >= DRAFT_MS) { this.flushDraft(c); return }
    this.draftTimers.set(c, setTimeout(() => { this.draftTimers.delete(c); this.flushDraft(c) }, Math.max(1, DRAFT_MS - elapsed)))
  }

  private push(event: Record<string, unknown>, content?: string): void {
    const seq = ++this.seq
    this.pushLine(seq, JSON.stringify({ seq, ...event }), content)
  }

  private pushLine(seq: number, line: string, content?: string): void {
    this.buffer.push({ seq, content, line })
    this.bufferBytes += line.length
    while (this.buffer.length > BUFFER_EVENTS || this.bufferBytes > BUFFER_BYTES) this.bufferBytes -= this.buffer.shift()!.line.length
    for (const s of this.subscribers) if (!content || this.deps.presentOn(s.deviceId) === content) this.deliver(s, line)
  }

  private deliver(s: Subscriber, line: string): boolean {
    if (s.write(line)) return true
    this.unsubscribe(s)
    s.close()
    return false
  }

  // ---- streams ----

  /** Opens a stream; replays from `since` when the buffer still covers it, else asks for a resync. */
  subscribe(s: Subscriber, since: number | null): void {
    const wasPublishing = this.publishing && !this.checkIdle()
    const canResume = since === null ? true : wasPublishing && this.canResumeFrom(since)
    if (!this.publishing) this.wake()
    this.subscribers.add(s)
    this.clearIdleTimer()
    this.idleSince = null
    s.write(JSON.stringify({ t: 'hello', seq: this.seq }))
    if (since === null) return
    if (!canResume) { s.write(JSON.stringify({ t: 'resync', seq: this.seq })); return }
    if (since === this.seq) return
    const present = this.deps.presentOn(s.deviceId)
    for (const b of this.buffer) {
      if (b.seq <= since || (b.content && b.content !== present)) continue
      if (!this.deliver(s, b.line)) return
    }
  }

  unsubscribe(s: Subscriber): void {
    this.subscribers.delete(s)
    this.lastSentDraft.delete(s)
    if (this.active && this.publishing && this.subscribers.size === 0) this.armIdleTimer()
  }

  /** Closes the streams of one device (revocation) or all (access off, epoch rotation, reset). */
  closeDevice(deviceId: string): void {
    for (const s of [...this.subscribers]) if (s.deviceId === deviceId) { this.unsubscribe(s); s.close() }
  }

  closeAll(): void {
    for (const s of [...this.subscribers]) s.close()
    this.subscribers.clear()
    this.lastSentDraft.clear()
    if (this.active && this.publishing) this.armIdleTimer()
  }

  get streamCount(): number { return this.subscribers.size }
}
