// The remote core (SECURITY.md sections 5 to 9), in Apex's main process: admission of connections,
// authentication, operations, leases, approvals, validation, dispatch to Apex through a narrow
// port, projections and the event hub. The network frontend only moves bytes; every decision is here.

import { constants, readdirSync } from 'node:fs'
import { open as openAsync } from 'node:fs/promises'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { accountModel, defaultAccountMode } from '../../../src/shared/accountModels'
import { routeProviderAccount, supportsAutoRouting } from '../../../src/shared/quota'
import { isModuleEnabled } from '../../../src/shared/modules'
import type { AiConversationSearchResult, ConversationSearchPage } from '../../../src/shared/conversationSearch'
import type { GitHubBridgeSnapshot } from '../../../src/shared/githubBridge'
import { DEFAULT_MODEL, providerOf, usageLimited, type Account, type ConversationSnapshot, type ImageAttachment, type Item, type NewSessionInput, type PermissionDecision, type PermissionRequest, type Prefs, type RelaisEvent, type SessionPatch, type SessionSummary } from '../../../src/shared/types'
import { Approvals } from './approvals'
import { authenticate, verifyBody, verifySensitive, type AuthDeps, type Authenticated, type IncomingRequest } from './auth'
import { DeviceRegistry, type ActiveDevice } from './devices'
import { Hub, projectApproval, type Subscriber } from './hub'
import { Pairing, type PairingView } from './pairing'
import { projectItem, projectLimit, imageRefs } from './project'
import { CTRL_RE, HEX64, PROTOCOL_VERSION, UUID_RE, capMap, compact, exactKeys, fromB64url, parseTarget, parseUInt, singleHeaders, systemClock, type Clock, type Target } from './protocol'
import { antigravityOneTimeGrant, approvalSensitive, isRaise, remoteAllowForbidden } from './sensitivity'
import { Epoch, FailureGate, Leases, NonceCache, Operations, type OperationResult, LEASE_IDLE_MS, LEASE_MAX_MS } from './state'
import { checkFolder, fromWireFolder, parseActive, parseAgentChat, parseAiSearch, parseContinue, parseDelete, parseFolder, parseFundingDecision, parseInterrupt, parseOrganize, parseRespond, parseSend, parseStart, parseTextSearch, parseUpdate, toWireFolder, type AgentChatAction, type FolderChange, type FolderRule, type OrganizeChange, type ValidationWorld } from './validate'
import { ConversationMedia, MEDIA_CHUNK, MediaReadError } from './media'
import { savedConversationFolders } from '../../../src/shared/categories'
import type { FundingApproval } from '../../../src/main/fundingApprovals'

// ---- what the core needs from Apex (named functions only) ----

export interface ApexPort {
  home: string
  /** Trees the phone may never choose as a working folder (Library, the Claude settings folder, Apex data, remote keys). */
  excluded: string[]
  summaries(): SessionSummary[]
  /** One listed summary by id, without rebuilding the whole list. */
  listed?(id: string): SessionSummary | undefined
  accounts(): Account[]
  prefs(): Prefs
  snapshot(id: string): Promise<ConversationSnapshot>
  start(input: NewSessionInput, text: string, images: ImageAttachment[]): Promise<string>
  send(id: string, text: string, images: ImageAttachment[]): Promise<void>
  interrupt(id: string): Promise<void>
  respond(id: string, requestId: string, decision: PermissionDecision): void
  update(id: string, patch: SessionPatch): Promise<void>
  continueOn(id: string, accountId: string): Promise<void>
  pendingRequest(id: string, requestId: string): PermissionRequest | undefined
  isSwitching(id: string): boolean
  /** A live Claude process of this conversation was started without the connector guard rules. */
  unguarded(id: string): boolean
  /** Any engine request of this conversation still waits for an answer (bypass would auto-approve it). */
  hasPendingRequests?(id: string): boolean
  refresh(): Promise<void>
  refreshUsage(): Promise<void>
  warmUp?(): Promise<void>
  wallet?(): { address: string } | null
  fundingList?(conversationId: string): FundingApproval[]
  fundingDecide?(approvalId: string, digest: string, allow: boolean, stillAuthorized: () => boolean): boolean
  fundingAvailable?(): boolean
  image?(url: string, maxSide: number): Promise<{ data: Buffer; type: string } | null>
  /** Rasterize already validated image bytes. No path or URL is accepted by this callback. */
  mediaPreview?(data: Buffer, maxSide: number): Promise<{ data: Buffer; type: string } | null>
  attachedFile?(id: string): Promise<string | null>
  attachmentRoot?: string
  projects?(): { id: string; name: string; cwd?: string }[]
  defaultFolder?(): string | null
  markRead?(id: string): void
  organize?(id: string, change: OrganizeChange): void | Promise<void>
  manageFolder?(change: FolderChange): { id: string; name: string } | void | Promise<{ id: string; name: string } | void>
  remove?(id: string): Promise<void>
  aiSearch?(query: string, options?: { archived?: boolean; language?: 'fr' | 'en' }): Promise<AiConversationSearchResult>
  textSearch?(query: string, options?: { archived?: boolean; cursor?: string }): Promise<ConversationSearchPage>
  agentChatState?(): GitHubBridgeSnapshot | null
  agentChatAction?(change: AgentChatAction): Promise<GitHubBridgeSnapshot | void>
}

export interface WhoisNode { stableId: string; userId: string; tags: string[]; addresses: string[] }

export interface TailscaleView {
  /** The Mac's own node while Tailscale is healthy, else null (fail closed). */
  self(): { stableId: string; userId: string } | null
  whois(ip: string): Promise<WhoisNode | null>
}

export interface PushPort {
  register(deviceId: string, body: unknown): { ok: true; configured: boolean } | { ok: false; code: string }
  unregister(deviceId: string): void
  send(deviceId: string, message: { conversationId: string; title: string; excerpt: string }): void
}

export interface CoreOptions {
  apex: ApexPort; tailscale: TailscaleView; dir: string; pin: string; host: string; port: number; clock?: Clock
  /** Development only (simulator on the Mac): the Mac's own node counts as eligible. */
  allowSelfForDev?: boolean
  macNotify?(title: string, body: string): void
  changed?(): void
  closeNode?(nodeId: string): void
  observer?: RemoteObserver
  stt?(audio: Buffer, contentType: string, lang: 'fr' | 'en' | 'auto', signal?: AbortSignal): Promise<string>
  push?: PushPort
}

export interface WireRequest {
  method: string; target: string; rawHeaders: string[]; body: Buffer; address: string; nodeId: string
  scope: 'full' | 'pairing'
  /** Token from `preAdmit` when the body was larger than 64 KiB. */
  admission?: string
}

export interface WireResponse { status: number; headers?: Record<string, string>; body: Buffer | Record<string, unknown> }

export const TEXT_ONLY_LIMIT = 1024 * 1024
const PAGE_DEFAULT = 60
/** How far back a page may reach to start at its turn's user message (one long agent turn). */
const TURN_EXTRA = 340
const AUDIT_MAX = 1024 * 1024
const DIAG_MAX = 300 * 1024
const WHOIS_CACHE_MS = 30_000
const OP_METHODS = new Set(['start', 'send', 'interrupt', 'respond', 'update', 'continueOn', 'organize', 'folders', 'delete', 'fundingDecision', 'agentChat'])
const BUCKET_LIMITS = { read: [12, 4], media: [12, 8], image: [8, 2] } as const
const STATUS_BY_CODE: Record<string, number> = { unauthorized: 401, epoch: 401, lease: 403, sensitive: 403, mac_only: 403, unguarded: 423, not_found: 404, failed: 500 }
const MEDIA_ERR_STATUS: Record<string, number> = { not_found: 404, changed: 410, too_large: 413, bad_request: 400 }

const json = (status: number, body: Record<string, unknown>, headers?: Record<string, string>): WireResponse => ({ status, body, ...(headers ? { headers } : {}) })
const err = (status: number, error: string): WireResponse => json(status, { error })
const badParsed = (code: string): WireResponse => err(code === 'not_found' ? 404 : 400, code)
const binResponse = (type: string, body: Buffer, extra?: Record<string, string>): WireResponse =>
  ({ status: 200, headers: { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra }, body })
const isEmpty = (body: unknown): boolean => exactKeys(body, [])

/** A page starts where a turn starts: the user's message, never in the middle of the steps answering it. */
function turnStart(items: Item[], start: number): number {
  for (let i = start; i >= 0 && start - i <= TURN_EXTRA; i--) if (items[i]?.kind === 'user') return i
  return start
}

class Bucket {
  private tokens: number
  private at = 0
  constructor(private clock: Clock, private capacity: number, private perSecond: number) { this.tokens = capacity }
  take(): boolean {
    const now = this.clock.mono()
    if (this.at) this.tokens = Math.min(this.capacity, this.tokens + ((now - this.at) / 1000) * this.perSecond)
    this.at = now
    if (this.tokens < 1) return false
    this.tokens -= 1
    return true
  }
}

interface Snapshot { id: string; conversationId: string; items: Item[]; byId: Map<string, Item>; takenAt: number }
interface Ctx { req: WireRequest; auth: Authenticated; device: ActiveDevice; target: Target; deviceId: string }

/**
 * What must exist from Apex's start, whatever the remote switch says (SECURITY.md section 8): the
 * approval registry, limits, drafts and item kinds, fed synchronously by Apex's `emit`.
 */
export class RemoteObserver {
  readonly approvals: Approvals
  readonly hub: Hub
  presence: (deviceId: string) => string | null = () => null
  handleFor: ((conversationId: string, itemId: string) => string) | null = null

  constructor(apex: ApexPort, clock: Clock = systemClock) {
    const rule: FolderRule = { home: apex.home, excluded: apex.excluded }
    this.hub = new Hub({
      home: apex.home, rule,
      accounts: () => apex.accounts(), prefs: () => apex.prefs(), summaries: () => apex.summaries(),
      hasConversation: (id) => (apex.listed ? !!apex.listed(id) : undefined),
      presentOn: (d) => this.presence(d),
      wallet: () => apex.wallet?.() ?? null,
      projects: () => apex.projects?.() ?? [],
      defaultFolder: () => apex.defaultFolder?.() ?? null,
      handleFor: (c, itemId) => (this.handleFor ? this.handleFor(c, itemId) : ''),
      agentChat: () => apex.agentChatState?.() ?? null,
      now: () => clock.mono()
    })
    this.approvals = new Approvals({
      mono: () => clock.mono(),
      accountOf: (c) => (apex.listed ? apex.listed(c) : apex.summaries().find((s) => s.id === c))?.accountId ?? null,
      isSensitive: (_c, r) => approvalSensitive(r)
    })
  }

  /** Called synchronously from Apex's `emit`. Never throws to the caller. */
  observe(e: RelaisEvent): void {
    try {
      const cleared = e.type === 'session' && e.event.type === 'permission-cleared' ? this.approvals.clearedId(e.sessionId, e.event.requestId) : null
      this.approvals.observe(e)
      const approval = e.type === 'session' && e.event.type === 'permission' ? this.approvals.byRequest(e.sessionId, e.event.request.requestId) : null
      this.hub.observe(e, { approval, clearedApprovalId: cleared })
    } catch {
      // A failure here must never break Apex's own event delivery.
    }
  }
}

export class RemoteCore {
  readonly clock: Clock
  readonly registry: DeviceRegistry
  readonly approvals: Approvals
  readonly hub: Hub
  readonly observer: RemoteObserver
  readonly leases: Leases
  readonly pairing: Pairing
  readonly epoch: Epoch
  private nonces: NonceCache
  private ops = new Operations()
  private failures: FailureGate
  private authDeps: AuthDeps
  private rule: FolderRule
  private world: ValidationWorld
  private enabled = false
  private fundingGeneration = 0
  private whoisCache = new Map<string, { node: WhoisNode | null; at: number }>()
  private whoisInflight = new Map<string, Promise<WhoisNode | null>>()
  private admissions = new Map<string, { auth: Authenticated; device: ActiveDevice; at: number }>()
  private buckets = new Map<string, Bucket>()
  private lastCall = new Map<string, number>()
  private chains = new Map<string, Promise<unknown>>()
  private inflight = 0
  private snapshots = new Map<string, Snapshot>()
  private loading = new Map<string, Promise<Snapshot & { raw: ConversationSnapshot; seq: number }>>()
  private cursors = new Map<string, { snap: string; end: number }>()
  private handles = new Map<string, { c: string; itemId: string }>()
  private handleByItem = new Map<string, string>()
  private imagesSeen = new Map<string, true>()
  private logQueue: Promise<void> = Promise.resolve()
  private sttRunning = 0
  private sttActive = new Map<AbortController, string>()
  private media: ConversationMedia
  private mediaRunning = 0
  private lastSignatureAlert = -Infinity
  private summaryCacheRef: SessionSummary[] | null = null
  private summaryCacheMap = new Map<string, SessionSummary>()

  constructor(private o: CoreOptions) {
    this.clock = o.clock ?? systemClock
    this.rule = { home: o.apex.home, excluded: o.apex.excluded }
    this.media = new ConversationMedia({ home: o.apex.home, excluded: o.apex.excluded, preview: o.apex.mediaPreview, importedRoot: o.apex.attachmentRoot })
    this.registry = new DeviceRegistry(join(o.dir, 'devices.json'), o.pin)
    this.registry.load()
    this.nonces = new NonceCache(this.clock)
    this.leases = new Leases(this.clock)
    this.failures = new FailureGate(this.clock)
    this.observer = o.observer ?? new RemoteObserver(o.apex, this.clock)
    this.observer.presence = (d) => this.leases.presentOn(d)
    this.observer.handleFor = (c, itemId) => this.handleFor(c, itemId)
    this.hub = this.observer.hub
    this.approvals = this.observer.approvals
    this.epoch = new Epoch(this.clock, (reason) => this.onEpochRotate(reason))
    this.authDeps = {
      clock: this.clock, pin: o.pin, epoch: this.epoch, nonces: this.nonces, registry: this.registry, failures: this.failures,
      audit: (e) => this.audit({ device: e.deviceId, route: 'auth', result: e.result, address: e.address })
    }
    this.pairing = new Pairing({
      clock: this.clock, registry: this.registry, failures: this.failures, auth: this.authDeps, pin: o.pin, host: o.host, port: o.port,
      changed: (view) => this.onPairingChange(view),
      revoked: (ids) => { for (const id of ids) this.endDevice(id) }
    })
    this.world = {
      isConversation: (id) => !!this.summary(id),
      isProject: (id) => (o.apex.projects?.() ?? []).some((p) => p.id === id),
      isCustomFolder: (id) => savedConversationFolders(o.apex.prefs().customFolders).some((f) => f.id === id),
      account: (id) => {
        const a = this.account(id)
        return a ? { provider: a.provider ?? 'claude', loggedIn: a.loggedIn, models: a.models ?? [] } : null
      },
      get defaultModel() { return o.apex.prefs().defaultModel },
      folders: this.rule
    }
  }

  // ---- switch, events, Mac-side controls ----

  get isEnabled(): boolean { return this.enabled }
  enable(): void { this.enabled = true; this.hub.activate() }
  observe(e: RelaisEvent): void { this.observer.observe(e) }
  tailscaleChanged(): void { this.whoisCache.clear() }

  disable(): void {
    this.enabled = false
    this.fundingGeneration++
    this.hub.deactivate()
    this.leases.endAll()
    this.pairing.end()
    this.admissions.clear()
    this.media.clear()
    for (const ac of this.sttActive.keys()) ac.abort()
    this.sttActive.clear()
  }

  /** The core is being dropped (access off, reset): the observer keeps running without it. */
  detach(): void {
    this.disable()
    this.observer.presence = () => null
    this.observer.handleFor = null
  }

  /** Notification hook (after the Mac's own focus check): push to devices not looking at it. */
  push(conversationId: string, title: string, excerpt: string): void {
    if (!this.enabled || !this.o.push) return
    for (const d of this.registry.list()) {
      if (this.leases.presentOn(d.id) === conversationId) continue
      try {
        this.o.push.send(d.id, { conversationId, title: this.hub.redactor.text(title), excerpt: this.hub.redactor.text(excerpt) })
      } catch {
        // Push is best effort.
      }
    }
  }

  devices() {
    return this.registry.list(true).map((d) => ({ id: d.id, name: d.name, nodeId: d.nodeId, pairedAt: d.pairedAt, lastSeenAt: d.lastSeenAt ?? null }))
  }

  revoke(deviceId: string): void {
    const target = this.registry.get(deviceId)?.record ?? this.registry.unsavedRevocation(deviceId)
    let saveErr: unknown
    let revoked = false
    try {
      revoked = this.registry.revoke(deviceId)
    } catch (e) {
      saveErr = e
    }
    if (!revoked && !target) return
    const pushErr = this.endDevice(deviceId, target?.nodeId)
    if (!saveErr) {
      this.audit({ device: deviceId, route: 'mac', result: 'revoked', address: '-' })
      this.o.changed?.()
    }
    if (saveErr) throw saveErr
    if (pushErr) throw pushErr
  }

  revokeAll(): void {
    const all = this.registry.list(true)
    let saveErr: unknown
    try {
      this.registry.revokeAll()
    } catch (e) {
      saveErr = e
    }
    let pushErr: unknown
    for (const d of all) pushErr ??= this.endDevice(d.id, d.nodeId)
    if (!saveErr) {
      this.audit({ route: 'mac', result: 'revoked-all', address: '-' })
      this.o.changed?.()
    }
    if (saveErr) throw saveErr
    if (pushErr) throw pushErr
  }

  private endDevice(deviceId: string, nodeId?: string): unknown {
    this.media.endDevice(deviceId)
    this.leases.endDevice(deviceId)
    for (const [ac, dev] of this.sttActive) if (dev === deviceId) ac.abort()
    for (const [k, v] of this.admissions) if (v.device.record.id === deviceId) this.admissions.delete(k)
    this.hub.closeDevice(deviceId)
    if (nodeId) this.o.closeNode?.(nodeId)
    try {
      this.o.push?.unregister(deviceId)
      return undefined
    } catch (e) {
      return e
    }
  }

  private onEpochRotate(reason: string): void {
    this.nonces?.clear()
    this.ops?.clear()
    this.leases?.endAll()
    this.hub?.closeAll()
    this.admissions?.clear()
    this.media?.clear()
    if (reason !== 'start') this.audit({ route: 'epoch', result: reason, address: '-' })
  }

  private onPairingChange(view: PairingView): void {
    if (view.phase === 'allowed') {
      this.o.macNotify?.('Apex', `iPhone appairé : ${view.name}`)
      this.audit({ route: 'pair', result: 'allowed', address: '-' })
    }
    this.o.changed?.()
  }

  // ---- connections ----

  /** Section 3: which routes a connection from `address` may reach, decided before TLS. */
  async admitConnection(address: string): Promise<{ scope: 'full' | 'pairing'; nodeId: string } | null> {
    try { return await this.admit(address) } catch { return null }
  }

  private async admit(address: string): Promise<{ scope: 'full' | 'pairing'; nodeId: string } | null> {
    if (!this.enabled) return null
    const ip = address.replace(/^::ffff:/, '')
    const self = this.o.tailscale.self()
    if (!self) return null
    let cached = this.whoisCache.get(ip)
    if (!cached || this.clock.mono() - cached.at > WHOIS_CACHE_MS) {
      let pending = this.whoisInflight.get(ip)
      if (!pending) {
        pending = this.o.tailscale.whois(ip).catch(() => null).finally(() => this.whoisInflight.delete(ip))
        this.whoisInflight.set(ip, pending)
      }
      cached = { node: await pending, at: this.clock.mono() }
      // Failures are never cached: the next connection asks again.
      if (cached.node) { this.whoisCache.set(ip, cached); capMap(this.whoisCache, 256) }
    }
    const node = cached.node
    if (!node || !this.o.tailscale.self()) return null
    if (node.stableId === self.stableId && !this.o.allowSelfForDev) return null
    if (node.userId !== self.userId || node.tags.length > 0 || !node.addresses.some((a) => a.split('/')[0] === ip)) return null
    if (this.registry.hasNode(node.stableId)) return { scope: 'full', nodeId: node.stableId }
    if (this.pairing.admitsNode(node.stableId)) return { scope: 'pairing', nodeId: node.stableId }
    return null
  }

  /** Section 3: admission of a body larger than 64 KiB, on its signed headers only. */
  preAdmit(req: Omit<WireRequest, 'body'>): { ok: true; admission: string } | { ok: false; response: WireResponse } {
    const pre = this.preChecks(req)
    if (pre) return { ok: false, response: pre }
    if (req.scope !== 'full') return { ok: false, response: err(404, 'not_found') }
    const auth = authenticate(this.authDeps, { ...req, body: null } as IncomingRequest)
    if (!auth.ok) return { ok: false, response: json(auth.status, auth.body) }
    const now = this.clock.mono()
    for (const [k, v] of this.admissions) if (now - v.at > 60_000) this.admissions.delete(k)
    const token = randomBytes(16).toString('base64url')
    this.admissions.set(token, { auth, device: auth.device, at: now })
    return { ok: true, admission: token }
  }

  private preChecks(req: { rawHeaders: string[]; target: string }): WireResponse | null {
    const h = singleHeaders(req.rawHeaders, ['host'])
    if (!h || h.get('host') !== `${this.o.host}:${this.o.port}`) return err(421, 'host')
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i].toLowerCase()
      if (name === 'origin' || name.startsWith('sec-fetch-') || name === 'cookie' || name === 'authorization') return err(403, 'forbidden')
      if (name === 'content-encoding' && req.rawHeaders[i + 1].toLowerCase() !== 'identity') return err(415, 'encoding')
      if (name === 'transfer-encoding') return err(411, 'length_required')
    }
    return null
  }

  // ---- requests ----

  async handle(req: WireRequest, signal?: AbortSignal): Promise<WireResponse> {
    if (!this.enabled) return err(503, 'off')
    try {
      const pre = this.preChecks(req)
      if (pre) return pre
      const target = parseTarget(req.target)
      if (!target) return err(404, 'not_found')
      const [a, b] = target.segments
      const n = target.segments.length
      if (a === 'hello' && n === 1 && req.method === 'GET' && !target.query.size) {
        return json(200, { v: PROTOCOL_VERSION, epoch: this.epoch.check(), serverTime: this.clock.wall() })
      }
      if (a === 'pair' && n === 1 && req.method === 'POST' && !target.query.size) {
        const r = this.pairing.submit(req)
        return json(r.status, r.body)
      }
      if (a === 'pair' && b === 'status' && n === 2 && req.method === 'GET') {
        const r = this.pairing.status({ ...req })
        return json(r.status, r.body)
      }
      if (req.scope !== 'full') return err(404, 'not_found')
      const ctx = this.authorize(req, target)
      if ('status' in ctx) return ctx
      this.registry.touch(ctx.deviceId)
      const result = await this.route(ctx, signal)
      const shouldAudit = (result.status >= 400 && result.status !== 409) || (req.method === 'POST' && a !== 'diag' && !(a === 'call' && b === 'setActive'))
      if (shouldAudit) this.audit({ device: ctx.deviceId, route: target.segments.slice(0, 2).join('/'), result: String(result.status), address: req.address })
      return result
    } catch {
      return err(500, 'failed')
    }
  }

  private authorize(req: WireRequest, target: Target): Ctx | WireResponse {
    if (req.admission) {
      const adm = this.admissions.get(req.admission)
      this.admissions.delete(req.admission)
      if (!adm || !verifyBody(adm.auth, req.body) || adm.device.record.nodeId !== req.nodeId) return err(401, 'unauthorized')
      if (adm.auth.epoch !== this.epoch.check()) return err(401, 'epoch')
      return { req, auth: adm.auth, device: adm.device, target, deviceId: adm.device.record.id }
    }
    const auth = authenticate(this.authDeps, { ...req } as IncomingRequest)
    if (!auth.ok) {
      if (auth.body.error === 'unauthorized') this.signatureAlert()
      return json(auth.status, auth.body)
    }
    return { req, auth, device: auth.device, target, deviceId: auth.device.record.id }
  }

  private signatureAlert(): void {
    const now = this.clock.mono()
    if (now - this.lastSignatureAlert < 3_600_000) return
    this.lastSignatureAlert = now
    this.o.macNotify?.('Apex', 'Des requêtes iPhone invalides ont été refusées (détails dans le journal).')
  }

  private capabilities(): Record<string, boolean> {
    const apex = this.o.apex
    return {
      conversationMedia: true, accountRouting: true, deltaBootstrap: true, conditionalConv: true, draftDelta: true, fundingEvents: true,
      organize: typeof apex.organize === 'function', conversationManage: typeof apex.organize === 'function', folderPins: typeof apex.organize === 'function',
      manageFolders: typeof apex.manageFolder === 'function', deleteConversation: typeof apex.remove === 'function',
      fundingApprovals: apex.fundingAvailable?.() === true,
      aiSearch: typeof apex.aiSearch === 'function', textSearch: typeof apex.textSearch === 'function',
      agentChat: typeof apex.agentChatState === 'function' && isModuleEnabled(apex.prefs(), 'githubBridge')
    }
  }

  private async route(ctx: Ctx, signal?: AbortSignal): Promise<WireResponse> {
    const { req, target } = ctx
    const [a, b, c, d, e] = target.segments
    const n = target.segments.length
    if (req.method === 'GET') {
      if (a === 'bootstrap' && n === 1) return this.bootstrapRoute(target.query)
      if (a === 'agent-chat' && n === 1 && !target.query.size) {
        const snapshot = this.hub.projectAgentChat()
        return snapshot ? json(200, { snapshot }) : err(404, 'not_found')
      }
      if (a === 'funding' && n === 2 && !target.query.size) {
        if (!this.summary(b)) return err(404, 'not_found')
        const approvals = (this.o.apex.fundingList?.(b) ?? []).map((item) => ({ digest: item.digest, display: JSON.stringify({ approvalId: item.approvalId, expiresAt: item.expiresAt, preview: item.preview }) }))
        return json(200, { approvals })
      }
      if (a === 'dirs' && n === 1) return this.dirs(target)
      if (a === 'conv') {
        if (n === 2) return this.page(ctx, b)
        if (n === 4 && c === 'item') return this.item(ctx, b, d)
        if (n === 5 && c === 'item' && e === 'media') return this.mediaManifest(ctx, b, d)
        if (n === 4 && c === 'media') return this.mediaBytes(ctx, b, d, false)
        if (n === 5 && c === 'media' && e === 'preview') return this.mediaBytes(ctx, b, d, true)
        if (n === 4 && c === 'request') return this.request(ctx, b, d)
        if (n === 4 && c === 'image') return this.image(ctx, b, d)
      }
      return err(404, 'not_found')
    }
    if (req.method !== 'POST') return err(405, 'method')
    if (target.query.size && a !== 'stt') return err(400, 'bad_request')
    if (a === 'lease' && n === 1) return this.lease(ctx)
    if (a === 'call' && n === 2) return this.call(ctx, b)
    if (a === 'stt' && n === 1) return this.stt(ctx, signal)
    if (a === 'push' && n === 2 && (b === 'register' || b === 'seen')) return this.pushRoute(ctx, b)
    if (a === 'diag' && n === 1) return this.diag(ctx)
    return err(404, 'not_found')
  }

  private bootstrapRoute(q: Map<string, string>): WireResponse {
    const full = (): WireResponse => ({ status: 200, body: this.hub.bootstrapJson(PROTOCOL_VERSION, this.epoch.value, this.capabilities()) })
    if (!q.size) return full()
    if ([...q.keys()].sort().join(',') !== 'epoch,since') return err(400, 'bad_request')
    const since = parseUInt(q.get('since'), 15), epochText = q.get('epoch') ?? ''
    if (since === null || !epochText || epochText.length > 64) return err(400, 'bad_request')
    return epochText === this.epoch.value && this.hub.canResumeFrom(since)
      ? json(200, { v: PROTOCOL_VERSION, epoch: this.epoch.value, seq: this.hub.seq, unchanged: since === this.hub.seq, delta: since < this.hub.seq, capabilities: this.capabilities() })
      : full()
  }

  private body(ctx: Ctx): unknown {
    try { return JSON.parse(ctx.req.body.toString('utf8')) } catch { return undefined }
  }

  private takeBucket(kind: keyof typeof BUCKET_LIMITS, deviceId: string): boolean {
    const key = `${kind}:${deviceId}`
    let bucket = this.buckets.get(key)
    if (!bucket) {
      const [cap, rate] = BUCKET_LIMITS[kind]
      this.buckets.set(key, (bucket = new Bucket(this.clock, cap, rate)))
    }
    return bucket.take()
  }

  private every(ctx: Ctx, key: string, ms: number): boolean {
    const k = `${ctx.deviceId}:${key}`, now = this.clock.mono(), last = this.lastCall.get(k)
    if (last !== undefined && now - last < ms) return false
    this.lastCall.set(k, now)
    return true
  }

  // ---- operations ----

  private opResultResponse(r: OperationResult): WireResponse {
    return r.ok ? json(200, r.value as Record<string, unknown>) : err(STATUS_BY_CODE[r.code] ?? 409, r.code)
  }

  private lookupOp(ctx: Ctx, opId: string): WireResponse | null {
    const known = this.ops.lookup(ctx.deviceId, opId, `${ctx.req.method} ${ctx.req.target} ${ctx.auth.headers.bodySha256}`)
    if (known.kind === 'none') return null
    if (known.kind === 'running') return err(409, 'in_progress')
    if (known.kind === 'conflict') return err(409, 'conflict')
    return this.opResultResponse(known.result)
  }

  /** Section 6: a known operation answers from its record; a new one passes `checks`, is reserved, then runs. */
  private async operation(ctx: Ctx, body: unknown, serialKey: string | null, checks: () => WireResponse | null, run: () => Promise<Record<string, unknown>>): Promise<WireResponse> {
    const opId = (body as { operationId?: unknown })?.operationId
    if (!fromB64url(opId, 16)) return err(400, 'bad_request')
    const id = opId as string
    const known = this.lookupOp(ctx, id)
    if (known) return known
    const refused = checks()
    if (refused) return refused
    if (this.ops.size >= 18_000) {
      if (this.inflight > 0) return err(503, 'busy')
      this.epoch.rotate('renewal')
      return err(401, 'epoch')
    }
    const binding = `${ctx.req.method} ${ctx.req.target} ${ctx.auth.headers.bodySha256}`
    if (this.ops.reserve(ctx.deviceId, id, binding).kind !== 'new') return err(503, 'busy')
    this.inflight++
    const exec = async (): Promise<OperationResult> => {
      try {
        if (!this.enabled || !this.registry.get(ctx.deviceId)) return { ok: false, code: 'unauthorized' }
        // Queued behind another operation across an epoch rotation: never runs under the new epoch.
        if (ctx.auth.epoch !== this.epoch.value) return { ok: false, code: 'epoch' }
        const again = checks()
        if (again) return { ok: false, code: String((again.body as Record<string, unknown>).error) }
        return { ok: true, value: await run() }
      } catch (e) {
        return { ok: false, code: e instanceof CodedError ? e.code : 'failed' }
      }
    }
    let result: OperationResult
    try {
      if (serialKey) {
        const next = (this.chains.get(serialKey) ?? Promise.resolve()).then(exec, exec)
        this.chains.set(serialKey, next)
        result = await next
        if (this.chains.get(serialKey) === next) this.chains.delete(serialKey)
      } else {
        result = await exec()
      }
    } finally {
      this.inflight--
    }
    this.ops.complete(ctx.deviceId, id, result)
    return this.opResultResponse(result)
  }

  private needLease = (ctx: Ctx, leaseId: unknown): WireResponse | null => this.leases.check(ctx.deviceId, leaseId) === 'ok' ? null : err(403, 'lease')
  private needSensitive = (ctx: Ctx): WireResponse | null => verifySensitive(this.authDeps, ctx.req as unknown as IncomingRequest, ctx.auth) ? null : err(403, 'sensitive')
  private sessionAlive = (ctx: Ctx, epoch = ctx.auth.epoch): boolean => this.enabled && !!this.registry.get(ctx.deviceId) && epoch === this.epoch.value

  /** Operation wrapper that enforces an active command lease and marks it used on execution. */
  private leasedOp(ctx: Ctx, body: unknown, serialKey: string | null, leaseId: unknown, extraChecks: () => WireResponse | null, run: () => Promise<Record<string, unknown>>): Promise<WireResponse> {
    return this.operation(ctx, body, serialKey, () => this.needLease(ctx, leaseId) ?? extraChecks(), async () => {
      this.leases.check(ctx.deviceId, leaseId, true)
      return run()
    })
  }

  private summary(id: string): SessionSummary | undefined {
    if (this.o.apex.listed) return this.o.apex.listed(id)
    const list = this.o.apex.summaries()
    if (list !== this.summaryCacheRef) {
      this.summaryCacheRef = list
      this.summaryCacheMap.clear()
      for (const s of list) this.summaryCacheMap.set(s.id, s)
    }
    return this.summaryCacheMap.get(id)
  }

  private account = (id: string): Account | undefined => this.o.apex.accounts().find((a) => a.id === id)

  /** "Claude · Auto" / "Google · Auto": the account Apex would pick for this provider, as the Mac composer does. */
  private autoAccount(s: SessionSummary, hintId: string | null, model?: string): Account | undefined {
    const hint = hintId ? this.account(hintId) : undefined
    const provider = hint ? providerOf(hint) : null
    if (!provider || !supportsAutoRouting(provider)) return undefined
    const same = provider === (s.provider ?? 'claude')
    const accounts = this.o.apex.accounts(), prefs = this.o.apex.prefs()
    const target = model ?? (same ? s.model ?? 'default' : provider === 'claude' ? prefs.defaultModel || DEFAULT_MODEL
      : accountModel(accounts.find((a) => providerOf(a) === provider && a.loggedIn), prefs.defaultModel))
    return routeProviderAccount(accounts, provider, target, { preferredId: same ? s.accountId : null, includeBlocked: true })?.account
  }

  /** Mirrors engines.ts: another provider, or another Codex account, means a handover. */
  private willHandover(s: SessionSummary, target: Account): boolean {
    const to = target.provider ?? 'claude'
    return to !== (s.provider ?? 'claude') || (to === 'codex' && target.id !== s.accountId)
  }

  private lease(ctx: Ctx): Promise<WireResponse> | WireResponse {
    const body = this.body(ctx)
    if (!exactKeys(body, ['issuedEpoch', 'operationId']) || body.issuedEpoch !== this.epoch.value) return err(400, 'bad_request')
    return this.operation(ctx, body, null, () => this.needSensitive(ctx), async () => ({ leaseId: this.leases.open(ctx.deviceId), idleSeconds: LEASE_IDLE_MS / 1000, maxSeconds: LEASE_MAX_MS / 1000 }))
  }

  private async call(ctx: Ctx, method: string): Promise<WireResponse> {
    const body = this.body(ctx)
    if (body === undefined) return err(400, 'bad_request')
    if (OP_METHODS.has(method)) {
      // Section 6: a known operation answers before re-validating state that may have changed since.
      const b = body as { operationId?: unknown; issuedEpoch?: unknown } | null
      if (!b || typeof b !== 'object' || !fromB64url(b.operationId, 16) || b.issuedEpoch !== this.epoch.value) return err(400, 'bad_request')
      const known = this.lookupOp(ctx, b.operationId as string)
      if (known) return known
    }
    const epoch = this.epoch.value, apex = this.o.apex
    switch (method) {
      case 'fundingDecision': {
        const v = parseFundingDecision(this.world, epoch, body)
        if (!v.ok) return err(400, v.code)
        const { conversationId, approvalId, digest, behavior, leaseId } = v.value
        if (!apex.fundingList?.(conversationId).some((item) => item.approvalId === approvalId && item.digest === digest)) return err(409, 'approval_gone')
        return this.operation(ctx, body, null, () => this.needLease(ctx, leaseId) ?? (behavior === 'allow' ? this.needSensitive(ctx) : null), async () => {
          const gen = this.fundingGeneration
          const stillAuthorized = () => this.sessionAlive(ctx) && this.fundingGeneration === gen && this.leases.check(ctx.deviceId, leaseId) === 'ok'
          if (!apex.fundingDecide?.(approvalId, digest, behavior === 'allow', stillAuthorized)) throw new CodedError('approval_changed')
          this.leases.check(ctx.deviceId, leaseId, true)
          return { ok: true }
        })
      }
      case 'start': {
        const v = parseStart(this.world, epoch, body)
        if (!v.ok) return err(400, v.code)
        const { leaseId, accountId, cwd, model, effort, permissionMode, text, images, accountRouting, category, projectId } = v.value
        const account = this.account(accountId)!, provider = account.provider ?? 'claude'
        return this.leasedOp(ctx, body, null, leaseId, () => {
          if (!images.length && ctx.req.body.length > TEXT_ONLY_LIMIT) return err(413, 'too_large')
          return permissionMode === 'bypassPermissions' || isRaise({ mode: defaultAccountMode(account, apex.prefs()), provider }, { mode: permissionMode, provider }) ? this.needSensitive(ctx) : null
        }, async () => {
          const input: NewSessionInput = compact({ cwd, accountId, model, effort, permissionMode, accountRouting, categoryOverride: category, projectId })
          const id = await apex.start(input, text, images)
          this.leases.heartbeat(ctx.deviceId, id, true)
          return { conversationId: id }
        })
      }
      case 'send': {
        const v = parseSend(this.world, epoch, body)
        if (!v.ok) return badParsed(v.code)
        const { conversationId: id, leaseId, text, images } = v.value
        return this.leasedOp(ctx, body, id, leaseId, () => {
          if (!images.length && ctx.req.body.length > TEXT_ONLY_LIMIT) return err(413, 'too_large')
          return (this.summary(id)?.heldElsewhere ? err(409, 'held') : null) ?? (apex.unguarded(id) ? err(423, 'unguarded') : null)
        }, async () => { await apex.send(id, text, images); return { ok: true } })
      }
      case 'interrupt': {
        const v = parseInterrupt(this.world, epoch, body)
        if (!v.ok) return badParsed(v.code)
        return this.operation(ctx, body, v.value.conversationId, () => null, async () => { await apex.interrupt(v.value.conversationId); return { ok: true } })
      }
      case 'respond': return this.respond(ctx, body)
      case 'organize': {
        if (!apex.organize) return err(404, 'not_found')
        const v = parseOrganize(this.world, epoch, body)
        if (!v.ok) return badParsed(v.code)
        // No lease and no Face ID: sidebar organizing metadata only, like the Mac's context menu.
        return this.operation(ctx, body, v.value.conversationId, () => (this.summary(v.value.conversationId) ? null : err(404, 'not_found')), async () => {
          try { await apex.organize!(v.value.conversationId, v.value.change) } catch { throw new CodedError('organize_refused') }
          return { ok: true }
        })
      }
      case 'folders': {
        if (!apex.manageFolder) return err(404, 'not_found')
        const v = parseFolder(this.world, epoch, body)
        if (!v.ok) return badParsed(v.code)
        // No lease and no Face ID: sidebar folder metadata only, never touches files or conversations.
        return this.operation(ctx, body, '__folders__', () => null, async () => {
          try {
            const folder = await apex.manageFolder!(v.value.change)
            return folder ? { ok: true, folder: { id: folder.id, name: folder.name } } : { ok: true }
          } catch (e) {
            const msg = e instanceof Error ? e.message : ''
            throw new CodedError(msg.includes('porte déjà') ? 'folder_exists' : msg.includes('limite de 50') ? 'folder_limit' : msg.includes('introuvable') ? 'not_found' : 'folder_refused')
          }
        })
      }
      case 'delete': {
        if (!apex.remove) return err(404, 'not_found')
        const v = parseDelete(this.world, epoch, body)
        if (!v.ok) return badParsed(v.code)
        const { conversationId: id, leaseId } = v.value
        return this.leasedOp(ctx, body, id, leaseId, () => {
          if (!this.summary(id)) return err(404, 'not_found')
          // Irreversible: a fresh Face ID on top of the lease.
          return this.needSensitive(ctx) ?? (apex.isSwitching(id) ? err(409, 'switching') : null)
        }, async () => { await apex.remove!(id); return { ok: true } })
      }
      case 'update': return this.updateCall(ctx, body)
      case 'continueOn': return this.continueCall(ctx, body)
      case 'setActive': {
        const v = parseActive(this.world, body)
        if (!v.ok) return badParsed(v.code)
        this.leases.heartbeat(ctx.deviceId, v.value.conversationId, v.value.foreground, v.value.leaseId)
        if (v.value.foreground && v.value.conversationId) {
          this.hub.notePresent(v.value.conversationId)
          if (this.summary(v.value.conversationId)?.unread) try { apex.markRead?.(v.value.conversationId) } catch { /* best effort */ }
        }
        return json(200, compact({ ok: true, lease: v.value.leaseId ? this.leases.check(ctx.deviceId, v.value.leaseId) : undefined }))
      }
      case 'aiSearch': {
        if (!apex.aiSearch) return err(404, 'not_found')
        const v = parseAiSearch(body)
        if (!v.ok) return err(400, v.code)
        if (!this.every(ctx, 'aiSearch', 4_000)) return err(429, 'rate_limited')
        const res = await apex.aiSearch(v.value.query, { archived: v.value.archived, language: v.value.language })
        const hits = (res.hits ?? []).filter((h) => typeof h?.sessionId === 'string' && this.world.isConversation(h.sessionId)).slice(0, 8)
          .map((h) => compact({ sessionId: h.sessionId, reason: this.hub.redactor.text(String(h.reason ?? '')).slice(0, 240), archived: h.archived ? true : undefined }))
        return json(200, compact({ query: v.value.query, hits, provider: res.provider || undefined, model: res.model ? String(res.model).slice(0, 100) : undefined }))
      }
      case 'search': {
        if (!apex.textSearch) return err(404, 'not_found')
        const v = parseTextSearch(body)
        if (!v.ok) return err(400, v.code)
        if (!this.takeBucket('read', ctx.deviceId)) return err(429, 'rate_limited')
        const page = await apex.textSearch(v.value.query, { archived: v.value.archived, cursor: v.value.cursor })
        const hits = (page.hits ?? []).filter((h) => typeof h?.sessionId === 'string' && this.world.isConversation(h.sessionId)).slice(0, 60)
          .map((h) => compact({
            sessionId: h.sessionId, itemId: typeof h.itemId === 'string' && h.itemId.length <= 200 ? h.itemId : undefined,
            kind: h.kind === 'user' ? 'user' : 'text', snippet: this.hub.redactor.text(String(h.snippet ?? '')).slice(0, 280),
            anchor: this.hub.redactor.text(String(h.anchor ?? '')).slice(0, 160)
          }))
        return json(200, compact({
          hits, checked: Math.max(0, Number(page.checked) || 0), total: Math.max(0, Number(page.total) || 0),
          cursor: typeof page.cursor === 'string' && /^\d{1,6}$/.test(page.cursor) ? page.cursor : undefined, limited: page.limited === true
        }))
      }
      case 'agentChat': {
        if (!apex.agentChatAction || !isModuleEnabled(apex.prefs(), 'githubBridge')) return err(404, 'not_found')
        const v = parseAgentChat(epoch, body)
        if (!v.ok) return err(400, v.code)
        const change = v.value.change
        return this.operation(ctx, body, '__agent_chat__', () => {
          if (change.action === 'refresh' && !this.every(ctx, 'agentChatRefresh', 5_000)) return err(429, 'rate_limited')
          if (change.action === 'clearAttention') return this.needLease(ctx, change.leaseId)
          // Waking the router or posting externally to a shared room both require lease + fresh Face ID.
          if (change.action === 'askAgent' || change.action === 'reply') return this.needLease(ctx, change.leaseId) ?? this.needSensitive(ctx)
          return null
        }, async () => {
          if ('leaseId' in change) this.leases.check(ctx.deviceId, change.leaseId, true)
          await apex.agentChatAction!(change)
          return compact({ ok: true, snapshot: this.hub.projectAgentChat() ?? undefined })
        })
      }
      case 'refresh':
      case 'accounts:refreshUsage': {
        if (!isEmpty(body)) return err(400, 'bad_request')
        const isUsage = method === 'accounts:refreshUsage'
        if (!this.every(ctx, isUsage ? 'usage' : 'refresh', isUsage ? 60_000 : 30_000)) return err(429, 'rate_limited')
        if (isUsage) void apex.refreshUsage().catch(() => undefined)
        else await apex.refresh()
        return json(200, { ok: true })
      }
      default:
        return err(404, 'not_found')
    }
  }

  private updateCall(ctx: Ctx, body: unknown): Promise<WireResponse> | WireResponse {
    const apex = this.o.apex
    const v = parseUpdate(this.world, this.epoch.value, body, (id) => { const s = this.summary(id); return { accountId: s?.accountId ?? null, model: s?.model } })
    if (!v.ok) return badParsed(v.code)
    const { conversationId: id, leaseId, accountRouting, model, effort, confirmHandover } = v.value
    let permissionMode = v.value.permissionMode, accountId = v.value.accountId
    return this.leasedOp(ctx, body, id, leaseId, () => {
      const s = this.summary(id)
      if (!s) return err(404, 'not_found')
      if (apex.unguarded(id)) return err(423, 'unguarded')
      // Switching to bypass auto-approves whatever waits, including Mac-only and guarded requests: answer them first.
      if (permissionMode === 'bypassPermissions' && (s.status === 'waiting' || this.approvals.hasAny(id) || apex.hasPendingRequests?.(id) === true)) return err(409, 'pending_approval')
      if (accountRouting === 'auto') {
        const routed = this.autoAccount(s, v.value.accountId ?? s.accountId, model)
        if (!routed) return err(409, 'account')
        accountId = routed.id
      }
      const from = { mode: s.permissionMode ?? apex.prefs().defaultMode, provider: s.provider ?? 'claude' }
      const target = accountId ? this.account(accountId) : undefined
      const targetProvider = target ? providerOf(target) : from.provider
      if (target && targetProvider !== from.provider && (targetProvider === 'antigravity' || from.provider === 'antigravity')) {
        permissionMode ??= defaultAccountMode(target, apex.prefs())
      }
      if (isRaise(from, { mode: permissionMode ?? from.mode, provider: targetProvider })) {
        const sens = this.needSensitive(ctx)
        if (sens) return sens
      }
      if (target && this.willHandover(s, target)) {
        if (!confirmHandover) return err(409, 'confirm_handover')
        if (s.status !== 'idle' && s.status !== 'error') return err(409, 'busy')
        if (apex.isSwitching(id)) return err(409, 'switching')
      }
      return null
    }, async () => {
      await apex.update(id, compact({ accountId, accountRouting, model, effort, permissionMode }) as SessionPatch)
      return { ok: true }
    })
  }

  private continueCall(ctx: Ctx, body: unknown): Promise<WireResponse> | WireResponse {
    const apex = this.o.apex
    const v = parseContinue(this.world, this.epoch.value, body)
    if (!v.ok) return badParsed(v.code)
    const { conversationId: id, leaseId, accountId, confirmHandover } = v.value
    return this.leasedOp(ctx, body, id, leaseId, () => {
      const s = this.summary(id), limit = this.hub.limitOf(id), target = this.account(accountId)
      if (!s || !limit || !target) return err(409, 'no_limit')
      if (target.id === limit.accountId || providerOf(target) !== (s.provider ?? 'claude')) return err(409, 'account')
      const mode = s.permissionMode ?? apex.prefs().defaultMode
      if (isRaise({ mode, provider: s.provider ?? 'claude' }, { mode, provider: providerOf(target) })) {
        const sens = this.needSensitive(ctx)
        if (sens) return sens
      }
      if (usageLimited(target.usage)) return err(409, 'account_limited')
      if (apex.isSwitching(id)) return err(409, 'switching')
      if (this.willHandover(s, target) && !confirmHandover) return err(409, 'confirm_handover')
      return apex.unguarded(id) ? err(423, 'unguarded') : null
    }, async () => { await apex.continueOn(id, accountId); return { ok: true } })
  }

  private respond(ctx: Ctx, body: unknown): Promise<WireResponse> | WireResponse {
    const v = parseRespond(this.world, this.epoch.value, body)
    if (!v.ok) return badParsed(v.code)
    const { conversationId: id, approvalId, behavior, digest, leaseId, answers, message } = v.value
    const allow = behavior === 'allow'
    const current = (rid: string) => this.o.apex.pendingRequest(id, rid)
    return this.operation(ctx, body, id, () => {
      const record = this.approvals.get(id, approvalId)
      if (!record) return err(409, 'approval_gone')
      if (allow || message !== undefined) { const lease = this.needLease(ctx, leaseId); if (lease) return lease }
      if (allow && remoteAllowForbidden(record.ref)) return err(403, 'mac_only')
      if (allow && record.sensitive) { const sens = this.needSensitive(ctx); if (sens) return sens }
      if (record.digest !== digest) return err(409, 'approval_changed')
      if (this.o.apex.unguarded(id)) return err(423, 'unguarded')
      if (record.toolName === 'AskUserQuestion' && allow) {
        const questions = Array.isArray(record.ref.input.questions) ? (record.ref.input.questions as { question?: unknown }[]).map((q) => String(q?.question ?? '')) : []
        const keys = Object.keys(answers ?? {})
        if (keys.length !== questions.length || !questions.every((q) => keys.includes(q))) return err(400, 'answers')
      } else if (answers !== undefined) {
        return err(400, 'answers')
      }
      return null
    }, async () => {
      const consumed = this.approvals.consume(id, approvalId, digest, current)
      if (!consumed.ok) throw new CodedError(consumed.code === 'digest' ? 'approval_changed' : 'approval_gone')
      const r = consumed.record
      if (leaseId && (allow || message !== undefined)) this.leases.check(ctx.deviceId, leaseId, true)
      let decision: PermissionDecision
      if (allow) {
        const grant = r.provider === 'antigravity' ? antigravityOneTimeGrant(r.ref) : undefined
        if (r.provider === 'antigravity' && !grant) throw new CodedError('mac_only')
        decision = grant ? { behavior: 'allow', updatedInput: { optionId: grant.id } }
          : r.toolName === 'AskUserQuestion' ? { behavior: 'allow', updatedInput: { ...r.ref.input, answers } }
          : { behavior: 'allow' }
      } else {
        decision = message !== undefined ? { behavior: 'deny', message } : { behavior: 'deny' }
      }
      this.o.apex.respond(id, r.requestId, decision)
      return { ok: true }
    })
  }

  // ---- reads ----

  /** Loads of one conversation are shared; `seq` is the hub's when the shared load began. */
  private async snapshot(id: string): Promise<Snapshot & { raw: ConversationSnapshot; seq: number }> {
    const running = this.loading.get(id)
    if (running) return running
    const seq = this.hub.seq
    const p = this.o.apex.snapshot(id).then((s) => {
      const byId = new Map<string, Item>(s.items.map((it) => [it.id, it]))
      const snap: Snapshot = { id: randomBytes(12).toString('base64url'), conversationId: id, items: s.items, byId, takenAt: this.clock.mono() }
      // Keep at most 2 snapshots per conversation so reloading one chat never evicts other chats' cursors.
      const existingForConv = [...this.snapshots.entries()].filter(([, v]) => v.conversationId === id).map(([k]) => k)
      while (existingForConv.length >= 2) this.snapshots.delete(existingForConv.shift()!)
      this.snapshots.set(snap.id, snap)
      capMap(this.snapshots, 24)
      this.hub.rememberKinds(id, s.items)
      return Object.assign(snap, { raw: s, seq })
    }).finally(() => this.loading.delete(id))
    this.loading.set(id, p)
    return p
  }

  private handleFor(c: string, itemId: string): string {
    const key = `${c}\0${itemId}`
    const existing = this.handleByItem.get(key)
    if (existing && this.handles.has(existing)) return existing
    const h = randomBytes(12).toString('base64url')
    this.handles.set(h, { c, itemId })
    this.handleByItem.set(key, h)
    capMap(this.handles, 10_000, (oldH, old) => {
      const oldKey = `${old.c}\0${old.itemId}`
      if (this.handleByItem.get(oldKey) === oldH) this.handleByItem.delete(oldKey)
    })
    return h
  }

  private projectPage(c: string, items: Item[]): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = []
    for (const it of items) {
      const p = projectItem(it, this.hub.redactor, (iid) => this.hub.kindOf(c, iid))
      if (!p) continue
      if (it.kind === 'tool' || it.kind === 'thinking' || it.kind === 'text' || it.kind === 'user') p.h = this.handleFor(c, it.id)
      for (const ref of (p.attachments as { id: string }[] | undefined) ?? []) this.rememberImage(c, ref.id)
      out.push(p)
    }
    return out
  }

  private async page(ctx: Ctx, id: string): Promise<WireResponse> {
    const q = ctx.target.query
    if ([...q.keys()].some((k) => k !== 'cursor' && k !== 'limit' && k !== 'ifSeq')) return err(400, 'bad_request')
    const sum = this.summary(id)
    if (!sum) return err(404, 'not_found')
    if (!this.takeBucket('read', ctx.deviceId)) return err(429, 'rate_limited')
    const limitText = q.get('limit'), limit = limitText === undefined ? PAGE_DEFAULT : (parseUInt(limitText, 3) ?? NaN)
    if (!(limit >= 1 && limit <= 100)) return err(400, 'bad_request')
    const cursor = q.get('cursor'), ifSeqText = q.get('ifSeq'), ifSeq = ifSeqText === undefined ? null : parseUInt(ifSeqText, 15)
    if ((cursor !== undefined && ifSeqText !== undefined) || (ifSeqText !== undefined && ifSeq === null)) return err(400, 'bad_request')
    if (cursor !== undefined) {
      const cur = this.cursors.get(cursor), snap = cur && this.snapshots.get(cur.snap)
      if (!cur || !snap || snap.conversationId !== id) return err(410, 'cursor_expired')
      const start = turnStart(snap.items, Math.max(0, cur.end - limit))
      return json(200, { items: this.projectPage(id, snap.items.slice(start, cur.end)), cursor: start > 0 ? this.cursorFor(snap.id, start) : null })
    }
    const approvalsFor = () => this.approvals.snapshot(id, (rid) => this.o.apex.pendingRequest(id, rid)).map(projectApproval)
    if (ifSeq !== null && this.hub.isConvUnchanged(id, ifSeq)) {
      return json(200, { unchanged: true, seq: this.hub.seq, status: sum.status, draft: this.hub.draftOf(id), approvals: approvalsFor(), limit: projectLimit(this.hub.limitOf(id), this.hub.redactor) })
    }
    const snap = await this.snapshot(id), raw = snap.raw
    for (const p of raw.pending) this.approvals.ensure(id, p)
    const start = turnStart(snap.items, Math.max(0, snap.items.length - limit))
    return json(200, {
      seq: snap.seq, status: raw.status, hiddenBefore: raw.hiddenBefore,
      draft: raw.draft !== null ? { text: raw.draft, thinking: false } : null,
      approvals: approvalsFor(), limit: projectLimit(raw.limit, this.hub.redactor),
      items: this.projectPage(id, snap.items.slice(start)), cursor: start > 0 ? this.cursorFor(snap.id, start) : null
    })
  }

  private cursorFor(snap: string, end: number): string {
    const token = randomBytes(12).toString('base64url')
    this.cursors.set(token, { snap, end })
    capMap(this.cursors, 2_000)
    return token
  }

  private async resolveItem(id: string, handle: string): Promise<Item | null> {
    const h = this.handles.get(handle)
    if (!h || h.c !== id) return null
    for (const s of [...this.snapshots.values()].reverse()) {
      if (s.conversationId === id && s.byId.has(h.itemId)) return s.byId.get(h.itemId)!
    }
    return (await this.snapshot(id)).byId.get(h.itemId) ?? null
  }

  private convReadGuard(ctx: Ctx, id: string, bucket?: keyof typeof BUCKET_LIMITS): WireResponse | null {
    if (ctx.target.query.size) return err(400, 'bad_request')
    if (!this.world.isConversation(id)) return err(404, 'not_found')
    return bucket && !this.takeBucket(bucket, ctx.deviceId) ? err(429, 'rate_limited') : null
  }

  private async item(ctx: Ctx, id: string, handle: string): Promise<WireResponse> {
    const blocked = this.convReadGuard(ctx, id, 'read')
    if (blocked) return blocked
    const found = await this.resolveItem(id, handle)
    const p = found ? projectItem(found, this.hub.redactor, (iid) => this.hub.kindOf(id, iid), true, true) : null
    return p ? json(200, { item: p }) : err(404, 'not_found')
  }

  private async mediaManifest(ctx: Ctx, id: string, handle: string): Promise<WireResponse> {
    const blocked = this.convReadGuard(ctx, id, 'media')
    if (blocked) return blocked
    const summary = this.summary(id)!
    const found = await this.resolveItem(id, handle)
    if (!found) return err(404, 'not_found')
    const raw = found as unknown as Record<string, unknown>
    // A user message is written by the client itself: its text never names files to serve, only its attachments do.
    const text = found.kind === 'user' ? '' : typeof raw.text === 'string' ? raw.text : found.kind === 'tool' && typeof raw.result === 'string' ? raw.result : ''
    const attached: string[] = []
    if (found.kind === 'user' && Array.isArray(found.files) && this.o.apex.attachedFile) {
      for (const file of found.files.slice(0, 8)) if (typeof file.id === 'string' && UUID_RE.test(file.id)) {
        const path = await this.o.apex.attachedFile(file.id).catch(() => null)
        if (path) attached.push(path)
      }
    }
    const generation = this.epoch.value
    const items = await this.media.list(ctx.deviceId, id, text, summary.cwd, attached)
    if (!this.sessionAlive(ctx, generation)) return err(401, 'unauthorized')
    return json(200, { items: items.map((item) => ({ ...item, name: this.hub.redactor.text(item.name) })) })
  }

  private async mediaBytes(ctx: Ctx, id: string, token: string, preview: boolean): Promise<WireResponse> {
    const q = ctx.target.query
    if (!/^[A-Za-z0-9_-]{22}$/.test(token) || (preview ? q.size !== 0 : q.size !== 2 || !q.has('offset') || !q.has('length'))) return err(400, 'bad_request')
    if (!this.world.isConversation(id)) return err(404, 'not_found')
    const offset = preview ? 0 : (parseUInt(q.get('offset'), 12) ?? NaN)
    const length = preview ? MEDIA_CHUNK : (parseUInt(q.get('length'), 7) ?? NaN)
    if (!Number.isSafeInteger(offset) || !Number.isInteger(length) || length < 1 || length > MEDIA_CHUNK) return err(400, 'bad_request')
    if (!this.takeBucket('media', ctx.deviceId) || this.mediaRunning >= 2) return err(429, 'rate_limited')
    this.mediaRunning++
    try {
      const result = await this.media.read(ctx.deviceId, id, token, offset, length, preview)
      if (!this.sessionAlive(ctx)) return err(401, 'unauthorized')
      return binResponse(result.type, result.data, { 'x-apex-media-size': String(result.size), 'x-apex-media-offset': String(result.offset) })
    } catch (e) {
      const code = e instanceof MediaReadError ? e.code : 'not_found'
      return err(MEDIA_ERR_STATUS[code] ?? 404, code)
    } finally {
      this.mediaRunning--
    }
  }

  private rememberImage(c: string, sha: string): void {
    this.imagesSeen.set(`${c}:${sha}`, true)
    capMap(this.imagesSeen, 5_000)
  }

  /** GET /v1/conv/<id>/image/<sha256>: an image attached to a message of that conversation only. */
  private async image(ctx: Ctx, id: string, sha: string): Promise<WireResponse> {
    if (!HEX64.test(sha)) return err(400, 'bad_request')
    const blocked = this.convReadGuard(ctx, id)
    if (blocked) return blocked
    if (!this.o.apex.image) return err(404, 'not_found')
    if (!this.takeBucket('image', ctx.deviceId)) return err(429, 'rate_limited')
    if (!this.imagesSeen.has(`${id}:${sha}`)) {
      const snap = await this.snapshot(id)
      if (!snap.items.some((it) => it.kind === 'user' && imageRefs((it as { attachments?: unknown }).attachments).some((r) => r.id === sha))) return err(404, 'not_found')
      this.rememberImage(id, sha)
    }
    const img = await this.o.apex.image(`apex-image://local/${sha}`, 2048).catch(() => null)
    return img && /^image\/(png|jpeg|gif|webp)$/.test(img.type) ? binResponse(img.type, img.data) : err(404, 'not_found')
  }

  private request(ctx: Ctx, id: string, approvalId: string): WireResponse {
    const blocked = this.convReadGuard(ctx, id)
    if (blocked) return blocked
    const r = this.approvals.get(id, approvalId)
    return r ? { status: 200, headers: { 'content-type': 'application/json', 'x-apex-digest': r.digest }, body: Buffer.from(r.display) } : err(404, 'not_found')
  }

  private dirs(target: Target): WireResponse {
    if ([...target.query.keys()].some((k) => k !== 'path')) return err(400, 'bad_request')
    const folder = fromWireFolder(this.rule, target.query.get('path') ?? '~', true)
    if (!folder.ok) return err(404, 'not_found')
    const out: { name: string; path: string }[] = []
    try {
      for (const entry of readdirSync(folder.value, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue
        const abs = join(folder.value, entry.name)
        const wire = checkFolder(this.rule, abs).ok ? toWireFolder(this.rule.home, abs) : null
        if (wire) out.push({ name: entry.name, path: wire })
        if (out.length >= 500) break
      }
    } catch {
      return err(404, 'not_found')
    }
    out.sort((x, y) => x.name.localeCompare(y.name, 'fr', { sensitivity: 'base' }))
    return json(200, { path: toWireFolder(this.rule.home, folder.value), dirs: out })
  }

  // ---- dictation, push, diagnostics ----

  private async stt(ctx: Ctx, signal?: AbortSignal): Promise<WireResponse> {
    if (signal?.aborted) return err(499, 'cancelled')
    const q = ctx.target.query, lang = q.get('lang') ?? 'fr'
    if (q.size > 1 || (q.size === 1 && !q.has('lang')) || !['fr', 'en', 'auto'].includes(lang)) return err(400, 'bad_request')
    const type = singleHeaders(ctx.req.rawHeaders, ['content-type'])?.get('content-type') ?? ''
    if (!['audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/wav', 'audio/x-wav'].includes(type)) return err(415, 'type')
    if (!this.o.stt) return err(503, 'unavailable')
    if (this.sttRunning >= 2) return err(429, 'busy')
    this.sttRunning++
    const ac = new AbortController()
    const onAbort = () => ac.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    this.sttActive.set(ac, ctx.deviceId)
    try { return json(200, { text: await this.o.stt(ctx.req.body, type, lang as 'fr' | 'en' | 'auto', ac.signal) }) }
    catch (error) {
      if (ac.signal.aborted) return err(499, 'cancelled')
      return (error as Error)?.message === 'unavailable' ? err(503, 'unavailable') : err(500, 'stt_failed')
    }
    finally {
      signal?.removeEventListener('abort', onAbort)
      this.sttActive.delete(ac)
      this.sttRunning--
    }
  }

  private pushRoute(ctx: Ctx, which: 'register' | 'seen'): WireResponse {
    const body = this.body(ctx)
    if (which === 'seen') return isEmpty(body) ? json(200, { ok: true }) : err(400, 'bad_request')
    if (!this.o.push) return json(200, { ok: true, configured: false })
    const r = this.o.push.register(ctx.deviceId, body)
    return r.ok ? json(200, r) : err(400, r.code)
  }

  private diag(ctx: Ctx): WireResponse {
    if (!this.every(ctx, 'diag', 1_000)) return err(429, 'rate_limited')
    const body = this.body(ctx)
    if (!exactKeys(body, ['lines']) || !Array.isArray(body.lines) || body.lines.length > 400) return err(400, 'bad_request')
    const lines = body.lines.filter((l): l is string => typeof l === 'string').map((l) => l.replace(new RegExp(CTRL_RE.source, 'g'), ' ').slice(0, 500))
    this.appendPrivate('app-diag.log', lines.map((l) => `${ctx.deviceId.slice(0, 6)} ${l}`).join('\n') + '\n', DIAG_MAX)
    return json(200, { ok: true })
  }

  // ---- streams ----

  /** GET /v1/events: authenticated like any request; the frontend then writes the lines. */
  openStream(req: WireRequest, write: (line: string) => boolean, close: () => void): { ok: true; subscriber: Subscriber } | { ok: false; response: WireResponse } {
    if (!this.enabled) return { ok: false, response: err(503, 'off') }
    const pre = this.preChecks(req)
    if (pre) return { ok: false, response: pre }
    const target = parseTarget(req.target)
    if (!target || req.scope !== 'full' || req.method !== 'GET' || target.segments.join('/') !== 'events') return { ok: false, response: err(404, 'not_found') }
    if ([...target.query.keys()].some((k) => k !== 'since' && k !== 'deltas')) return { ok: false, response: err(400, 'bad_request') }
    const sinceText = target.query.get('since'), since = sinceText === undefined ? null : parseUInt(sinceText, 15), deltasText = target.query.get('deltas')
    if ((sinceText !== undefined && since === null) || (deltasText !== undefined && deltasText !== '1')) return { ok: false, response: err(400, 'bad_request') }
    const ctx = this.authorize(req, target)
    if ('status' in ctx) return { ok: false, response: ctx }
    const deviceId = ctx.deviceId
    let closed = false
    const subscriber: Subscriber = {
      deviceId, draftDeltas: deltasText === '1', write,
      close: () => {
        if (closed) return
        closed = true
        this.leases.streamClosed(deviceId)
        this.hub.unsubscribe(subscriber)
        close()
      }
    }
    this.leases.streamOpened(deviceId)
    this.hub.subscribe(subscriber, since)
    return { ok: true, subscriber }
  }

  // ---- private files ----

  private audit(entry: { device?: string; route: string; result: string; address: string }): void {
    const line = JSON.stringify({ at: new Date(this.clock.wall()).toISOString(), device: entry.device?.slice(0, 8) ?? null, route: entry.route, result: entry.result, address: entry.address })
    this.appendPrivate('audit.jsonl', line + '\n', AUDIT_MAX)
  }

  private appendPrivate(name: string, text: string, max: number): void {
    const file = join(this.o.dir, name)
    this.logQueue = this.logQueue.then(async () => {
      try {
        const fh = await openAsync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
        try {
          if ((await fh.stat()).size > max) await fh.truncate(0)
          await fh.writeFile(text)
        } finally { await fh.close() }
      } catch {
        // Logging never blocks a request.
      }
    })
  }
}

class CodedError extends Error {
  constructor(public code: string) { super(code) }
}
