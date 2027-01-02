// Relais' state on disk: accounts, per-conversation choices, preferences.
//
// state.json is a complete snapshot, written atomically (temp file + rename). Ordinary changes do not rewrite it:
// each debounced save appends only what changed (a conversation's changed fields, a changed top-level section) as
// one line of state.wal.jsonl, tagged with the snapshot generation it applies to. The snapshot is rewritten, and
// the journal emptied, when the journal grows past a few MB, after some minutes, and on quit, so a previous Apex
// version still reads a complete state.json after a clean quit. Rewriting the whole file on every activity bump
// used to dirty tens of MB per second on a large state and stall the main thread.

import {sanitizeJarvisPrefs} from '../shared/jarvis/types'
import {DEFAULT_MODULES,sanitizeModules} from '../shared/modules'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {randomUUID} from 'node:crypto'
import { categoryPatch,isConversationFolder,isCustomFolderId,savedConversationFolders,conversationFolderName,conversationFolders,folderNameKey,sanitizeCollapsedCategories,type ConversationFolder,type ConversationFolderId } from '../shared/categories'
import { DEFAULT_EFFORT, DEFAULT_MODE, DEFAULT_MODEL, FRESH_DEFAULT_EFFORT, FRESH_DEFAULT_MODE, FRESH_DEFAULT_MODEL, type Account, type AccountRouting, type Effort, type Item,type PermissionMode, type Prefs, type Provider, type SessionSummary } from '../shared/types'
import {MAX_PENDING_SENDS,savedOutgoingMessages} from '../shared/pendingMessages'
import type {TokenUsage} from '../shared/tokenUsage'
import {automaticTitle} from '../shared/titles'
import {savedQuotaResumes,type QuotaResume} from './quotaResumes'
import {savedLimitPauses,type LimitPause} from './limitManager'
import {sanitizeFullQuotaUntil} from '../shared/quota'
import {recoveryAfterUpdate, recoveryRecords, type RecoveryAfterUpdate, type RecoveryRecord} from '../shared/recovery'
import {planSteps,type PlanStep} from '../shared/progress'
import {conversationOrderKey,moveConversationOrder,sanitizeConversationOrders,type DropPlacement} from '../shared/conversationOrder'
import {DEFAULT_SIDEBAR_WIDTH,storedSidebarWidth} from '../shared/sidebarSize'
import {storedSidebarShortcuts} from '../shared/sidebarShortcuts'
import {defaultGeminiModel} from '../shared/antigravity'
import {isGrokProvider} from '../shared/grok'
import {savedProjects,savedProjectMemory,type ApexProject,type ProjectMemory} from '../shared/projects'
import {mergeCoordinatedPullRequests,organizerDisclosure,sanitizeExpandedOrganizers} from '../shared/coordination'
import {savedDeleteReceipts,type DeleteReceipt} from '../shared/conversationManagement'
import {savedWorkerStarts,savedConversationMessages,savedConversationConfigs,type WorkerStartReceipt,type ConversationMessageReceipt,type ConversationConfigReceipt} from '../shared/orchestration'
import {apiSpendEntry,replaceApiSpend,savedApiSpending,initialApiSpending,type ApiSpendingState,type SpendEntry} from '../shared/apiSpending'
import {abliterationBalance} from '../shared/abliteration'
import {writeFileAtomic} from './atomicFile'
import {savedLaunchRelaunchConfig,savedLaunchRelaunchOutcomes,type LaunchRelaunchConfig,type LaunchRelaunchOutcome} from '../shared/launchRelaunch'

export interface SessionRecord {
  /** Persistent development chat, independent of its title, account and native engine. */
  apexChat?: import('../shared/apexChats').ApexChatTarget
  /** Blocks cross-conversation automatic message steering and configuration changes. */
  locked?: boolean
  /** Crash-safe visible sends, retained until native history proves they were recorded. Never replayed. */
  outgoingMessages?:Extract<Item,{kind:'user'}>[]
  /** Durable creation receipts prevent duplicate worker dispatch after a lost MCP reply or app restart. */
  workerStarts?:Record<string,WorkerStartReceipt>
  /** Receipts for messages this conversation sent to existing conversations. */
  conversationMessages?:Record<string,ConversationMessageReceipt>
  /** Idempotent changes requested by this conversation to other conversations. */
  deleteRequests?:Record<string,DeleteReceipt>
  conversationConfigs?:Record<string,ConversationConfigReceipt>
  /** PRs this conversation declared it coordinates (verifies, orders or merges). */
  coordinatedPullRequests?:string[]
  coordinatedAt?:number
  /** An explicit UI or agent organizer placement. PR-based links are derived from declarations. */
  coordinatorId?:string
  /** Organizers the user explicitly moved this conversation out of. */
  coordinatorDismissed?:string[]
  /** Explicit top-level placement suppresses all automatic PR regrouping until the next explicit add. */
  coordinatorDetached?:boolean
  projectId?:string
  projectMemory?:ProjectMemory
  unread?:boolean
  /** The user's own request still being worked on (see conversationAlerts.ts). */
  asked?:import('./conversationAlerts').AskedMark
  plansByPrompt?:Record<string,PlanStep[]>
  fastMode?: boolean
  tokenUsageByPrompt?: Record<string, TokenUsage>
  apiSpendByPrompt?:Record<string,SpendEntry>
  deleted?: boolean
  provider?: Provider
  /** Codex's thread ID. Relais keeps its own stable ID for UI events and saved overrides. */
  threadId?: string
  claudeSessionId?: string
  antigravitySessionId?: string
  grokSessionId?: string
  googleRecoveryTracked?: boolean
  googleTurnInterrupted?: boolean
  /** Context from the preceding engine segment, delivered with the first new prompt only. */
  handoffContext?: string
  /** Native segments belonging to the same visible conversation, hidden as duplicates in the sidebar. */
  nativeSegments?: { provider: Provider; accountId: string; nativeId: string }[]
  title?: string
  autoTitle?: string
  autoTitlePending?: boolean
  pinned?: boolean
  pinnedInFolder?: boolean
  categoryOverride?: ConversationFolderId | null
  archived?: boolean
  accountId?: string
  accountRouting?: AccountRouting
  model?: string
  effort?: Effort
  permissionMode?: PermissionMode
  cwd?: string
  createdAt?: number
  lastActivityAt?: number
  createdInRelais?: boolean
  pendingHeldKeys?:string[]
  preparedMission?: string
  firstPrompt?: string
  /** A copy not yet started: the first message forks this conversation into the copy's id. */
  forkOf?: string
  /** Restarted by Apex on each app launch (set by the user or an agent at the user's request). */
  launchRelaunch?: LaunchRelaunchConfig
}

export interface State {
  version: 1
  /**
   * 2 = legacy defaults (very high effort, no permission prompts).
   * 3 = unpin legacy `claude-opus-5-5` defaultModel to `opus` so Opus 5.6+ is picked automatically.
   */
  prefsVersion: number
  accounts: Account[]
  sessions: Record<string, SessionRecord>
  prefs: Prefs
  recovery?:Record<string,RecoveryRecord>
  /** Conversations the last update interrupted, resumed once on the next launch of that version. */
  recoveryAfterUpdate?:RecoveryAfterUpdate
  quotaResumes?:Record<string,QuotaResume>
  limitPauses?:Record<string,LimitPause>
  projects?:ApexProject[]
  apiSpending?:ApiSpendingState
  /** Latest app-launch relaunch outcome per conversation. */
  launchRelaunch?:Record<string,LaunchRelaunchOutcome>
}

const PREFS_VERSION = 3

/** Delay of a debounced save: changes made meanwhile are written together, at most once per window. */
export const SAVE_DELAY_MS = 1000
/** The snapshot is rewritten once the change journal reaches this size... */
export const COMPACT_BYTES = 4 * 1024 * 1024
/** ...or once the oldest change it holds is this old. */
export const COMPACT_AGE_MS = 60 * 60_000
/** A failed snapshot rewrite is retried after this delay; the journal keeps every change meanwhile. */
const COMPACT_RETRY_MS = 60_000
export const STATE_JOURNAL_FILE = 'state.wal.jsonl'

export interface StoreOptions {
  saveDelayMs?: number
  compactBytes?: number
  compactAgeMs?: number
  now?: () => number
}

type MapPatch = { p?: Record<string, unknown>; u?: string[] }
type JournalDelta = { r?: SessionRecord; p?: Record<string, unknown>; m?: Record<string, MapPatch>; u?: string[]; d?: 1 }
/** g: snapshot generation; c / cu: top-level sections set / removed; a: fields of existing accounts; s: conversations. */
interface JournalEntry { g?: unknown; c?: unknown; cu?: unknown; a?: unknown; s?: unknown }
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const SESSION_MAP_FIELDS = new Set<string>(['tokenUsageByPrompt', 'plansByPrompt', 'apiSpendByPrompt', 'conversationMessages', 'workerStarts', 'conversationConfigs', 'deleteRequests'])
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** Applies one journal line to a parsed snapshot, before load() sanitizes it like any saved state. */
export function applyStateJournalEntry(raw: Record<string, unknown>, entry: JournalEntry): void {
  if (isRecord(entry.c)) for (const [key, value] of Object.entries(entry.c)) if (key !== 'sessions' && !UNSAFE_KEYS.has(key)) raw[key] = value
  if (Array.isArray(entry.cu)) for (const key of entry.cu) if (typeof key === 'string' && key !== 'sessions' && !UNSAFE_KEYS.has(key)) delete raw[key]
  if (isRecord(entry.a) && Array.isArray(raw.accounts)) {
    const accounts = raw.accounts as unknown[]
    for (const [id, value] of Object.entries(entry.a)) {
      const index = accounts.findIndex(account => isRecord(account) && account.id === id)
      if (UNSAFE_KEYS.has(id) || !isRecord(value) || index < 0) continue
      const next: Record<string, unknown> = { ...accounts[index] as Record<string, unknown> }
      if (isRecord(value.p)) for (const [key, field] of Object.entries(value.p)) if (!UNSAFE_KEYS.has(key)) next[key] = field
      if (Array.isArray(value.u)) for (const key of value.u) if (typeof key === 'string') delete next[key]
      accounts[index] = next
    }
  }
  if (!isRecord(entry.s)) return
  if (!isRecord(raw.sessions)) raw.sessions = {}
  const sessions = raw.sessions as Record<string, unknown>
  for (const [id, value] of Object.entries(entry.s)) {
    if (UNSAFE_KEYS.has(id) || !isRecord(value)) continue
    const delta = value as JournalDelta
    if (delta.d === 1) { delete sessions[id]; continue }
    if (delta.r !== undefined) { if (isRecord(delta.r)) sessions[id] = delta.r; continue }
    const next: Record<string, unknown> = isRecord(sessions[id]) ? { ...sessions[id] as Record<string, unknown> } : {}
    if (isRecord(delta.p)) for (const [key, field] of Object.entries(delta.p)) if (!UNSAFE_KEYS.has(key)) next[key] = field
    if (isRecord(delta.m)) {
      for (const [key, patch] of Object.entries(delta.m)) {
        if (UNSAFE_KEYS.has(key) || !isRecord(patch)) continue
        const merged: Record<string, unknown> = isRecord(next[key]) ? { ...next[key] as Record<string, unknown> } : {}
        // Delete before setting so a key removed and added again moves to the end, preserving trim order.
        if (Array.isArray(patch.u)) for (const entryKey of patch.u) if (typeof entryKey === 'string' && !UNSAFE_KEYS.has(entryKey)) delete merged[entryKey]
        if (isRecord(patch.p)) for (const [entryKey, entryVal] of Object.entries(patch.p)) if (!UNSAFE_KEYS.has(entryKey)) merged[entryKey] = entryVal
        next[key] = merged
      }
    }
    if (Array.isArray(delta.u)) for (const key of delta.u) if (typeof key === 'string') delete next[key]
    sessions[id] = next
  }
}

const sameValue = (a: unknown, b: unknown): boolean => {
  if (a === b) return typeof a !== 'object' || a === null
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  return JSON.stringify(a) === JSON.stringify(b)
}

export const DEFAULT_PREFS: Prefs = {
  setupCompleted:false,
  hideEmptySystemFolders:true,
  fallbackToChatGPT:true,
  sidebarWidth:DEFAULT_SIDEBAR_WIDTH,
  sidebarAccountsCollapsed:true,
  collapsedCategories: {productivite: true},
  customFolders:[],
  language: 'fr',
  // Saved choices always win. These apply to a new installation, including before setup completes.
  defaultModel: FRESH_DEFAULT_MODEL,
  defaultEffort: FRESH_DEFAULT_EFFORT,
  defaultMode: FRESH_DEFAULT_MODE,
  recentCwds: [],
  autoSwitch: false,
  guardConnectors: true
}
const emptyState = (): State => ({ version: 1, prefsVersion: PREFS_VERSION, accounts: [], sessions: {}, prefs: { ...DEFAULT_PREFS, modules: { ...DEFAULT_MODULES } } })

export function systemLanguage(preferred:readonly string[]):'fr'|'en' {return /^fr(?:[-_]|$)/i.test(preferred[0] ?? '')?'fr':'en'}

export class Store {
  readonly file: string
  readonly journalFile: string
  state: State
  /** No language was ever saved: the app adopts the Mac's language once at launch. */
  languageUnset=true
  /** Bumped by every save or flush: anything derived from the state may be stale once it moves. */
  revision = 0
  private timer: NodeJS.Timeout | null = null
  /** Generation of state.json; journal lines carry it. 0: a snapshot from an earlier version (or none), whose next
   *  write is a full snapshot, since that version would ignore a journal. */
  private generation = 0
  /** What is on disk, as of the last write: each conversation's record object and each top-level section's JSON. */
  private persistedSessions = new Map<string, SessionRecord>()
  private persistedSections = new Map<string, string>()
  /** Each saved account's fields as JSON, in saved order; undefined when the accounts can only be written whole. */
  private persistedAccounts: Map<string, Map<string, string>> | undefined
  /** Fields patched since the last write, even with an unchanged object identity. */
  private dirtyFields = new Map<string, Set<string>>()
  private journalBytes = 0
  private journalNeedsNewline = false
  private compactDueAt = 0
  private compactRetryAt = 0
  private readonly saveDelayMs: number
  private readonly compactBytes: number
  private readonly compactAgeMs: number
  private readonly now: () => number

  constructor(readonly dir: string, options: StoreOptions = {}) {
    mkdirSync(dir, { recursive: true })
    this.file = join(dir, 'state.json')
    this.journalFile = join(dir, STATE_JOURNAL_FILE)
    this.saveDelayMs = options.saveDelayMs ?? SAVE_DELAY_MS
    this.compactBytes = options.compactBytes ?? COMPACT_BYTES
    this.compactAgeMs = options.compactAgeMs ?? COMPACT_AGE_MS
    this.now = options.now ?? Date.now
    this.state = this.load()
    this.compactDueAt = this.now() + this.compactAgeMs
    this.adoptPersisted()
  }

  /** Persist the system language once for a profile that never chose one. Saved choices win. */
  adoptSystemLanguage(preferred:readonly string[]):void {
    if(!this.languageUnset)return
    this.languageUnset=false
    this.patchPrefs({language:systemLanguage(preferred)})
  }

  /** A journal that cannot apply to the snapshot is kept aside, never replayed onto the wrong state nor deleted. */
  private setJournalAside(reason: string): void {
    if (!existsSync(this.journalFile)) return
    try { renameSync(this.journalFile, `${this.journalFile}.${reason}-${Date.now()}`) } catch { /* Left in place: never replayed without a matching snapshot. */ }
  }

  /** Changes journaled after the snapshot, in order. A torn last line (crash mid-write) is skipped. */
  private replayJournal(raw: Record<string, unknown>, generation: number): void {
    let text: string
    try {
      text = readFileSync(this.journalFile, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.setJournalAside('illisible')
      return
    }
    this.journalBytes = Buffer.byteLength(text)
    this.journalNeedsNewline = text.length > 0 && !text.endsWith('\n')
    for (const line of text.split('\n')) {
      if (!line) continue
      let entry: unknown
      try { entry = JSON.parse(line) } catch { continue }
      // Another generation: written before the snapshot now on disk, already part of it.
      if (isRecord(entry) && entry.g === generation) applyStateJournalEntry(raw, entry)
    }
  }

  private load(): State {
    if (!existsSync(this.file)) {
      this.setJournalAside('orphelin')
      return emptyState()
    }
    let raw: Partial<State>
    try {
      raw = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<State>
      if (!isRecord(raw)) throw new Error('not an object')
    } catch {
      // Unreadable: keep it aside rather than overwrite accounts, titles and pins with an empty state.
      renameSync(this.file, `${this.file}.illisible-${Date.now()}`)
      this.setJournalAside('illisible')
      return emptyState()
    }
    const savedGeneration = (raw as { walGeneration?: unknown }).walGeneration
    delete (raw as { walGeneration?: unknown }).walGeneration
    if (typeof savedGeneration === 'number' && Number.isSafeInteger(savedGeneration) && savedGeneration > 0) {
      this.generation = savedGeneration
      this.replayJournal(raw as Record<string, unknown>, savedGeneration)
    } else {
      // Written by an earlier version (this one journals only after its own first snapshot): any journal predates it,
      // e.g. left by a crash before a rollback to that version.
      this.setJournalAside('ancien')
    }
    this.languageUnset=raw.prefs?.language!=='fr' && raw.prefs?.language!=='en'
    const prefs: Prefs = { ...DEFAULT_PREFS, ...(raw.prefs ?? {}) }
    if(raw.prefs?.setupCompleted===undefined && Array.isArray(raw.accounts) && raw.accounts.length)prefs.setupCompleted=true
    const sessions = raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {}
    // Existing completed setups preserve the modules they already used; fresh/incomplete setups keep modules off.
    // Versions up to 0.5.127 also saved the Delivery choice as prefs.deliveryEnabled: it only seeds a missing modules.delivery.
    const savedDelivery=(raw.prefs as {deliveryEnabled?:unknown}|undefined)?.deliveryEnabled
    const legacyDelivery=savedDelivery===undefined?prefs.setupCompleted===true:savedDelivery===true
    const legacyModules={
      delivery:legacyDelivery,
      githubBridge:existsSync(join(this.dir,'github-bridges.json')),
      testWallet:existsSync(join(this.dir,'test-wallet.vault.json')),
      jarvis:raw.prefs?.jarvis!==undefined,
      design:prefs.setupCompleted===true,
      apexChats:Object.values(sessions).some(rec=>!!rec && !rec.deleted && !!rec.apexChat)
    }
    prefs.modules=sanitizeModules(raw.prefs?.modules,legacyModules)
    delete (prefs as {deliveryEnabled?:unknown}).deliveryEnabled
    if(raw.prefs?.hideEmptySystemFolders===undefined && Array.isArray(raw.accounts) && raw.accounts.length)prefs.hideEmptySystemFolders=false
    prefs.customFolders=savedConversationFolders(prefs.customFolders)
    prefs.collapsedCategories = {...DEFAULT_PREFS.collapsedCategories, ...sanitizeCollapsedCategories(prefs.collapsedCategories,prefs.customFolders)}
    prefs.conversationOrders=sanitizeConversationOrders(prefs.conversationOrders,prefs.customFolders)
    prefs.sidebarWidth=storedSidebarWidth(prefs.sidebarWidth)
    prefs.sidebarShortcuts=storedSidebarShortcuts(prefs.sidebarShortcuts)
    if(typeof prefs.pinnedCollapsed!=='boolean')delete prefs.pinnedCollapsed
    if(typeof prefs.sidebarAccountsCollapsed!=='boolean')prefs.sidebarAccountsCollapsed=true
    prefs.expandedOrganizers=sanitizeExpandedOrganizers(prefs.expandedOrganizers)
    prefs.collapsedOrganizers=sanitizeExpandedOrganizers(prefs.collapsedOrganizers)
    prefs.expandedOrganizers=prefs.expandedOrganizers.filter(id=>!prefs.collapsedOrganizers!.includes(id))
    if(typeof prefs.fallbackToChatGPT!=='boolean') prefs.fallbackToChatGPT=false
    const fullQuotaUntil=sanitizeFullQuotaUntil(prefs.fullQuotaUntil,this.now())
    if(fullQuotaUntil!==undefined)prefs.fullQuotaUntil=fullQuotaUntil
    else delete prefs.fullQuotaUntil
    if(prefs.notifications!=='all')delete prefs.notifications
    if(prefs.jarvis!==undefined) prefs.jarvis=sanitizeJarvisPrefs(prefs.jarvis)
    if ((raw.prefsVersion ?? 1) < 2) {
      prefs.defaultModel = DEFAULT_MODEL
      prefs.defaultEffort = DEFAULT_EFFORT
      prefs.defaultMode = DEFAULT_MODE
    }
    if ((raw.prefsVersion ?? 1) < 3 && prefs.defaultModel === 'claude-opus-5-5') {
      prefs.defaultModel = DEFAULT_MODEL
    }
    const projects=savedProjects(raw.projects)
    for (const rec of Object.values(sessions)) {
      if(rec) {
        if (!isConversationFolder(rec.categoryOverride,prefs.customFolders)) delete rec.categoryOverride
        if (rec.fastMode!==true && rec.fastMode!==false) delete rec.fastMode
        if (rec.accountRouting!=='auto' && rec.accountRouting!=='manual') delete rec.accountRouting
        const outgoing=savedOutgoingMessages(rec.outgoingMessages)
        if(outgoing.length && !rec.deleted && rec.provider!=='antigravity' && !isGrokProvider(rec.provider))rec.outgoingMessages=outgoing;else delete rec.outgoingMessages
        if(rec.workerStarts!==undefined)rec.workerStarts=savedWorkerStarts(rec.workerStarts)
        if(rec.conversationMessages!==undefined)rec.conversationMessages=savedConversationMessages(rec.conversationMessages)
        if(rec.deleteRequests!==undefined)rec.deleteRequests=savedDeleteReceipts(rec.deleteRequests)
        if(rec.conversationConfigs!==undefined)rec.conversationConfigs=savedConversationConfigs(rec.conversationConfigs)
        if(typeof rec.projectId!=='string' || !projects.some(project=>project.id===rec.projectId)){delete rec.projectId;delete rec.projectMemory}
        else rec.projectMemory=savedProjectMemory(rec.projectMemory)
        const coordinated=mergeCoordinatedPullRequests(Array.isArray(rec.coordinatedPullRequests)?rec.coordinatedPullRequests:[])
        if(coordinated.length) rec.coordinatedPullRequests=coordinated;else {delete rec.coordinatedPullRequests;delete rec.coordinatedAt}
        if(rec.coordinatedAt!==undefined && !Number.isFinite(rec.coordinatedAt)) delete rec.coordinatedAt
        if(typeof rec.coordinatorId!=='string' || !rec.coordinatorId || rec.coordinatorId.length>256) delete rec.coordinatorId
        if(rec.coordinatorDetached!==true)delete rec.coordinatorDetached
        const dismissed=Array.isArray(rec.coordinatorDismissed)?rec.coordinatorDismissed.filter(id=>typeof id==='string' && !!id && id.length<=256).slice(-20):[]
        if(dismissed.length) rec.coordinatorDismissed=dismissed;else delete rec.coordinatorDismissed
        const relaunch=rec.deleted?undefined:savedLaunchRelaunchConfig(rec.launchRelaunch)
        if(relaunch) rec.launchRelaunch=relaunch;else delete rec.launchRelaunch
      }
    }
    const accounts=Array.isArray(raw.accounts) ? raw.accounts.map((a) => {
      if(a.provider==='antigravity' && Array.isArray(a.models)) {
        const models=a.models.filter(model=>typeof model?.value==='string')
        return {...a,models,defaultModel:defaultGeminiModel(models,a.defaultModel) ?? a.defaultModel,loginPending:false}
      }
      const balance=a.apiBalance
      // Releases through0.5.32 stored the gross credit total in availableUsd. Migrate exactly once.
      return {...a,loginPending:false,...(a.provider==='abliteration' && balance && balance.totalCreditsUsd===undefined?{apiBalance:Number.isFinite(balance.updatedAt)?abliterationBalance({data:{total_credits:balance.availableUsd,total_usage:balance.usageUsd}},balance.updatedAt):undefined}:{})}
    }) : []
    const apiSpending=savedApiSpending(raw.apiSpending) ?? initialApiSpending(accounts,sessions)
    return {
      version: 1,
      prefsVersion: PREFS_VERSION,
      accounts,
      apiSpending,
      sessions,
      recovery:recoveryRecords(raw.recovery),
      recoveryAfterUpdate:recoveryAfterUpdate(raw.recoveryAfterUpdate),
      quotaResumes:savedQuotaResumes(raw.quotaResumes),
      limitPauses:savedLimitPauses(raw.limitPauses),
      launchRelaunch:savedLaunchRelaunchOutcomes(raw.launchRelaunch),
      projects,
      prefs
    }
  }

  /** Debounced: everything changed within the window is written once, as one small journal line. */
  save(): void {
    this.revision++
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      try { this.commit() } catch { /* Kept in memory: written with the next change, a flush or on quit. */ }
    }, this.saveDelayMs)
  }

  /** Written before returning (journal line, or a full snapshot the first time): throws when it could not be. */
  flush(): void {
    this.revision++
    this.cancelTimer()
    this.commit()
  }

  /** On quit: one complete snapshot and an empty journal, so even a previous version reads every change. */
  close(): void {
    this.cancelTimer()
    try { this.compact() } catch { this.commit() }
  }

  private cancelTimer(): void {
    if (!this.timer) return
    clearTimeout(this.timer)
    this.timer = null
  }

  private commit(): void {
    // A snapshot from an earlier version (or none yet): that version would ignore a journal, so write it whole once.
    if (!this.generation) return this.compact()
    const delta = this.delta()
    if (delta.line) {
      const text = (this.journalNeedsNewline ? '\n' : '') + delta.line + '\n'
      appendFileSync(this.journalFile, text, { mode: 0o600 })
      this.journalNeedsNewline = false
      this.journalBytes += Buffer.byteLength(text)
    }
    delta.adopt()
    const now = this.now()
    if (this.journalBytes > 0 && (this.journalBytes >= this.compactBytes || now >= this.compactDueAt) && now >= this.compactRetryAt) {
      // The journal already holds every change: a failed rewrite loses nothing and is retried later.
      try { this.compact() } catch { this.compactRetryAt = now + COMPACT_RETRY_MS }
    }
  }

  /** Full snapshot of the next generation, then an empty journal. Lines of the previous generation are ignored. */
  private compact(): void {
    this.cancelTimer()
    const generation = this.generation + 1
    // Compact JSON: about a quarter smaller and faster to write than indented JSON; every reader parses it.
    writeFileAtomic(this.file, JSON.stringify({ ...this.state, walGeneration: generation }))
    this.generation = generation
    this.adoptPersisted()
    this.compactDueAt = this.now() + this.compactAgeMs
    this.compactRetryAt = 0
    this.journalBytes = 0
    this.journalNeedsNewline = false
    try { rmSync(this.journalFile, { force: true }) } catch { /* Its lines carry the previous generation: skipped on load. */ }
  }

  private sections(): Map<string, string> {
    const sections = new Map<string, string>()
    for (const [key, value] of Object.entries(this.state)) if (key !== 'sessions' && value !== undefined) sections.set(key, JSON.stringify(value))
    return sections
  }

  private adoptPersisted(): void {
    this.persistedSessions = new Map(Object.entries(this.state.sessions))
    this.persistedSections = this.sections()
    this.persistedAccounts = this.accountFields()
    this.dirtyFields.clear()
  }

  /** Each account's fields as JSON, by id in list order; undefined when an id is missing, repeated or unsafe. */
  private accountFields(): Map<string, Map<string, string>> | undefined {
    if (!Array.isArray(this.state.accounts)) return undefined
    const accounts = new Map<string, Map<string, string>>()
    for (const account of this.state.accounts as unknown[]) {
      if (!isRecord(account) || typeof account.id !== 'string' || UNSAFE_KEYS.has(account.id) || accounts.has(account.id)) return undefined
      const fields = new Map<string, string>()
      for (const [key, value] of Object.entries(account)) if (value !== undefined) fields.set(key, JSON.stringify(value))
      accounts.set(account.id, fields)
    }
    return accounts
  }

  /** The changed fields of each account, when the saved list has the same accounts in the same order. */
  private accountDelta(before: Map<string, Map<string, string>> | undefined, after: Map<string, Map<string, string>> | undefined): string | undefined {
    if (!before || !after || before.size !== after.size) return undefined
    const ids = [...after.keys()]
    if ([...before.keys()].some((id, index) => id !== ids[index])) return undefined
    const parts: string[] = []
    for (const [id, fields] of after) {
      const previous = before.get(id)!, set: string[] = [], unset: string[] = []
      for (const [key, json] of fields) if (previous.get(key) !== json) set.push(`${JSON.stringify(key)}:${json}`)
      for (const key of previous.keys()) if (!fields.has(key)) unset.push(key)
      if (set.length || unset.length) parts.push(`${JSON.stringify(id)}:{"p":{${set.join(',')}}${unset.length ? `,"u":${JSON.stringify(unset)}` : ''}}`)
    }
    return `{${parts.join(',')}}`
  }

  /** What changed since the last write, as one journal line; adopt() records it as written. */
  private delta(): { line?: string; adopt: () => void } {
    const sections = this.sections(), changedSections: string[] = []
    // An account poll changes a few fields of one account: write those, not every account's models and settings.
    const accountsChanged = sections.get('accounts') !== this.persistedSections.get('accounts')
    const accounts = accountsChanged ? this.accountFields() : this.persistedAccounts
    const accountPatch = accountsChanged && sections.has('accounts') ? this.accountDelta(this.persistedAccounts, accounts) : undefined
    for (const [key, json] of sections) {
      if (this.persistedSections.get(key) === json || (key === 'accounts' && accountPatch !== undefined)) continue
      changedSections.push(`${JSON.stringify(key)}:${json}`)
    }
    const removedSections = [...this.persistedSections.keys()].filter(key => !sections.has(key))
    const current = this.state.sessions, changed: string[] = [], seen: [string, SessionRecord | undefined][] = []
    for (const id of Object.keys(current)) {
      const rec = current[id], before = this.persistedSessions.get(id), patched = this.dirtyFields.get(id)
      if (rec === before && !patched) continue
      seen.push([id, rec])
      if (!before || !isRecord(rec)) { changed.push(`${JSON.stringify(id)}:${JSON.stringify({ r: rec })}`); continue }
      const fields = new Set<string>(patched)
      if (rec !== before) {
        for (const key of Object.keys(rec)) if (rec[key as keyof SessionRecord] !== before[key as keyof SessionRecord]) fields.add(key)
        for (const key of Object.keys(before)) if (!Object.hasOwn(rec, key)) fields.add(key)
      }
      const set: Record<string, unknown> = {}, unset: string[] = [], maps: Record<string, MapPatch> = {}
      for (const key of fields) {
        const value = rec[key as keyof SessionRecord], previous = before[key as keyof SessionRecord]
        if (value === undefined) { if (previous !== undefined) unset.push(key) }
        else if (SESSION_MAP_FIELDS.has(key) && isRecord(value) && isRecord(previous) && value !== previous) {
          const entries = Object.entries(value)
          const prevKeys = Object.keys(previous)
          if (!entries.length) {
            if (prevKeys.length) set[key] = {}
            continue
          }
          // Preserve object key order (used by oldest-entry trimming and latest-plan lookup): a map patch keeps
          // existing keys in place and appends new keys at the end, so fall back to whole-map replace if order changed.
          let pi = 0, sawNew = false, orderPreserved = true
          for (const [entryKey] of entries) {
            if (!Object.hasOwn(previous, entryKey)) { sawNew = true; continue }
            if (sawNew) { orderPreserved = false; break }
            while (pi < prevKeys.length && !Object.hasOwn(value, prevKeys[pi])) pi++
            if (prevKeys[pi] !== entryKey) { orderPreserved = false; break }
            pi++
          }
          if (!orderPreserved) { set[key] = value; continue }
          const added: Record<string, unknown> = {}, removed: string[] = []
          for (const [entryKey, entryVal] of entries) {
            if (UNSAFE_KEYS.has(entryKey)) continue
            const prevVal = Object.hasOwn(previous, entryKey) ? previous[entryKey] : undefined
            if (entryVal === undefined) { if (prevVal !== undefined) removed.push(entryKey) }
            else if (entryVal !== prevVal && !sameValue(entryVal, prevVal)) added[entryKey] = entryVal
          }
          for (const entryKey of prevKeys) {
            if (!UNSAFE_KEYS.has(entryKey) && !Object.hasOwn(value, entryKey)) removed.push(entryKey)
          }
          const hasAdded = Object.keys(added).length > 0
          if (hasAdded || removed.length) {
            maps[key] = hasAdded && removed.length ? { p: added, u: removed } : removed.length ? { u: removed } : { p: added }
          }
        }
        else if (!sameValue(value, previous)) set[key] = value
      }
      const hasSet = Object.keys(set).length > 0, hasMaps = Object.keys(maps).length > 0
      if (hasSet || hasMaps || unset.length) {
        const payload: JournalDelta = {}
        if (hasSet) payload.p = set
        if (hasMaps) payload.m = maps
        if (unset.length) payload.u = unset
        changed.push(`${JSON.stringify(id)}:${JSON.stringify(payload)}`)
      }
    }
    for (const id of this.persistedSessions.keys()) if (!Object.hasOwn(current, id)) { changed.push(`${JSON.stringify(id)}:{"d":1}`); seen.push([id, undefined]) }
    const adopt = () => {
      this.persistedSections = sections
      this.persistedAccounts = accounts
      for (const [id, rec] of seen) if (rec) this.persistedSessions.set(id, rec); else this.persistedSessions.delete(id)
      this.dirtyFields.clear()
    }
    if (!changedSections.length && !removedSections.length && !changed.length && (accountPatch === undefined || accountPatch === '{}')) return { adopt }
    const parts = [`"g":${this.generation}`]
    if (changedSections.length) parts.push(`"c":{${changedSections.join(',')}}`)
    if (removedSections.length) parts.push(`"cu":${JSON.stringify(removedSections)}`)
    if (accountPatch !== undefined && accountPatch !== '{}') parts.push(`"a":${accountPatch}`)
    if (changed.length) parts.push(`"s":{${changed.join(',')}}`)
    return { line: `{${parts.join(',')}}`, adopt }
  }

  session(id: string): SessionRecord {
    return this.state.sessions[id] ?? {}
  }

  patchSession(id: string, patch: SessionRecord): SessionRecord {
    const { categoryOverride, ...rest } = patch
    const before=this.session(id),category=categoryPatch(categoryOverride,this.state.prefs.customFolders)
    const reordered=('categoryOverride' in category && category.categoryOverride!==before.categoryOverride) || ('coordinatorId' in patch && patch.coordinatorId!==before.coordinatorId) || (patch.pinned!==undefined && patch.pinned!==(before.pinned ?? false)) || (patch.archived!==undefined && patch.archived!==(before.archived ?? false)) || (patch.deleted===true && !before.deleted)
    if(reordered) {
      const orders={...this.state.prefs.conversationOrders}
      for(const key of Object.keys(orders) as (keyof typeof orders)[]) {
        const ids=orders[key]!.filter(candidate=>candidate!==id)
        if(ids.length) orders[key]=ids;else delete orders[key]
      }
      this.state.prefs={...this.state.prefs,conversationOrders:orders}
    }
    const next = { ...this.session(id), ...rest, ...category }
    if (next.categoryOverride === null) delete next.categoryOverride
    for (const k of Object.keys(next) as (keyof SessionRecord)[]) if (next[k] === undefined) delete next[k]
    const existing = this.state.sessions[id]
    const fields = Object.keys({ ...rest, ...category }) as (keyof SessionRecord)[]
    // Polls re-send the same values: nothing to write, no timer, the record keeps its identity.
    if (existing && !reordered && fields.every(key => next[key] === existing[key] && (typeof next[key] !== 'object' || next[key] === null))) return existing
    let patched = this.dirtyFields.get(id)
    if (!patched) this.dirtyFields.set(id, patched = new Set())
    for (const key of fields) patched.add(key)
    this.state.sessions[id] = next
    this.save()
    return next
  }

  stageOutgoingMessage(id:string,item:Extract<Item,{kind:'user'}>):void {
    const before=this.state.sessions[id]
    if(!before || before.deleted)throw new Error('Conversation introuvable.')
    const pending=before.outgoingMessages ?? []
    if(pending.length>=MAX_PENDING_SENDS)throw new Error('Vérifie les envois non confirmés avant d’en ajouter d’autres.')
    this.state.sessions[id]={...before,lastActivityAt:Math.max(before.lastActivityAt ?? 0,item.timestamp ?? 0),outgoingMessages:[...pending,item]}
    try{this.flush()}catch{this.state.sessions[id]=before;throw new Error('Envoi non effectué : impossible de conserver le message sur ce Mac.')}
  }
  confirmOutgoingMessages(id:string,ids:ReadonlySet<string>):void {
    const pending=this.session(id).outgoingMessages
    if(!pending?.some(item=>ids.has(item.id)))return
    const kept=pending.filter(item=>!ids.has(item.id))
    this.patchSession(id,{outgoingMessages:kept.length?kept:undefined})
  }

  recordTokenUsage(id: string, promptId: string, usage: TokenUsage,apiContext?:{accountId:string;model?:string;at?:number}): void {
    const session=this.session(id)
    const apiProv=apiContext?this.account(apiContext.accountId)?.provider:undefined
    if(apiContext && (apiProv==='abliteration' || apiProv==='grok-api')) {
      this.state.apiSpending??=initialApiSpending(this.state.accounts,this.state.sessions)
      const entries={...session.apiSpendByPrompt},before=entries[promptId]
      const entry=apiSpendEntry(apiContext.accountId,before?.at ?? apiContext.at ?? Date.now(),usage,apiContext.model,apiProv==='grok-api'?'xai':'abliteration')
      replaceApiSpend(this.state.apiSpending,before,entry);entries[promptId]=entry
      for(const key of Object.keys(entries).slice(0,-512))delete entries[key]
      this.patchSession(id,{apiSpendByPrompt:entries})
    }
    const next = {...this.session(id).tokenUsageByPrompt, [promptId]: usage}
    for (const key of Object.keys(next).slice(0, -512)) delete next[key]
    this.patchSession(id, {tokenUsageByPrompt: next})
  }

  recordPlan(id:string,promptId:string,steps:PlanStep[]):void {
    const parsed=planSteps(steps)
    if(!parsed) return
    const plans={...this.session(id).plansByPrompt,[promptId]:parsed}
    for(const key of Object.keys(plans).slice(0,-128)) delete plans[key]
    this.patchSession(id,{plansByPrompt:plans})
  }

  /** Additive and idempotent. The first declaration time keeps an existing group's placement stable. */
  declareCoordination(id:string,urls:readonly string[]):string[] {
    const rec=this.session(id)
    if(rec.deleted) throw new Error('Conversation supprimée.')
    const pullRequests=mergeCoordinatedPullRequests(rec.coordinatedPullRequests,urls)
    if(pullRequests.length && (pullRequests.length!==rec.coordinatedPullRequests?.length || pullRequests.some((url,index)=>url!==rec.coordinatedPullRequests![index]) || !rec.coordinatedAt)) this.patchSession(id,{coordinatedPullRequests:pullRequests,coordinatedAt:rec.coordinatedAt ?? Date.now()})
    return pullRequests
  }
  /** `null` keeps the conversation top-level; only a later explicit add can group it again. */
  setCoordinator(id:string,organizerId:string|null,current?:string):void {
    const rec=this.session(id)
    const previous=current ?? rec.coordinatorId
    const dismissed=previous && previous!==organizerId?[...(rec.coordinatorDismissed ?? []).filter(candidate=>candidate!==previous),previous].slice(-20):rec.coordinatorDismissed
    const kept=organizerId?dismissed?.filter(candidate=>candidate!==organizerId):dismissed
    this.patchSession(id,{coordinatorId:organizerId ?? undefined,coordinatorDetached:organizerId?undefined:true,coordinatorDismissed:kept?.length?kept:undefined})
  }

  setUnread(id:string,unread:boolean):boolean {
    if(typeof id!=='string' || !id || id.length>256 || typeof unread!=='boolean' || this.session(id).deleted) throw new Error('État de lecture invalide.')
    if((this.session(id).unread===true)===unread) return false
    this.patchSession(id,{unread})
    return true
  }

  /** A name chosen by the user or once by the agent. A provisional title (`autoTitlePending`) is not a name yet. */
  isNamed(id: string): boolean {
    const rec = this.state.sessions[id]
    return !!rec?.title || (!!rec?.autoTitle && rec.autoTitlePending !== true)
  }

  /** Names a conversation once: later suggestions never replace that name. `provisional` leaves the naming to the agent. */
  suggestTitle(id: string, value: unknown, provisional = false): {title?: string; changed: boolean} {
    const rec = this.state.sessions[id]
    if (!rec?.createdInRelais || rec.deleted || this.isNamed(id)) return {title: rec?.title ?? rec?.autoTitle, changed: false}
    const title = automaticTitle(value)
    if (rec.autoTitle === title && provisional) return {title, changed: false}
    this.patchSession(id, {autoTitle: title, autoTitlePending: provisional})
    return {title, changed: true}
  }

  renameTitle(id: string, value: unknown): {title: string; changed: boolean} {
    const rec = this.state.sessions[id]
    if (rec?.deleted) throw new Error('Conversation introuvable')
    const title = automaticTitle(value)
    if (rec?.title === title && rec.autoTitlePending !== true) return {title, changed: false}
    this.patchSession(id, {title, autoTitlePending: false})
    return {title, changed: true}
  }

  account(id: string | null | undefined): Account | undefined {
    return id ? this.state.accounts.find((a) => a.id === id) : undefined
  }

  patchAccount(id: string, patch: Partial<Account>): Account | undefined {
    const i = this.state.accounts.findIndex((a) => a.id === id)
    if (i < 0) return undefined
    const existing = this.state.accounts[i]
    const next = { ...existing }
    let changed = false
    for (const [key, value] of Object.entries(patch) as [keyof Account, Account[keyof Account]][]) {
      const before = existing[key]
      if (value === undefined) {
        if (!Object.hasOwn(existing, key) || before === undefined) continue
        delete next[key]
        changed = true
        continue
      }
      if (value === before || (typeof value === 'object' && typeof before === 'object' && value !== null && before !== null && JSON.stringify(value) === JSON.stringify(before))) continue
      ;(next as Record<string, unknown>)[key] = value
      changed = true
    }
    if (!changed) return existing
    this.state.accounts[i] = next
    this.save()
    return next
  }

  /** Move against the latest account list, preserving concurrent usage/auth updates and new accounts. */
  moveAccount(id: string, targetId: string, placement: 'before' | 'after'): void {
    if (placement !== 'before' && placement !== 'after') throw new Error('Position de compte invalide')
    const accounts = this.state.accounts
    const source = accounts.findIndex((a) => a.id === id)
    if (source < 0 || !accounts.some((a) => a.id === targetId)) throw new Error('Ce compte n’est plus dans la liste')
    if (id === targetId) return
    const next = accounts.slice()
    const [account] = next.splice(source, 1)
    const target = next.findIndex((a) => a.id === targetId)
    next.splice(target + (placement === 'after' ? 1 : 0), 0, account)
    this.state.accounts = next
    this.save()
  }

  moveConversation(id:string,targetId:string,placement:DropPlacement,sessions:SessionSummary[]):void {
    const orders=moveConversationOrder(sessions,this.state.prefs.conversationOrders ?? {},id,targetId,placement,this.state.prefs.customFolders)
    this.state.prefs={...this.state.prefs,conversationOrders:orders}
    this.save()
  }
  resetConversationOrder(category:ConversationFolderId,archived:boolean):void {
    if(!isConversationFolder(category,this.state.prefs.customFolders) || typeof archived!=='boolean') throw new Error('Dossier invalide.')
    const orders={...this.state.prefs.conversationOrders}
    delete orders[conversationOrderKey(category,archived)]
    this.state.prefs={...this.state.prefs,conversationOrders:orders};this.save()
  }

  patchPrefs(patch: Partial<Prefs>): Prefs {
    const { collapsedCategories, conversationOrders, sidebarWidth,expandedOrganizers,collapsedOrganizers,customFolders,modules, ...rest } = patch
    if(customFolders!==undefined)throw Error('Utilise les actions de création, renommage ou suppression de dossier.')
    const closed=collapsedOrganizers===undefined?this.state.prefs.collapsedOrganizers:sanitizeExpandedOrganizers(collapsedOrganizers)
    const currentModules=sanitizeModules(this.state.prefs.modules)
    const nextPrefs: Prefs = { ...this.state.prefs, ...rest,
      modules:modules===undefined?currentModules:sanitizeModules(modules,currentModules),
      collapsedOrganizers:closed,
      expandedOrganizers:(expandedOrganizers===undefined?this.state.prefs.expandedOrganizers:sanitizeExpandedOrganizers(expandedOrganizers))?.filter(id=>!closed?.includes(id)),
      collapsedCategories: { ...sanitizeCollapsedCategories(this.state.prefs.collapsedCategories,this.state.prefs.customFolders), ...sanitizeCollapsedCategories(collapsedCategories,this.state.prefs.customFolders) },
      conversationOrders:conversationOrders===undefined?this.state.prefs.conversationOrders:sanitizeConversationOrders(conversationOrders,this.state.prefs.customFolders),
      sidebarWidth:sidebarWidth===undefined?this.state.prefs.sidebarWidth:storedSidebarWidth(sidebarWidth) }
    const fullQuotaUntil=sanitizeFullQuotaUntil(nextPrefs.fullQuotaUntil,this.now())
    if(fullQuotaUntil!==undefined)nextPrefs.fullQuotaUntil=fullQuotaUntil
    else delete nextPrefs.fullQuotaUntil
    this.state.prefs = nextPrefs
    this.save()
    return this.state.prefs
  }

  private folderName(value:unknown,except?:string):string {
    const name=conversationFolderName(value),key=folderNameKey(name)
    if(conversationFolders(this.state.prefs.customFolders).some(folder=>folder.id!==except && folderNameKey(folder.name)===key))throw Error('Un dossier porte déjà ce nom.')
    return name
  }
  createFolder(value:unknown):ConversationFolder {
    const folders=this.state.prefs.customFolders ?? []
    if(folders.length>=50)throw Error('La limite de 50 dossiers personnalisés est atteinte.')
    const folder:ConversationFolder={id:`folder:${randomUUID()}`,name:this.folderName(value)}
    this.state.prefs={...this.state.prefs,customFolders:[...folders,folder],collapsedCategories:{...this.state.prefs.collapsedCategories,[folder.id]:false}}
    this.flush();return folder
  }
  renameFolder(id:unknown,value:unknown):ConversationFolder {
    const folders=this.state.prefs.customFolders ?? []
    if(!isCustomFolderId(id) || !folders.some(folder=>folder.id===id))throw Error('Dossier personnalisé introuvable.')
    const folder={id,name:this.folderName(value,id)}
    this.state.prefs={...this.state.prefs,customFolders:folders.map(previous=>previous.id===id?folder:previous)}
    this.flush();return folder
  }
  removeFolder(id:unknown):void {
    const folders=this.state.prefs.customFolders ?? []
    if(!isCustomFolderId(id) || !folders.some(folder=>folder.id===id))throw Error('Dossier personnalisé introuvable.')
    // Removing navigation metadata never deletes, stops or moves the native conversations/files.
    for(const [sessionId,rec] of Object.entries(this.state.sessions))if(rec.categoryOverride===id)this.patchSession(sessionId,{categoryOverride:null})
    const collapsedCategories={...this.state.prefs.collapsedCategories},conversationOrders={...this.state.prefs.conversationOrders}
    delete collapsedCategories[id];delete conversationOrders[conversationOrderKey(id,false)];delete conversationOrders[conversationOrderKey(id,true)]
    this.state.prefs={...this.state.prefs,customFolders:folders.filter(folder=>folder.id!==id),collapsedCategories,conversationOrders}
    this.flush()
  }

  setOrganizerExpanded(id:string,expanded:boolean,manual=true):Prefs {
    if(typeof id!=='string' || !id || id.length>256 || typeof expanded!=='boolean')throw new Error('Groupe de conversations invalide.')
    this.state.prefs={...this.state.prefs,...organizerDisclosure(this.state.prefs,id,expanded,manual)}
    this.save()
    return this.state.prefs
  }

  rememberCwd(cwd: string): void {
    const recent = [cwd, ...this.state.prefs.recentCwds.filter((c) => c !== cwd)].slice(0, 12)
    this.patchPrefs({ lastCwd: cwd, recentCwds: recent })
  }
}
