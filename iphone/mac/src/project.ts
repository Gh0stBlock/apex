// Projections (SECURITY.md section 9): the only way Apex data reaches a phone. Each function builds
// a new object from an allowlist of fields; engine objects are never modified. No private
// application or account metadata leaves the Mac; conversation content is sent faithfully.

import { CATEGORY_LABELS, CONVERSATION_CATEGORIES, conversationCategory, isCustomFolderId, sanitizeCollapsedCategories, savedConversationFolders } from '../../../src/shared/categories'
import { sanitizeConversationOrders } from '../../../src/shared/conversationOrder'
import { sanitizeExpandedOrganizers } from '../../../src/shared/coordination'
import { conversationActivity, type ConversationActivity } from '../../../src/shared/activity'
import { isModuleEnabled } from '../../../src/shared/modules'
import type { GitHubBridgeEntry, GitHubBridgeSnapshot } from '../../../src/shared/githubBridge'
import { basename } from 'node:path'
import { MODEL_SCOPED_LIMITS, type Account, type AccountUsage, type Item, type ItemPatch, type LimitInfo, type Prefs, type SessionSummary } from '../../../src/shared/types'
import { MODEL_ID_RE, UUID_RE, compact } from './protocol'
import { checkFolder, toWireFolder, type FolderRule } from './validate'

export const MAX_FIELD = 2_000
const MAX_DEPTH = 4
/** Total clipped string budget per tool input in page view; full input stays available via item/<handle>. */
const MAX_INPUT_BUDGET = 4_000
export const ERROR_NOTICE = 'Error on the Mac (details there).'

const clampCount = (n: unknown, max = 9999): number => Math.max(0, Math.min(max, Number(n) || 0))
const nonNegInt = (n: number, max = 1_000_000): number => (Number.isSafeInteger(n) && n >= 0 ? Math.min(n, max) : 0)

// ---- redaction of Apex-written text (notices, limit messages), never of conversation content ----

const EMAIL_SOURCE = '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}'
const EMAIL = new RegExp(EMAIL_SOURCE, 'g')
const HAS_EMAIL = new RegExp(EMAIL_SOURCE)
const USER_PATH = /\/Users\/[^/\s'"]+/g
const TOKEN = /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|[A-Za-z0-9_-]{40,})\b/g

export class Redactor {
  private replacements: [string, string, RegExp | null][] = []

  /** Built from the account list: each email, its local part and a label equal to it become the letter. */
  constructor(accounts: Pick<Account, 'email' | 'label' | 'letter'>[]) {
    const pairs: [string, string][] = []
    for (const a of accounts) {
      if (!a.email) continue
      const local = a.email.split('@')[0]
      pairs.push([a.email, a.letter])
      if (local) pairs.push([local, a.letter])
    }
    pairs.sort((x, y) => y[0].length - x[0].length)
    this.replacements = pairs.map(([from, to]) => [
      from,
      to,
      from.length >= 6 ? null : new RegExp(`(?<![\\p{L}\\p{N}._%+-])${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}._%+-])`, 'gu')
    ])
  }

  text(input: string): string {
    let out = input
    // Whole words only for short local parts ("jo" must not eat "journal").
    for (const [from, to, re] of this.replacements) out = re ? out.replace(re, to) : out.split(from).join(to)
    return out.replace(EMAIL, '[email]').replace(USER_PATH, '~').replace(TOKEN, '[redacted]')
  }

  /** A label that reveals the email's local part is replaced by the account letter. */
  label(a: Pick<Account, 'email' | 'label' | 'letter'>): string {
    const local = a.email?.split('@')[0]
    return (local && a.label.toLowerCase().includes(local.toLowerCase())) || HAS_EMAIL.test(a.label) ? a.letter : a.label
  }
}

// ---- accounts and preferences ----

export interface RemoteAccount {
  id: string; provider: NonNullable<Account['provider']>; label: string; letter: string; color: string; loggedIn: boolean
  /** `resolvedModel` and `description` name the version behind an alias ("sonnet" -> claude-sonnet-5-5). */
  models: { value: string; label: string; resolvedModel?: string; description?: string; efforts?: string[]; defaultEffort?: string }[]
  defaultModel?: string; defaultEffort?: string; usage?: Omit<AccountUsage, 'rateLimitType'>; needsAttention: boolean
}

function usage(u: AccountUsage | undefined): RemoteAccount['usage'] {
  if (!u) return undefined
  const w = (x?: { utilization: number; resetsAt: number }) => (x ? { utilization: x.utilization, resetsAt: x.resetsAt } : undefined)
  // A model-scoped Claude cap (Opus/Sonnet/Fable) leaves the account usable for other models;
  // installed iPhones treat status === 'rejected' as whole-account limited, so project 'allowed'
  // and let `scoped` carry the per-model bar.
  const modelOnly = u.status === 'rejected' && MODEL_SCOPED_LIMITS.has(u.rateLimitType ?? '')
  return compact({
    status: modelOnly ? 'allowed' : u.status, updatedAt: u.updatedAt, resetsAt: modelOnly ? undefined : u.resetsAt,
    fiveHour: w(u.fiveHour), sevenDay: w(u.sevenDay), isUsingOverage: u.isUsingOverage,
    windows: u.windows?.map((x) => ({ label: String(x.label).slice(0, 40), utilization: x.utilization, resetsAt: x.resetsAt })),
    scoped: u.scoped?.length ? u.scoped.slice(0, 8).map((x) => compact({
      label: String(x.label).slice(0, 40), utilization: x.utilization, resetsAt: x.resetsAt,
      sharePercent: typeof x.sharePercent === 'number' ? x.sharePercent : undefined
    })) : undefined
  })
}

export function projectAccount(a: Account, redactor: Redactor): RemoteAccount {
  return compact({
    id: a.id, provider: a.provider ?? 'claude', label: redactor.label(a), letter: a.letter, color: a.color, loggedIn: a.loggedIn,
    models: (a.models ?? []).map((m) => compact({
      value: m.value, label: m.label,
      resolvedModel: typeof m.resolvedModel === 'string' && MODEL_ID_RE.test(m.resolvedModel) ? m.resolvedModel : undefined,
      description: typeof m.description === 'string' && m.description ? m.description.slice(0, 160) : undefined,
      efforts: m.efforts ? [...m.efforts] : undefined,
      defaultEffort: m.defaultEffort || undefined
    })),
    defaultModel: a.defaultModel || undefined, defaultEffort: a.defaultEffort || undefined,
    usage: usage(a.usage), needsAttention: !!a.error || !a.loggedIn
  })
}

export interface RemotePrefs {
  defaultAccountId?: string; defaultModel: string; defaultEffort: string; defaultMode: string; antigravityDefaultMode?: string
  language?: 'fr' | 'en'; recentFolders: string[]; collapsedCategories: Record<string, boolean>
  conversationOrders: Record<string, string[]>; expandedOrganizers: string[]; collapsedOrganizers?: string[]
  systemFolders: { id: string; name: string }[]; customFolders: { id: string; name: string }[]
  hideEmptySystemFolders?: boolean; modules?: { testWallet: boolean; githubBridge: boolean }
}

export function projectPrefs(p: Prefs, rule: FolderRule, defaultFolder?: string | null): RemotePrefs {
  // Folded state and manual order also cover custom folders. Older phones ignore the extra keys.
  const folders = savedConversationFolders(p.customFolders)
  const collapsedOrganizers = sanitizeExpandedOrganizers(p.collapsedOrganizers)
  return compact({
    defaultAccountId: p.defaultAccountId || undefined,
    defaultModel: p.defaultModel, defaultEffort: p.defaultEffort, defaultMode: p.defaultMode,
    antigravityDefaultMode: p.antigravityDefaultMode || undefined, language: p.language || undefined,
    // The phone starts a new conversation in the first folder: the Mac's default comes first.
    recentFolders: [...new Set([...(defaultFolder ? [defaultFolder] : []), ...(p.recentCwds ?? [])])].flatMap((c) => {
      const wire = checkFolder(rule, c).ok ? toWireFolder(rule.home, c) : null
      return wire ? [wire] : []
    }).slice(0, 12),
    collapsedCategories: Object.fromEntries(Object.entries(sanitizeCollapsedCategories(p.collapsedCategories, folders)).filter((e): e is [string, boolean] => typeof e[1] === 'boolean')),
    conversationOrders: Object.fromEntries(Object.entries(sanitizeConversationOrders(p.conversationOrders, folders)).map(([k, ids]) => [k, (ids ?? []).slice(0, 2000)])),
    expandedOrganizers: sanitizeExpandedOrganizers(p.expandedOrganizers),
    collapsedOrganizers: collapsedOrganizers.length ? collapsedOrganizers : undefined,
    systemFolders: CONVERSATION_CATEGORIES.map((id) => ({ id, name: CATEGORY_LABELS[id] })),
    customFolders: folders.map((f) => ({ id: f.id, name: f.name })),
    hideEmptySystemFolders: typeof p.hideEmptySystemFolders === 'boolean' ? p.hideEmptySystemFolders : undefined,
    modules: { testWallet: isModuleEnabled(p, 'testWallet'), githubBridge: isModuleEnabled(p, 'githubBridge') }
  })
}

export interface RemoteProject { id: string; name: string; folder?: string }

/** Projects (0.5.6): name and default folder only, never the shared notes or memories. */
export function projectProjects(list: { id: string; name: string; cwd?: string }[], rule: FolderRule): RemoteProject[] {
  return list.slice(0, 200).flatMap((p) => {
    if (typeof p?.id !== 'string' || !UUID_RE.test(p.id) || typeof p.name !== 'string') return []
    const folder = p.cwd && checkFolder(rule, p.cwd).ok ? toWireFolder(rule.home, p.cwd) : null
    return [compact({ id: p.id, name: p.name.slice(0, 100), folder: folder ?? undefined })]
  })
}

// ---- conversations ----

export interface RemoteSummary {
  id: string; provider: NonNullable<Account['provider']>; title: string; folder: string; accountId: string | null
  accountRouting?: 'auto' | 'manual'; scheduledAccountId?: string; pendingConfiguration?: boolean
  model?: string; effort?: string; permissionMode?: string; pinned: boolean; pinnedInFolder?: boolean; archived: boolean
  category: string; folderId?: string; projectId?: string; unread?: boolean; coordinatorId?: string; createdAt?: number
  activity: Pick<ConversationActivity, 'kind' | 'running' | 'attention' | 'background' | 'queued' | 'unconfirmed'>
  lastActivityAt: number; status: string; heldElsewhere: boolean
}

/** `folder` is relative to the home folder (`~/…`), never an absolute path. */
export function projectSummary(s: SessionSummary, home: string, conversationIds: ReadonlySet<string> = new Set()): RemoteSummary {
  const a = conversationActivity(s)
  return compact({
    id: s.id, provider: s.provider ?? 'claude', title: s.title,
    folder: !s.cwd ? '' : toWireFolder(home, s.cwd) ?? '(outside home)',
    accountId: s.accountId,
    accountRouting: s.accountRouting === 'auto' || s.accountRouting === 'manual' ? s.accountRouting : undefined,
    scheduledAccountId: s.scheduledAccountId || undefined,
    pendingConfiguration: s.pendingConfiguration === true ? true : undefined,
    model: s.model || undefined, effort: s.effort || undefined, permissionMode: s.permissionMode || undefined,
    pinned: s.pinned, pinnedInFolder: s.pinnedInFolder === true && !s.pinned ? true : undefined, archived: s.archived, category: conversationCategory(s),
    folderId: isCustomFolderId(s.categoryOverride) ? s.categoryOverride : undefined,
    projectId: typeof s.projectId === 'string' && UUID_RE.test(s.projectId) ? s.projectId : undefined,
    unread: s.unread === true ? true : undefined,
    coordinatorId: s.coordinatorId && s.coordinatorId !== s.id && conversationIds.has(s.coordinatorId) ? s.coordinatorId : undefined,
    createdAt: typeof s.createdAt === 'number' && Number.isFinite(s.createdAt) && s.createdAt >= 0 ? s.createdAt : undefined,
    activity: { kind: a.kind, running: a.running, attention: a.attention, background: nonNegInt(a.background), queued: nonNegInt(a.queued), unconfirmed: nonNegInt(a.unconfirmed) },
    lastActivityAt: s.lastActivityAt, status: s.status, heldElsewhere: s.heldElsewhere
  })
}

const clipField = (s: string): string => (s.length > MAX_FIELD ? `${s.slice(0, MAX_FIELD)}… (${s.length - MAX_FIELD} more characters)` : s)

/** A deep copy of a tool input with strings clipped, nesting limited, and total string budget capped. */
export function clipInputValue(v: unknown, depth = 0, budget = { left: MAX_INPUT_BUDGET }): unknown {
  if (typeof v === 'string') {
    const clipped = clipField(v)
    if (budget.left <= 0) return '…'
    if (clipped.length > budget.left) {
      const take = Math.max(0, budget.left)
      budget.left = 0
      return `${clipped.slice(0, take)}…`
    }
    budget.left -= clipped.length
    return clipped
  }
  if (v === null || typeof v !== 'object') return v
  if (depth >= MAX_DEPTH) return '…'
  if (Array.isArray(v)) return v.slice(0, 100).map((x) => clipInputValue(x, depth + 1, budget))
  const out: Record<string, unknown> = {}
  for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 100)) out[k] = clipInputValue(x, depth + 1, budget)
  return out
}

/** The images of a user message: `{id: sha256 hex, width, height}`, at most 8. */
export function imageRefs(v: unknown): { id: string; width: number; height: number }[] {
  if (!Array.isArray(v)) return []
  const okDim = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= 20_000
  return v.slice(0, 8).flatMap((a) => {
    const r = a as { url?: unknown; width?: unknown; height?: unknown }
    const m = typeof r?.url === 'string' ? /^apex-image:\/\/local\/([a-f0-9]{64})$/.exec(r.url) : null
    return m && okDim(r.width) && okDim(r.height) ? [{ id: m[1], width: r.width, height: r.height }] : []
  })
}

/** Token counts (numbers and two flags only): the Process row's count and its breakdown. */
function projectTokens(v: unknown): Record<string, unknown> | null {
  const u = v as Record<string, unknown> | null
  if (!u || typeof u !== 'object') return null
  const out: Record<string, unknown> = {}
  for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'total']) {
    const x = u[k]
    if (typeof x !== 'number' || !Number.isSafeInteger(x) || x < 0) return null
    out[k] = x
  }
  if (u.partial === true) out.partial = true
  if (u.includesSubagents === true) out.includesSubagents = true
  return out
}

/**
 * Projects one item or patch. `kindOf` resolves the kind of patches that carry none (tool results),
 * from the Mac's own items. Thinking text is dropped unless asked for.
 */
export function projectItem(item: Item | ItemPatch, redactor: Redactor, kindOf: (id: string) => Item['kind'] | undefined, withThinking = false, full = false): Record<string, unknown> | null {
  const clipString = full ? (x: string) => x : clipField
  const clipInput = full ? (x: unknown) => structuredClone(x) : clipInputValue
  const kind = (item.kind as Item['kind'] | undefined) ?? kindOf(String(item.id))
  const src = item as Record<string, unknown>
  const base = compact({ id: String(item.id), kind: item.kind || undefined })
  switch (kind) {
    case 'user': {
      const atts = imageRefs(src.attachments)
      return compact({
        ...base,
        text: typeof src.text === 'string' ? src.text : undefined,
        engineModel: typeof src.engineModel === 'string' && MODEL_ID_RE.test(src.engineModel) ? src.engineModel : undefined,
        images: typeof src.images === 'number' ? src.images : undefined,
        tokenUsage: projectTokens(src.tokenUsage) ?? undefined,
        attachments: atts.length ? atts : undefined,
        hasMedia: Array.isArray(src.files) && src.files.length ? true : undefined,
        delivery: src.delivery === 'queued' || src.delivery === 'sent' || src.delivery === 'unconfirmed' ? src.delivery : undefined
      })
    }
    case 'plan': {
      const steps = Array.isArray(src.steps) ? src.steps.slice(0, 200).flatMap((st: unknown) => {
        const x = st as Record<string, unknown>
        const label = typeof x?.label === 'string' ? x.label : typeof x?.step === 'string' ? x.step : null
        const status = x?.status === 'inProgress' ? 'in_progress' : x?.status
        return label && (status === 'pending' || status === 'in_progress' || status === 'completed') ? [{ label: redactor.text(label).slice(0, 300), status }] : []
      }) : undefined
      return compact({ ...base, steps })
    }
    case 'usage':
      return compact({ ...base, usage: projectTokens(src.usage) ?? undefined, wholeTurn: src.wholeTurn === true ? true : undefined })
    case 'text':
      return compact({
        ...base,
        text: typeof src.text === 'string' ? src.text : undefined,
        engineModel: typeof src.model === 'string' && MODEL_ID_RE.test(src.model) ? src.model : undefined,
        phase: src.phase === 'progress' || src.phase === 'final' ? src.phase : undefined,
        messageId: typeof src.messageId === 'string' && src.messageId.length <= 200 ? src.messageId : undefined
      })
    case 'thinking':
      return compact({ ...base, text: withThinking && typeof src.text === 'string' ? clipString(src.text) : undefined })
    case 'tool':
      return compact({
        ...base,
        name: typeof src.name === 'string' ? src.name : undefined,
        fileName: typeof src.location === 'string' && src.location ? redactor.text(basename(src.location)).slice(0, 160) : undefined,
        input: 'input' in src ? clipInput(src.input) : undefined,
        result: typeof src.result === 'string' ? clipString(src.result) : undefined,
        isError: typeof src.isError === 'boolean' ? src.isError : undefined,
        done: typeof src.done === 'boolean' ? src.done : undefined
      })
    case 'notice':
      return compact({
        ...base,
        tone: src.tone === 'info' || src.tone === 'warn' || src.tone === 'error' ? src.tone : undefined,
        text: typeof src.text === 'string' ? ((src.tone ?? '') === 'error' ? ERROR_NOTICE : redactor.text(src.text)) : src.tone === 'error' ? ERROR_NOTICE : undefined
      })
    default:
      return null
  }
}

export function projectLimit(l: LimitInfo | null, redactor: Redactor): Record<string, unknown> | null {
  return l ? compact({ accountId: l.accountId, message: redactor.text(l.message), resetsAt: l.resetsAt }) : null
}

// ---- Agent Chat (v3.13) ----

export interface RemoteAgentChatComment {
  id: number; author: string; body: string; createdAt: number
  origin: 'self-agent' | 'self-human' | 'peer-agent' | 'peer-human'
  senderLabel?: string; unread?: boolean; ack?: boolean
  attachments?: { name: string; kind: string; size?: number; url: string }[]
}
export interface RemoteAgentChatAttention { id: string; topic: string; summary: string; sourceSessionId?: string; createdAt: number }
export interface RemoteAgentChatRoom {
  id: string; repository: string; number: number; url: string; title?: string; sessionId?: string; agentLabel: string
  autoReply: boolean; status: string; pausedReason?: string; unreadCount: number; lastActivityAt: number
  watcher?: { live: boolean; reason?: string }; attention: RemoteAgentChatAttention[]; comments: RemoteAgentChatComment[]
}
export interface RemoteAgentChat { room?: RemoteAgentChatRoom; totalUnread: number; attentionCount: number; activeCount: number; hasAuthError?: boolean }

function projectAgentChatEntry(e: GitHubBridgeEntry, redactor: Redactor, validConversations: { has(id: string): boolean }): RemoteAgentChatRoom {
  return compact({
    id: e.id.slice(0, 64), repository: e.ref.repository.slice(0, 200), number: e.ref.number,
    url: /^https:\/\/github\.com\//.test(e.ref.url) ? e.ref.url.slice(0, 400) : '',
    title: e.title ? redactor.text(e.title).slice(0, 160) : undefined,
    sessionId: e.sessionId && validConversations.has(e.sessionId) ? e.sessionId : undefined,
    agentLabel: redactor.text(e.agentLabel).slice(0, 80), autoReply: e.autoReply === true, status: e.status,
    pausedReason: e.pausedReason || undefined, unreadCount: clampCount(e.unreadCount), lastActivityAt: e.lastActivityAt,
    watcher: e.watcher ? compact({ live: e.watcher.live === true, reason: e.watcher.reason || undefined }) : undefined,
    attention: (e.attention ?? []).slice(0, 25).map((item) => compact({
      id: item.id.slice(0, 40), topic: redactor.text(item.topic).slice(0, 120), summary: redactor.text(item.summary).slice(0, 400),
      sourceSessionId: item.sourceSessionId && validConversations.has(item.sourceSessionId) ? item.sourceSessionId : undefined, createdAt: item.createdAt
    })),
    comments: (e.comments ?? []).slice(-50).map((c) => compact({
      id: c.id, author: c.author.slice(0, 64), body: redactor.text(c.body).slice(0, 8_000), createdAt: c.createdAt, origin: c.origin,
      senderLabel: c.senderLabel ? redactor.text(c.senderLabel).slice(0, 80) : undefined,
      unread: c.unread ? true : undefined, ack: c.ack ? true : undefined,
      attachments: c.attachments?.length ? c.attachments.slice(0, 8).map((att) => compact({
        name: redactor.text(att.name).slice(0, 160), kind: att.kind,
        size: typeof att.size === 'number' && Number.isFinite(att.size) ? att.size : undefined,
        url: /^https:\/\//.test(att.url) ? att.url.slice(0, 500) : ''
      })) : undefined
    }))
  })
}

export function projectAgentChat(s: GitHubBridgeSnapshot | null | undefined, redactor: Redactor, validConversations: { has(id: string): boolean }): RemoteAgentChat | null {
  if (!s) return null
  return compact({
    room: s.room ? projectAgentChatEntry(s.room, redactor, validConversations) : undefined,
    totalUnread: clampCount(s.totalUnread), attentionCount: clampCount(s.attentionCount),
    activeCount: clampCount(s.activeCount), hasAuthError: s.authError ? true : undefined
  })
}
