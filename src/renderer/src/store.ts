// Window state: one small store, fed by the main process' events.

import { useSyncExternalStore } from 'react'
import { accountModel, accountMode, defaultAccountMode, modelEffort } from '../../shared/accountModels'
import { conversationActivity } from '../../shared/activity'
import type { ApexChatTarget } from '../../shared/apexChats'
import { applyCatalogChanges } from '../../shared/catalogChanges'
import { categoryPatch, conversationFolder, isConversationFolder, newConversationCategory, type ConversationFolderId } from '../../shared/categories'
import type { CodeTarget } from '../../shared/codeReader'
import { conversationLinkId, REVEAL_MAIN_CONVERSATION } from '../../shared/conversationLinks'
import type { JarvisPlace } from '../../shared/jarvisOrders'
import { searchItemMatches, type ConversationSearchHit } from '../../shared/conversationSearch'
import { coordinationTree, organizerDisclosure } from '../../shared/coordination'
import { fastModeAvailable } from '../../shared/fastMode'
import type { MessageFile } from '../../shared/fileAttachments'
import { EMPTY_GITHUB_BRIDGE_SNAPSHOT, type GitHubBridgeSnapshot } from '../../shared/githubBridge'
import { DEFAULT_HISTORY_ITEMS, MAX_HISTORY_ITEMS, type ConversationOpenOptions } from '../../shared/history'
import { listeningLocalServers, localServerPreviewUrl, localServerTabMatches } from '../../shared/localServers'
import { isModuleEnabled, withModuleEnabled, type PrefModuleId } from '../../shared/modules'
import type { LoadSettings, LoadView } from '../../shared/loadManager'
import type { VaultRequest } from '../../shared/passwordVault'
import type { ApexProject } from '../../shared/projects'
import { activeAccountCounts, FULL_QUOTA_MAX_MS, isFullQuotaActive, routeProviderAccount, supportsAutoRouting } from '../../shared/quota'
import { RECENT_CONVERSATION_DWELL_MS, recentConversationIds, rememberRecentConversation } from '../../shared/recentConversations'
import type { RecoveryView } from '../../shared/recovery'
import { EMPTY_ROUTINES, type RoutinesView } from '../../shared/localRoutines'
import {
  DEFAULT_EFFORT, DEFAULT_MODE, DEFAULT_MODEL, isApiAccount, providerOf,
  type Account, type AccountRouting, type BackgroundWorkState, type BrowserState, type Effort,
  type ImageAttachment, type InterruptScope, type Item, type PermissionDecision, type PermissionMode,
  type Prefs, type RelaisEvent, type SessionPatch, type SessionStatus, type SessionSummary, type TestWalletInfo
} from '../../shared/types'
import type { UpdateView } from '../../shared/updates'
import { restoredNewDraft, saveNewDraft } from './composerDrafts'
import { ConversationLoads, applyConversationEvent, deferQueuedAcceptance, emptyConversation, mergeConversationSnapshot, type ConversationView } from './conversationState'
import { clearSentImagePreviews, rememberSentImagePreviews } from './sentImagePreviews'

export interface NewDraft {
  projectId?: string; fastMode?: boolean; categoryOverride?: ConversationFolderId
  cwd: string | null; accountId: string | null; accountRouting?: AccountRouting
  model: string; effort: Effort; permissionMode: PermissionMode
}
export type SettingsTab = 'accounts' | 'vault' | 'general' | 'modules' | 'safety' | 'about'

export interface AppState {
  apexChatId?: string
  searchJump?: ConversationSearchHit & { ticket: number; pending: boolean; resolvedId?: string; missing?: boolean }
  activityOpen: boolean; setupOpen: boolean
  backgrounds: Record<string, BackgroundWorkState>; stopping: Record<string, InterruptScope>
  projects: ApexProject[]; workspace: 'conversations' | 'projects'; activeProjectId: string | null; projectHome: boolean
  routines: RoutinesView
  loadManager: LoadView | null
  recovery: RecoveryView; updates: UpdateView | null; githubBridge: GitHubBridgeSnapshot
  booted: boolean; bootError: string | null; accounts: Account[]; prefs: Prefs; sessions: SessionSummary[]
  claudeVersion: string | null; dataDir: string; commonRulesPath: string
  testWallet?: TestWalletInfo; testWalletError?: string
  vaultCount: number; vaultRevision: number; vaultRequests: VaultRequest[]
  activeId: string | null
  sendingItems: Record<string, Extract<Item, { kind: 'user' }>[]>
  convs: Record<string, ConversationView>; statuses: Record<string, SessionStatus>
  unread: Record<string, boolean>; attentionErrors: Record<string, boolean>
  showArchived: boolean; accountsOpen: boolean; settingsTab: SettingsTab; settingsFocusId?: string
  designPaletteOpen: boolean; search: string
  /** Conversations opened on this Mac, most recent first. */
  recentConversations: string[]
  toast: { text: string; tone: 'info' | 'error' } | null
  newDraft: NewDraft
  /** Folder of a new conversation without a project; never the last folder another conversation used. */
  defaultCwd: string | null; draftError: string | null
  codeTarget?: CodeTarget; browserBeforeCode?: boolean; browserOpen: boolean
  browserOpenBySession: Record<string, boolean>; browsers: Record<string, BrowserState>
}

const RECENT_CONVERSATIONS_KEY = 'apex.sidebar.recent'
const storedValue = <T,>(key: string, parse: (value: unknown) => T): T => {
  try { const raw = globalThis.localStorage?.getItem(key); return parse(raw == null ? undefined : JSON.parse(raw)) } catch { return parse(undefined) }
}
const storeValue = (key: string, value: unknown): void => {
  try { globalThis.localStorage?.setItem(key, JSON.stringify(value)) } catch { /* Kept for this window only. */ }
}
const omitKey = <T,>(record: Record<string, T>, key: string): Record<string, T> => { const n = { ...record }; delete n[key]; return n }
const sameKeys = (a: object, b: object): boolean => { const keys = Object.keys(a); return keys.length === Object.keys(b).length && keys.every(k => k in b) }
const sameEntries = <T,>(a: Record<string, T>, b: Record<string, T>): boolean => {
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every(k => k in b && Object.is(a[k], b[k]))
}
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const swallow = (task: Promise<unknown>): Promise<void> => task.then(() => undefined, () => undefined)
const accountById = (accounts: Account[], id: string | null | undefined) => accounts.find(a => a.id === id)

let state: AppState = {
  activityOpen: false, setupOpen: false, backgrounds: {}, stopping: {},
  projects: [], workspace: 'conversations', activeProjectId: null, projectHome: false,
  routines: EMPTY_ROUTINES,
  loadManager: null,
  recovery: { conversations: [], resuming: false }, updates: null, githubBridge: EMPTY_GITHUB_BRIDGE_SNAPSHOT,
  booted: false, bootError: null, accounts: [],
  prefs: { defaultModel: DEFAULT_MODEL, defaultEffort: DEFAULT_EFFORT, defaultMode: DEFAULT_MODE, recentCwds: [], autoSwitch: false, guardConnectors: true },
  sessions: [], claudeVersion: null, dataDir: '', commonRulesPath: '', activeId: null, vaultCount: 0, vaultRevision: 0, vaultRequests: [],
  convs: {}, sendingItems: {}, statuses: {}, unread: {}, attentionErrors: {},
  showArchived: false, accountsOpen: false, settingsTab: 'accounts', designPaletteOpen: false, search: '',
  recentConversations: storedValue(RECENT_CONVERSATIONS_KEY, recentConversationIds),
  toast: null,
  newDraft: { cwd: null, accountId: null, model: DEFAULT_MODEL, effort: DEFAULT_EFFORT, permissionMode: DEFAULT_MODE },
  defaultCwd: null, draftError: null, browserOpen: false, browserOpenBySession: {}, browsers: {}
}

const listeners = new Set<() => void>()
/**
 * Nobody can see a hidden page (window covered, minimized or closed, display off, lid shut): its state stays current,
 * and React draws once, before the first frame, when it shows again. Voice control reads the page itself: it keeps
 * it drawn.
 */
let drawPending = false, drawWhileHidden = false
const draw = (): void => { drawPending = false; for (const l of listeners) l() }
const drawIfPending = (): void => { if (drawPending && !document.hidden) draw() }
export function renderWhileHidden(on: boolean): void { drawWhileHidden = on; if (on && drawPending) draw() }
if (typeof document !== 'undefined') document.addEventListener('visibilitychange', drawIfPending, { capture: true })
const set = (patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)): void => {
  const p = typeof patch === 'function' ? patch(state) : patch, held = state.convs
  state = { ...state, ...p }
  if (p.newDraft) saveNewDraft(p.newDraft)
  // Before any request about a new one: the main process then sends its messages from the first on.
  if (p.convs && !sameKeys(p.convs, held)) tellHeld()
  if (!drawWhileHidden && typeof document !== 'undefined' && document.hidden) drawPending = true
  else draw()
}
export const getState = (): AppState => state
const subscribe = (l: () => void): (() => void) => { listeners.add(l); return () => listeners.delete(l) }
export function useApp<T>(select: (s: AppState) => T): T { return useSyncExternalStore(subscribe, () => select(state)) }

// Revisioned optimistic preference overlays survive delayed prefs events and roll back on save failure.
let prefRevision = 0
const pendingPrefs = new Map<string, { revision: number; apply: (prefs: Prefs) => Prefs }>()
const reconcilePrefs = (prefs: Prefs): Prefs => {
  let next = prefs
  for (const entry of pendingPrefs.values()) next = entry.apply(next)
  return next
}

async function optimisticPref(slot: string, apply: (p: Prefs) => Prefs, rollback: (p: Prefs) => Prefs, persist: () => Promise<Prefs | void>, commitResponse = true): Promise<void> {
  const revision = ++prefRevision
  pendingPrefs.set(slot, { revision, apply })
  set(s => ({ prefs: apply(s.prefs) }))
  try {
    const persisted = await persist()
    if (pendingPrefs.get(slot)?.revision !== revision) return
    pendingPrefs.delete(slot)
    if (commitResponse && persisted) set({ prefs: reconcilePrefs(persisted) })
  } catch (error) {
    if (pendingPrefs.get(slot)?.revision === revision) { pendingPrefs.delete(slot); set(s => ({ prefs: rollback(s.prefs) })) }
    toast(errorText(error))
  }
}

let browserContextEpoch = 0, navigationEpoch = 0
let recentTimer: ReturnType<typeof setTimeout> | undefined
let pendingLink: { id: string; ticket: number } | undefined

function browserVisibility(s: AppState, open: boolean): Pick<AppState, 'browserOpen' | 'browserOpenBySession' | 'codeTarget' | 'browserBeforeCode'> {
  const key = s.activeId ?? 'workspace', remembered = omitKey(s.browserOpenBySession, key)
  remembered[key] = open
  while (Object.keys(remembered).length > 128) delete remembered[Object.keys(remembered)[0]]
  return { browserOpen: open, browserOpenBySession: remembered, ...(open ? { codeTarget: undefined, browserBeforeCode: undefined } : {}) }
}

function browserSelection(s: AppState, id: string | null): Pick<AppState, 'activeId' | 'browserOpen' | 'browserOpenBySession' | 'codeTarget' | 'browserBeforeCode'> {
  if (s.activeId === id) return { activeId: id, browserOpen: s.browserOpen, browserOpenBySession: s.browserOpenBySession }
  const prev = browserVisibility(s, s.browserBeforeCode ?? s.browserOpen)
  return { activeId: id, codeTarget: undefined, browserBeforeCode: undefined, browserOpen: prev.browserOpenBySession[id ?? 'workspace'] ?? false, browserOpenBySession: prev.browserOpenBySession }
}

const api = window.relais
/** The messages of a conversation this window does not hold are not sent to it. */
function tellHeld(): void { void api.holdsConversations?.(Object.keys(state.convs)).catch(() => undefined) }
let bootEvents: RelaisEvent[] = [], listedConversations = 0
const viewRevisions = new Map<string, number>()
// Every listed conversation keeps its revision (an unchanged summary is matched by it), plus room for unlisted ones.
function rememberViewRevision(id: string, revision: number | undefined): void {
  if (revision === undefined) return
  viewRevisions.set(id, Math.max(viewRevisions.get(id) ?? 0, revision))
  while (viewRevisions.size > listedConversations + 1024) viewRevisions.delete(viewRevisions.keys().next().value!)
}
/** Summaries changed in this window ahead of the main process: the next catalog replaces them even at an unchanged revision. */
const locallyEdited = new Set<string>()
const patchConv = (id: string, fn: (c: ConversationView) => Partial<ConversationView>): void =>
  set(s => (s.convs[id] ? { convs: { ...s.convs, [id]: { ...s.convs[id], ...fn(s.convs[id]) } } } : {}))
const editSession = (id: string, fn: (x: SessionSummary, s: AppState) => SessionSummary): void => {
  locallyEdited.add(id)
  set(s => ({ sessions: s.sessions.map(x => x.id === id ? fn(x, s) : x) }))
}

const loads = new ConversationLoads(
  (id, options) => api.open(id, options),
  (id, snapshot, events, continuing) => {
    const stale = snapshot.revision !== undefined && snapshot.revision < (viewRevisions.get(id) ?? -1)
    rememberViewRevision(id, snapshot.revision)
    set(s => {
      const merged = mergeConversationSnapshot(snapshot, s.convs[id], events)
      const convs = { ...s.convs, [id]: { ...merged.view, loading: continuing } }
      const disposable = Object.entries(convs).filter(([key, value]) =>
        key !== s.activeId && key !== s.apexChatId && !loads.has(key) && !value.pending.length && !value.draft
        && !conversationActivity(s.sessions.find(x => x.id === key) ?? { id: key, status: s.statuses[key] ?? 'idle', heldElsewhere: false } as SessionSummary, { status: s.statuses[key], background: s.backgrounds[key] }).running
        && !value.items.some(item => item.kind === 'user' && (item.delivery === 'queued' || item.delivery === 'unconfirmed'))
      ).sort((a, b) => a[1].loadedAt - b[1].loadedAt)
      while (Object.keys(convs).length > 8 && disposable.length) delete convs[disposable.shift()![0]]
      return {
        convs,
        statuses: { ...s.statuses, [id]: stale ? s.statuses[id] ?? merged.status : merged.status },
        backgrounds: stale ? s.backgrounds : (merged.background ? { ...s.backgrounds, [id]: merged.background } : omitKey(s.backgrounds, id)),
        ...(!stale && snapshot.summary ? { sessions: s.sessions.map(x => x.id === id ? snapshot.summary! : x) } : {})
      }
    })
  },
  (id, error) => patchConv(id, () => ({ loading: false, loadError: errorText(error) }))
)

const nativeReloads = new Map<string, number>()
function reloadAfterQueuedAcceptance(id: string): void {
  if (nativeReloads.has(id)) return
  nativeReloads.set(id, window.setTimeout(() => {
    nativeReloads.delete(id)
    patchConv(id, () => ({ loaded: false }))
    if (state.activeId === id) void refreshConversation(id)
  }, 100))
}

let toastTimer: number | undefined
export function toast(text: string, tone: 'info' | 'error' = 'error'): void {
  set({ toast: { text, tone } })
  window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => set({ toast: null }), tone === 'error' ? 7000 : 3500)
}

function draftActive(_prefs: Prefs, sessions: SessionSummary[], statuses?: Record<string, SessionStatus>): Map<string, number> | undefined {
  return activeAccountCounts(sessions, statuses)
}

function resolveDraftRoute(draft: NewDraft, accounts: Account[], active?: ReadonlyMap<string, number>, fullQuota = isFullQuotaActive(state.prefs)): NewDraft {
  if (draft.accountRouting !== 'auto') return draft
  const current = accountById(accounts, draft.accountId), provider = current ? providerOf(current) : undefined
  if (!current || !provider || !supportsAutoRouting(provider)) return { ...draft, accountRouting: 'manual' }
  const routed = routeProviderAccount(accounts, provider, draft.model, { preferredId: current.id, includeBlocked: true, active, fullQuota })
  if (!routed || routed.account.id === draft.accountId) return draft
  const next = routed.account
  return { ...draft, accountId: next.id, effort: modelEffort(next, draft.model, draft.effort), fastMode: draft.fastMode && fastModeAvailable(next, draft.model) ? true : false }
}

/** Shows an error inside the conversation and as a toast. */
function fail(id: string | null, e: unknown): void {
  const text = errorText(e)
  if (id) patchConv(id, () => ({ actionError: text }))
  toast(text)
}

/** The list as the main process last described it, before this window's own newer views. Undefined: being resent. */
let listed: SessionSummary[] | undefined, resending = false
function resendCatalog(): void {
  listed = undefined
  if (resending) return
  resending = true
  void swallow(api.resendCatalog()).then(() => { resending = false })
}

/**
 * Shows a new list. `changed`: the conversations whose summary is new since the list already shown; the others keep
 * the object this window has. Absent: any of them.
 */
function showList(list: SessionSummary[], changed?: ReadonlySet<string>): void {
  // Build the lookup once: a catalog refresh can contain thousands of conversations.
  const currentById = new Map<string, SessionSummary>()
  for (const s of state.sessions) if (!currentById.has(s.id)) currentById.set(s.id, s)
  listedConversations = list.length
  const fresh: SessionSummary[] = []
  let known = 0
  const mapped = list.map(summary => {
    const current = currentById.get(summary.id)
    if (current) known++
    if (changed && current && !changed.has(summary.id) && !locallyEdited.has(summary.id)) return current
    const revision = viewRevisions.get(summary.id)
    // The main process keeps a revision while the summary is unchanged: this window already shows it (or a newer view),
    // so the same object is kept and its memoized sidebar row does not re-render.
    if (summary.revision !== undefined && revision !== undefined && current && (summary.revision < revision || (summary.revision === revision && !locallyEdited.has(summary.id)))) {
      const status = state.statuses[summary.id] ?? current.status, background = state.backgrounds[summary.id]
      const kept = status === current.status && background === current.background ? current : { ...current, status, background }
      fresh.push(kept)
      return kept
    }
    locallyEdited.delete(summary.id)
    rememberViewRevision(summary.id, summary.revision)
    fresh.push(summary)
    return summary
  })
  const sessions = mapped.length === state.sessions.length && mapped.every((s, i) => s === state.sessions[i]) ? state.sessions : mapped
  const { statuses, unread, backgrounds } = changed ? changedMaps(fresh, known < currentById.size ? list : undefined) : sessionMaps(sessions, state.statuses)
  // Unchanged lists and maps keep their identity, so the sidebar's derived state is not rebuilt for nothing.
  const patch: Partial<AppState> = {
    ...(sessions !== state.sessions ? { sessions } : {}),
    ...(statuses !== state.statuses && !sameEntries(statuses, state.statuses) ? { statuses } : {}),
    ...(unread !== state.unread && !sameEntries(unread, state.unread) ? { unread } : {}),
    ...(backgrounds !== state.backgrounds && !sameEntries(backgrounds, state.backgrounds) ? { backgrounds } : {})
  }
  if (Object.keys(patch).length) set(patch)
  if (state.activeId && state.workspace === 'projects') {
    const projectId = sessions.find(s => s.id === state.activeId)?.projectId
    set(projectId ? { activeProjectId: projectId } : { workspace: 'conversations', projectHome: false })
  }
}

/** sessionMaps() when only these summaries are new. `list`: the new one, when it no longer has some conversations. */
function changedMaps(fresh: SessionSummary[], list: SessionSummary[] | undefined): Pick<AppState, 'statuses' | 'unread' | 'backgrounds'> {
  let { statuses, unread, backgrounds } = state
  for (const s of fresh) {
    if (statuses[s.id] !== s.status) { if (statuses === state.statuses) statuses = { ...statuses }; statuses[s.id] = s.status }
    if (unread[s.id] !== (s.unread === true)) { if (unread === state.unread) unread = { ...unread }; unread[s.id] = s.unread === true }
    if (backgrounds[s.id] !== s.background) { backgrounds = s.background ? { ...backgrounds, [s.id]: s.background } : omitKey(backgrounds, s.id) }
  }
  const ids = list && new Set(list.map(s => s.id))
  if (ids) for (const s of state.sessions) {
    if (ids.has(s.id)) continue
    if (s.id in unread) { if (unread === state.unread) unread = { ...unread }; delete unread[s.id] }
    if (s.id in backgrounds) backgrounds = omitKey(backgrounds, s.id)
  }
  return { statuses, unread, backgrounds }
}

function sessionMaps(sessions: SessionSummary[], baseStatuses: Record<string, SessionStatus> = {}) {
  const statuses = { ...baseStatuses }
  for (const s of sessions) statuses[s.id] = s.status
  return {
    statuses,
    unread: Object.fromEntries(sessions.map(s => [s.id, s.unread === true])),
    backgrounds: Object.fromEntries(sessions.flatMap(s => s.background ? [[s.id, s.background]] : [])) as AppState['backgrounds']
  }
}

// ---- events from the main process ----

function onEvent(e: RelaisEvent): void {
  if (!state.booted) { bootEvents.push(e); if (bootEvents.length > 2048) bootEvents.shift(); return }
  switch (e.type) {
    case 'projects':
      set({ projects: e.projects })
      if (state.activeProjectId && !e.projects.some(p => p.id === state.activeProjectId)) {
        set({ activeProjectId: null, projectHome: !state.activeId, ...(state.activeId ? { workspace: 'conversations' as const } : {}), newDraft: { ...state.newDraft, projectId: undefined } })
      }
      break
    case 'unread': set(s => ({ unread: { ...s.unread, [e.sessionId]: e.unread }, attentionErrors: e.unread ? s.attentionErrors : { ...s.attentionErrors, [e.sessionId]: false } })); break
    case 'updates': set({ updates: e.view }); break
    case 'recovery': set({ recovery: e.view }); break
    case 'routines': set({ routines: e.view }); break
    case 'load-manager': set({ loadManager: e.view }); break
    case 'github-bridge': set({ githubBridge: e.snapshot }); break
    case 'test-wallet': set({ testWallet: e.wallet, testWalletError: e.error }); break
    case 'vault-requests': set({ vaultRequests: e.requests }); break
    case 'vault': set(s => ({ vaultCount: e.count, vaultRevision: s.vaultRevision + 1 })); break
    case 'engine': set({ claudeVersion: e.claudeVersion }); break
    case 'open-session': void revealConversation(e.sessionId, false, true).catch(err => toast(errorText(err))); break
    case 'open-place': openPlace(e.place, e.id); break
    case 'session-removed':
      if (pendingLink?.id === e.sessionId) navigationEpoch++
      loads.forget(e.sessionId); locallyEdited.delete(e.sessionId)
      if (nativeReloads.has(e.sessionId)) { window.clearTimeout(nativeReloads.get(e.sessionId)); nativeReloads.delete(e.sessionId) }
      set(s => ({
        sessions: s.sessions.filter(x => x.id !== e.sessionId),
        convs: omitKey(s.convs, e.sessionId), browsers: omitKey(s.browsers, e.sessionId),
        statuses: omitKey(s.statuses, e.sessionId), unread: omitKey(s.unread, e.sessionId),
        attentionErrors: omitKey(s.attentionErrors, e.sessionId), browserOpenBySession: omitKey(s.browserOpenBySession, e.sessionId)
      }))
      if (state.activeId === e.sessionId) void (new URLSearchParams(location.search).get('detached') ? api.closeWindow() : select(null))
      break
    case 'browser':
      set(s => ({
        browsers: { ...s.browsers, [e.sessionId]: e.state },
        ...(e.reveal && !s.codeTarget && e.sessionId === (s.activeId ?? 'workspace') && s.browserOpenBySession[e.sessionId] !== false ? browserVisibility(s, true) : {})
      }))
      break
    case 'catalog': listed = e.sessions; showList(e.sessions); break
    case 'catalog-changes': {
      if (!listed) { resendCatalog(); break }
      const next = applyCatalogChanges(listed, e)
      if (!next) { resendCatalog(); break }
      listed = next
      showList(next, new Set(e.upsert.map(item => item.summary.id)))
      break
    }
    case 'accounts': {
      const selected = accountById(e.accounts, state.newDraft.accountId)
      const fallback = selected?.provider === 'antigravity' && selected.loggedIn && !selected.models?.some(o => o.value === state.newDraft.model)
      const baseDraft = fallback ? { ...state.newDraft, model: accountModel(selected), effort: selected.defaultEffort ?? state.prefs.defaultEffort } : state.newDraft
      const nextDraft = resolveDraftRoute(baseDraft, e.accounts, draftActive(state.prefs, state.sessions, state.statuses))
      set({ accounts: e.accounts, ...(nextDraft !== state.newDraft ? { newDraft: nextDraft } : {}) })
      break
    }
    case 'prefs': {
      const prefs = reconcilePrefs(e.prefs)
      set(s => {
        const account = accountById(s.accounts, s.newDraft.accountId), newDraft = { ...s.newDraft }
        if (account?.provider === 'antigravity' && defaultAccountMode(account, s.prefs) !== defaultAccountMode(account, prefs) && newDraft.permissionMode === defaultAccountMode(account, s.prefs)) {
          newDraft.permissionMode = defaultAccountMode(account, prefs)
        }
        if (newDraft.categoryOverride && !isConversationFolder(newDraft.categoryOverride, prefs.customFolders)) newDraft.categoryOverride = undefined
        return newDraft.permissionMode === s.newDraft.permissionMode && newDraft.categoryOverride === s.newDraft.categoryOverride ? { prefs } : { prefs, newDraft }
      })
      break
    }
    case 'session': {
      const { sessionId: id, event } = e
      if (e.revision !== undefined && e.revision <= (viewRevisions.get(id) ?? -1)) break
      rememberViewRevision(id, e.revision)
      loads.record(id, event, e.sequence)
      if (event.type === 'background') {
        const prev = state.backgrounds[id], next = event.state
        const same = prev === next || (!!prev && !!next && prev.count === next.count && prev.unconfirmed === next.unconfirmed && prev.tasks.length === next.tasks.length && prev.tasks.every((t, i) => t.id === next.tasks[i]?.id && t.label === next.tasks[i]?.label))
        if (!same) set(s => ({ backgrounds: next ? { ...s.backgrounds, [id]: next } : omitKey(s.backgrounds, id) }))
      }
      if (event.type === 'status') {
        const statusChanged = state.statuses[id] !== event.status
        const clearError = (event.status === 'starting' || event.status === 'running') && state.attentionErrors[id] === true
        if (statusChanged || clearError) set(s => ({ ...(statusChanged ? { statuses: { ...s.statuses, [id]: event.status } } : {}), ...(clearError ? { attentionErrors: { ...s.attentionErrors, [id]: false } } : {}) }))
      }
      const isErr = (event.type === 'turn-done' && event.isError) || (event.type === 'items' && event.patches.some(p => p.kind === 'notice' && p.tone === 'error'))
      if (isErr && state.attentionErrors[id] !== true) set(s => ({ attentionErrors: { ...s.attentionErrors, [id]: true } }))
      if (!state.convs[id]) break
      if (event.type === 'items') {
        const { accepted, patches } = deferQueuedAcceptance(state.convs[id], event.patches)
        patchConv(id, view => applyConversationEvent(view, { ...event, patches }))
        if (accepted) reloadAfterQueuedAcceptance(id)
      } else patchConv(id, view => applyConversationEvent(view, event))
      break
    }
  }
}

// ---- actions ----

let bootPromise: Promise<void> | null = null
export function boot(): Promise<void> { return (bootPromise ??= doBoot()) }

async function doBoot(): Promise<void> {
  // React's StrictMode runs effects twice in development: start once.
  api.onEvent(onEvent)
  try {
    const b = await api.boot()
    listedConversations = b.sessions.length
    listed = b.sessions
    for (const s of b.sessions) rememberViewRevision(s.id, s.revision)
    const defaultAccount = accountById(b.accounts, b.prefs.defaultAccountId) ?? b.accounts.find(a => a.loggedIn) ?? b.accounts[0]
    const defaultProvider = providerOf(defaultAccount)
    const defaultRouting: AccountRouting = defaultAccount && supportsAutoRouting(defaultProvider) ? 'auto' : 'manual'
    const initialModel = accountModel(defaultAccount, b.prefs.defaultModel)
    const bootActive = draftActive(b.prefs, b.sessions)
    const bootFullQuota = isFullQuotaActive(b.prefs)
    const routed = defaultAccount && supportsAutoRouting(defaultProvider)
      ? routeProviderAccount(b.accounts, defaultProvider, initialModel, { preferredId: defaultAccount.id, includeBlocked: true, active: bootActive, fullQuota: bootFullQuota })?.account ?? defaultAccount
      : defaultAccount
    const bootModel = accountModel(routed, b.prefs.defaultModel)
    const restored = restoredNewDraft({
      cwd: b.newConversationCwd ?? b.prefs.lastCwd ?? null, accountId: routed?.id ?? null, accountRouting: defaultRouting,
      model: bootModel, effort: modelEffort(routed, bootModel, routed?.defaultEffort ?? b.prefs.defaultEffort),
      permissionMode: defaultAccountMode(routed, b.prefs)
    }, b.accounts, b.projects ?? [], b.prefs.customFolders, b.prefs.antigravityDefaultMode ?? b.prefs.defaultMode)
    set({
      booted: true, bootError: null, accountsOpen: false, setupOpen: !b.prefs.setupCompleted,
      routines: b.routines ?? EMPTY_ROUTINES,
      vaultRequests: b.vaultRequests ?? [],
      recovery: b.recovery ?? { conversations: [], resuming: false }, updates: b.updates ?? null,
      githubBridge: b.githubBridge ?? EMPTY_GITHUB_BRIDGE_SNAPSHOT,
      accounts: b.accounts, prefs: b.prefs, sessions: b.sessions, projects: b.projects ?? [], ...sessionMaps(b.sessions),
      claudeVersion: b.claudeVersion, dataDir: b.dataDir, commonRulesPath: b.commonRulesPath ?? '',
      testWallet: b.testWallet, testWalletError: b.testWalletError,
      newDraft: resolveDraftRoute(restored, b.accounts, bootActive, bootFullQuota), defaultCwd: b.newConversationCwd ?? null
    })
    tellHeld()
    const buffered = bootEvents
    bootEvents = []
    for (const ev of buffered) if (b.eventCursor === undefined || ev.cursor === undefined || ev.cursor > b.eventCursor) onEvent(ev)
  } catch (e) { bootEvents = []; set({ booted: true, bootError: errorText(e) }) }
}

export async function select(id: string | null): Promise<void> {
  navigationEpoch++
  if (state.activeId !== id) browserContextEpoch++
  // Queue native ownership before a synchronous React store commit can send new viewport measurements.
  void api.setActive(id).catch(() => undefined)
  if (state.searchJump && state.searchJump.sessionId !== id) set({ searchJump: undefined })
  if (id) {
    // The sidebar stays where the click came from: a project conversation opened from Conversations
    // keeps the Conversations list; Projects follows the conversation's project, or gives way to
    // Conversations for one outside every project.
    const summary = state.sessions.find(s => s.id === id)
    set({ projectHome: false, ...(state.workspace === 'projects' ? (summary?.projectId ? { activeProjectId: summary.projectId } : { workspace: 'conversations' as const }) : {}) })
  }
  set(s => ({ ...browserSelection(s, id), unread: id ? { ...s.unread, [id]: false } : s.unread, attentionErrors: id ? { ...s.attentionErrors, [id]: false } : s.attentionErrors }))
  clearTimeout(recentTimer)
  if (!id) return
  recentTimer = setTimeout(() => { if (state.activeId === id) rememberRecent(id) }, RECENT_CONVERSATION_DWELL_MS)
  const conv = state.convs[id], summary = state.sessions.find(s => s.id === id)
  if (conv?.loaded && !((state.statuses[id] ?? 'idle') === 'idle' && summary && summary.lastActivityAt > conv.loadedAt + 1000)) return
  await loadConversation(id)
}

/** Explicit link navigation resolves membership before selection and never wins over a later user choice. */
export async function openConversationLink(value: string): Promise<void> {
  const id = conversationLinkId(value)
  if (!id) throw new Error(state.prefs.language === 'en' ? 'Invalid conversation link.' : 'Lien de conversation invalide.')
  await revealConversation(id, false)
}

/**
 * Reveals a conversation wherever it lives (archived view, folded folder, organizer group, project),
 * then selects it. `strict` rejects when a later navigation won (Jarvis must know it did not happen).
 */
export async function revealConversation(id: string, strict = true, foreground = false): Promise<void> {
  const ticket = ++navigationEpoch, origin = state.activeId, valid = () => ticket === navigationEpoch && state.activeId === origin
  const pending = { id, ticket }
  pendingLink = pending
  try {
    let summary = state.sessions.find(item => item.id === id)
    if (!summary) {
      const resolved = await api.resolveConversationLink(id)
      if (!valid()) { if (strict) throw new Error('Navigation changée.'); return }
      summary = state.sessions.find(item => item.id === id)
      if (!summary && resolved) {
        summary = resolved
        rememberViewRevision(id, resolved.revision)
        set(s => ({ sessions: [...s.sessions, resolved], statuses: { ...s.statuses, [id]: resolved.status } }))
      }
    }
    if (!summary) throw new Error(state.prefs.language === 'en' ? 'Conversation not found on this Mac. It may have been removed.' : 'Conversation introuvable sur ce Mac. Elle a peut-être été supprimée.')
    if (!valid()) { if (strict) throw new Error('Navigation changée.'); return }
    const visible = state.sessions.filter(item => item.archived === summary!.archived)
    const root = visible.find(item => item.id === coordinationTree(visible).root(id)) ?? summary
    if (foreground) { set({ activityOpen: false, accountsOpen: false, designPaletteOpen: false }); window.dispatchEvent(new Event(REVEAL_MAIN_CONVERSATION)) }
    set({ showArchived: summary.archived, search: '' })
    const folder = conversationFolder(root, state.prefs.customFolders)
    if (state.prefs.collapsedCategories?.[folder]) void setCategoryCollapsed(folder, false)
    if (root.pinned && state.prefs.pinnedCollapsed) void setPinnedCollapsed(false)
    const parents = new Map(visible.flatMap(item => item.coordinatorId ? [[item.id, item.coordinatorId] as const] : [])), seen = new Set([id])
    for (let parent = parents.get(id); parent && !seen.has(parent) && seen.size < 16; parent = parents.get(parent)) {
      seen.add(parent)
      if (!state.prefs.expandedOrganizers?.includes(parent) || state.prefs.collapsedOrganizers?.includes(parent)) void setOrganizerExpanded(parent, true)
    }
    await select(id)
    if (strict && state.activeId !== id) throw new Error('Navigation changée.')
  } catch (error) { if (valid() || strict) throw error }
  finally { if (pendingLink === pending) pendingLink = undefined }
}

/** A screen asked for by voice. It only shows it: nothing is changed there. */
export function openPlace(place: JarvisPlace, id?: string): void {
  set({ activityOpen: false, accountsOpen: false, designPaletteOpen: false })
  window.dispatchEvent(new Event(REVEAL_MAIN_CONVERSATION))
  switch (place) {
    case 'conversations': openConversations(); set({ showArchived: false, search: '' }); break
    case 'archived': openConversations(); set({ showArchived: true, search: '' }); break
    case 'folder':
      openConversations(); set({ showArchived: false, search: '' })
      if (id && state.prefs.collapsedCategories?.[id as ConversationFolderId]) void setCategoryCollapsed(id as ConversationFolderId, false)
      break
    case 'projects': openProjects(null); break
    case 'project': openProjects(id ?? null); break
    case 'activity': openActivity(true); break
    case 'design': openDesignPalette(true); break
    case 'new': newSession(); break
    case 'browser': if (!state.browserOpen) toggleBrowser(); break
    case 'documents': void api.openArtifacts(); break
    default: openSettings(place)
  }
}

let searchJumpTicket = 0
export function dismissSearchJump(): void { set({ searchJump: undefined }) }
export async function openSearchResult(hit: ConversationSearchHit): Promise<void> {
  const ticket = ++searchJumpTicket, valid = () => state.searchJump?.ticket === ticket && state.activeId === hit.sessionId
  set({ searchJump: { ...hit, ticket, pending: true } })
  try {
    await select(hit.sessionId)
    const deadline = Date.now() + 15000
    for (let page = 0; page < 25 && valid(); page++) {
      const view = state.convs[hit.sessionId], found = view?.items.find(item => searchItemMatches(item, hit))
      if (found) { set({ searchJump: { ...hit, ticket, pending: false, resolvedId: found.id } }); return }
      if (!view?.history.hasMore || Date.now() > deadline) break
      const stamp = `${view.items.length}:${view.history.limit}:${view.history.cursor}`
      await loadEarlier(hit.sessionId)
      const next = state.convs[hit.sessionId]
      if (next && `${next.items.length}:${next.history.limit}:${next.history.cursor}` === stamp) break
    }
    if (valid()) set({ searchJump: { ...hit, ticket, pending: false, missing: true } })
  } catch (error) {
    if (valid()) { set({ searchJump: { ...hit, ticket, pending: false, missing: true } }); toast(errorText(error)) }
  }
}

function loadConversation(id: string, options: ConversationOpenOptions = {}, force = false): Promise<void> {
  set(s => ({ convs: { ...s.convs, [id]: { ...(s.convs[id] ?? emptyConversation()), loading: true, loadError: undefined } } }))
  return loads.load(id, { limit: state.convs[id]?.history.limit ?? DEFAULT_HISTORY_ITEMS, ...options }, force)
}
export function refreshConversation(id: string): Promise<void> { return loadConversation(id, {}, true) }
export async function loadApexChat(target: ApexChatTarget): Promise<string> {
  const preferred = state.sessions.find(s => s.id === state.activeId)?.accountId ?? state.newDraft.accountId
  const summary = await api.apexChat(target, preferred ?? undefined)
  set(s => ({ sessions: s.sessions.some(x => x.id === summary.id) ? s.sessions : [...s.sessions, summary] }))
  await loadConversation(summary.id)
  return summary.id
}
export function setApexChatView(id: string | undefined): void { set({ apexChatId: id }) }
export function loadEarlier(id: string): Promise<void> {
  const view = state.convs[id]
  if (!view || view.loading || !view.history.hasMore) return Promise.resolve()
  return loadConversation(id, { limit: Math.min(MAX_HISTORY_ITEMS, view.history.limit + DEFAULT_HISTORY_ITEMS), ...(view.hiddenBefore === 0 && view.history.cursor ? { olderCursor: view.history.cursor } : {}) })
}
export function dismissActionError(id: string): void { patchConv(id, () => ({ actionError: undefined })) }

export function newSession(categoryOverride?: ConversationFolderId): void {
  const active = state.sessions.find(s => s.id === state.activeId)
  const category = newConversationCategory(categoryOverride, active, state.prefs.customFolders)
  const projectId = categoryOverride ? undefined : state.workspace === 'projects' ? state.activeProjectId ?? undefined : active?.projectId
  const project = state.projects.find(p => p.id === projectId)
  set(s => {
    const account = accountById(s.accounts, s.newDraft.accountId)
    const accountRouting: AccountRouting = account && supportsAutoRouting(providerOf(account)) ? 'auto' : 'manual'
    return {
      newDraft: resolveDraftRoute({ ...s.newDraft, accountRouting, projectId: project?.id, cwd: project?.cwd ?? s.defaultCwd ?? s.newDraft.cwd, categoryOverride: category, fastMode: false }, s.accounts, draftActive(s.prefs, s.sessions, s.statuses)),
      draftError: null, projectHome: false, workspace: project ? 'projects' : 'conversations', showArchived: false, search: ''
    }
  })
  if (category && state.prefs.collapsedCategories?.[category]) void setCategoryCollapsed(category, false)
  void select(null)
}

export function openProjects(id: string | null = state.activeProjectId): void { set({ workspace: 'projects', activeProjectId: id, projectHome: true, search: '' }); void select(null) }
export function openConversations(): void { navigationEpoch++; set({ workspace: 'conversations', projectHome: false, newDraft: { ...state.newDraft, projectId: undefined } }) }
function rememberRecent(id: string): void {
  if (state.recentConversations[0] === id) return
  const recentConversations = rememberRecentConversation(state.recentConversations, id)
  storeValue(RECENT_CONVERSATIONS_KEY, recentConversations)
  set({ recentConversations })
}
// A detached conversation window shares this Mac's history with the main window.
globalThis.addEventListener?.('storage', e => { if (e.key === RECENT_CONVERSATIONS_KEY) set({ recentConversations: storedValue(RECENT_CONVERSATIONS_KEY, recentConversationIds) }) })
export function newProjectConversation(id: string): void { if (!state.projects.some(p => p.id === id)) return; set({ workspace: 'projects', activeProjectId: id }); newSession() }

export function setCategoryCollapsed(category: ConversationFolderId, value: boolean): Promise<void> {
  const prev = state.prefs.collapsedCategories?.[category]
  return optimisticPref(`cat:${category}`, p => ({ ...p, collapsedCategories: { ...p.collapsedCategories, [category]: value } }), p => ({ ...p, collapsedCategories: { ...p.collapsedCategories, [category]: prev } }), () => api.setPrefs({ collapsedCategories: { [category]: value } }), false)
}

export function setNewDraft(patch: Partial<NewDraft>): void {
  set(s => {
    const next = { ...s.newDraft, ...patch }
    if (patch.accountId && patch.accountId !== s.newDraft.accountId) {
      const account = accountById(s.accounts, patch.accountId), prev = accountById(s.accounts, s.newDraft.accountId)
      const sameProvider = !!account && !!prev && providerOf(account) === providerOf(prev) && !isApiAccount(account)
      if (account?.provider === 'antigravity' || prev?.provider === 'antigravity') next.permissionMode = patch.permissionMode ?? defaultAccountMode(account, s.prefs)
      if (!sameProvider || (account?.provider === 'antigravity' && account.models?.length && !account.models.some(o => o.value === next.model))) {
        next.model = patch.model ?? accountModel(account, s.prefs.defaultModel)
        next.effort = patch.effort ?? account?.defaultEffort ?? s.prefs.defaultEffort
      }
      if (patch.accountRouting === undefined && account && supportsAutoRouting(providerOf(account)) && (!prev || !supportsAutoRouting(providerOf(prev)))) {
        next.accountRouting = 'auto'
      }
      next.fastMode = false
    }
    const chosen = accountById(s.accounts, next.accountId)
    if (next.accountRouting === 'auto' && (!chosen || !supportsAutoRouting(providerOf(chosen)))) next.accountRouting = 'manual'
    const resolved = resolveDraftRoute(next, s.accounts, draftActive(s.prefs, s.sessions, s.statuses)), account = accountById(s.accounts, resolved.accountId)
    resolved.permissionMode = accountMode(account, resolved.permissionMode)
    resolved.effort = modelEffort(account, resolved.model, resolved.effort)
    if (resolved.fastMode && !fastModeAvailable(account, resolved.model)) resolved.fastMode = false
    return { newDraft: resolved }
  })
}

function beginSending(id: string, text: string, images: ImageAttachment[], files: MessageFile[]) {
  const messageId = crypto.randomUUID()
  rememberSentImagePreviews(messageId, images)
  const item: Extract<Item, { kind: 'user' }> = { id: messageId, kind: 'user', text, images: images.length, files, delivery: 'queued' }
  set(s => ({ sendingItems: { ...s.sendingItems, [id]: [...(s.sendingItems[id] ?? []), item] } }))
  return messageId
}
const finishSending = (id: string, messageId: string): void => set(s => {
  const rest = s.sendingItems[id]?.filter(item => item.id !== messageId)
  return { sendingItems: rest?.length ? { ...s.sendingItems, [id]: rest } : omitKey(s.sendingItems, id) }
})

export async function sendMessage(text: string, images: ImageAttachment[], files: MessageFile[] = [], sessionId: string | null = state.activeId, interactive = false): Promise<boolean> {
  if (!sessionId) {
    set({ draftError: null })
    const d = state.newDraft
    if (!d.cwd) { toast('Choisis d’abord un dossier de travail'); return false }
    if (!d.accountId) { toast('Ajoute ou choisis un compte'); return false }
    const newId = crypto.randomUUID(), messageId = beginSending(newId, text, images, files)
    browserContextEpoch++
    void api.setActive(newId).catch(() => undefined)
    set(s => ({ convs: { ...s.convs, [newId]: emptyConversation(true) }, statuses: { ...s.statuses, [newId]: 'starting' }, ...browserSelection(s, newId) }))
    try {
      await api.start({ id: newId, projectId: d.projectId, categoryOverride: d.categoryOverride, cwd: d.cwd, accountId: d.accountId, ...(d.accountRouting ? { accountRouting: d.accountRouting } : {}), model: d.model, effort: d.effort, permissionMode: d.permissionMode, fastMode: d.fastMode === true }, text, images, files, messageId)
      set(s => {
        const account = accountById(s.accounts, d.accountId)
        const resetGoogleMode = account?.provider === 'antigravity' && s.newDraft.accountId === d.accountId && s.newDraft.permissionMode === d.permissionMode
        const resetManual = !!account && supportsAutoRouting(providerOf(account)) && s.newDraft.accountId === d.accountId && s.newDraft.accountRouting === 'manual'
        const base = { ...s.newDraft, fastMode: false, ...(resetGoogleMode ? { permissionMode: defaultAccountMode(account, s.prefs) } : {}), ...(resetManual ? { accountRouting: 'auto' as const } : {}) }
        return { newDraft: resetManual ? resolveDraftRoute(base, s.accounts, draftActive(s.prefs, s.sessions, s.statuses)) : base }
      })
      return true
    } catch (e) {
      clearSentImagePreviews(messageId)
      if (state.activeId === newId) { browserContextEpoch++; void api.setActive(null).catch(() => undefined) }
      // Back to the new-conversation view only if the user has not opened another one meanwhile.
      set(s => ({ convs: omitKey(s.convs, newId), ...(s.activeId === newId ? browserSelection(s, null) : {}), draftError: errorText(e) }))
      toast(errorText(e))
      return false
    } finally { finishSending(newId, messageId) }
  }
  const messageId = beginSending(sessionId, text, images, files)
  try { await api.send(sessionId, text, images, files, interactive, messageId); dismissActionError(sessionId); return true }
  catch (e) { clearSentImagePreviews(messageId); fail(sessionId, e); return false }
  finally { finishSending(sessionId, messageId) }
}

/** Stop (Escape) interrupts the response; `local` also stops this conversation's background work. */
const pendingStops = new Map<string, { scope: InterruptScope; task: Promise<void>; strict: Promise<void> }>()
export function interrupt(id: string, scope: InterruptScope = 'foreground'): Promise<void> { return stopTask(id, scope).task }
/** Same as the Stop button (same shared pending Stop), but rejects when the engine refused. */
export function interruptStrict(id: string, scope: InterruptScope = 'foreground'): Promise<void> { return stopTask(id, scope).strict }
function stopTask(id: string, scope: InterruptScope) {
  const pending = pendingStops.get(id)
  if (pending && (pending.scope === 'local' || scope === 'foreground')) return pending
  set(s => ({ stopping: { ...s.stopping, [id]: scope } }))
  const strict = (pending?.task ?? Promise.resolve()).then(() => api.interrupt(id, scope)).catch(e => { toast(errorText(e)); throw e })
  const task = strict.catch(() => undefined).finally(() => {
    if (pendingStops.get(id)?.task === task) { pendingStops.delete(id); set(s => ({ stopping: omitKey(s.stopping, id) })) }
  })
  // The strict promise is only observed by Jarvis; never leave it as an unhandled rejection.
  strict.catch(() => undefined)
  const entry = { scope, task, strict }
  pendingStops.set(id, entry)
  return entry
}

async function runSessionAction(id: string, fn: () => Promise<void>, opts?: { strict?: boolean; refreshOnError?: boolean }): Promise<void> {
  try { await fn(); dismissActionError(id) }
  catch (e) { fail(id, e); if (opts?.refreshOnError) void api.refresh().catch(() => undefined); if (opts?.strict) throw e }
}

export function respond(id: string, requestId: string, decision: PermissionDecision): Promise<void> { return swallow(respondStrict(id, requestId, decision)) }
export function respondStrict(id: string, requestId: string, decision: PermissionDecision): Promise<void> {
  return runSessionAction(id, () => api.respond(id, requestId, decision), { strict: true })
}
export function updateSession(id: string, patch: SessionPatch): Promise<void> { return swallow(updateSessionStrict(id, patch)) }
export async function updateSessionStrict(id: string, patch: SessionPatch): Promise<void> {
  // Optimistic for the sidebar, the main process confirms with a catalog event.
  editSession(id, (x, s) => {
    const a = accountById(s.accounts, patch.accountId)
    const isBusy = ['running', 'starting', 'waiting'].includes(s.statuses[id] ?? x.status)
    if (a && patch.accountRouting === 'auto' && providerOf(a) === (x.provider ?? 'claude') && x.accountId !== a.id && isBusy) return { ...x, accountRouting: 'auto' }
    if (a && (a.provider === 'antigravity' || x.provider === 'antigravity') && x.accountId !== a.id && isBusy) return { ...x, transition: 'switching' }
    // The catalog reports Google's applied mode after the native request queue has been drained.
    if (x.provider === 'antigravity' && patch.permissionMode && !patch.accountId) return x
    const { categoryOverride, ...rest } = patch, category = categoryPatch(categoryOverride, s.prefs.customFolders)
    const next = { ...x, ...rest, title: patch.title ?? x.title, categoryOverride: 'categoryOverride' in category ? category.categoryOverride ?? undefined : x.categoryOverride }
    if (a && (providerOf(a) !== (x.provider ?? 'claude') || (providerOf(a) !== 'claude' && a.id !== x.accountId))) {
      next.provider = providerOf(a)
      if (next.provider === 'antigravity' || x.provider === 'antigravity') next.permissionMode = patch.permissionMode ?? defaultAccountMode(a, s.prefs)
      next.model = patch.model ?? (isApiAccount(a) && a?.models?.some(o => o.value === x.model) ? x.model : accountModel(a, s.prefs.defaultModel))
      next.effort = modelEffort(a, next.model ?? '', patch.effort ?? a.defaultEffort ?? s.prefs.defaultEffort)
    }
    return next
  })
  await runSessionAction(id, () => api.update(id, patch), { strict: true, refreshOnError: true })
}

export function placeInFolder(id: string, folder: ConversationFolderId): Promise<void> { return swallow(placeInFolderStrict(id, folder)) }
export function placeInFolderStrict(id: string, folder: ConversationFolderId): Promise<void> {
  return runSessionAction(id, async () => {
    await api.placeInFolder(id, folder)
    editSession(id, x => ({ ...x, categoryOverride: folder, pinned: false, coordinatorId: undefined }))
  }, { strict: true, refreshOnError: true })
}

/** Paid opt-in is displayed only after the native process accepts it. */
export async function setConversationFastMode(id: string, enabled: boolean): Promise<void> {
  try { await api.update(id, { fastMode: enabled }); editSession(id, x => ({ ...x, fastMode: enabled })) }
  catch (error) { void api.refresh(); throw error }
}

export function continueOn(id: string, accountId: string): Promise<void> { return runSessionAction(id, () => api.continueOn(id, accountId)) }
export function cancelLimitPause(id: string): Promise<void> { return runSessionAction(id, () => api.cancelLimitPause(id)) }
export function overrideReserve(id: string): Promise<void> { return runSessionAction(id, () => api.overrideReserve(id)) }
export function forkSession(id: string): Promise<void> { return swallow(forkSessionStrict(id)) }
export async function forkSessionStrict(id: string): Promise<string> {
  try { const newId = await api.fork(id); await select(newId); return newId } catch (e) { toast(errorText(e)); throw e }
}

export async function pickFolder(): Promise<void> { const p = await api.pickFolder(); if (p) setNewDraft({ cwd: p }) }
export function setSearch(search: string): void { set({ search }) }
export function toggleArchived(): void { set(s => ({ showArchived: !s.showArchived })) }
export function openAccounts(open: boolean): void { set({ accountsOpen: open, ...(open ? {} : { settingsFocusId: undefined }) }) }
export function openSettings(tab: SettingsTab = 'accounts', focusId?: string): void { set({ accountsOpen: true, settingsTab: tab, settingsFocusId: focusId }) }
export function openSetup(open: boolean): void { set({ setupOpen: open, ...(open ? { accountsOpen: false } : {}) }) }
export function openActivity(open: boolean): void { set({ activityOpen: open }) }
export function openDesignPalette(open: boolean): void { set({ designPaletteOpen: open }) }
export async function refreshLoadManager(): Promise<LoadView> {
  const view = await api.loadManager()
  set({ loadManager: view })
  return view
}
export async function saveLoadManagerSettings(patch: Partial<LoadSettings>): Promise<LoadSettings> {
  const next = await api.loadManagerSettings(patch)
  set(s => ({ prefs: { ...s.prefs, loadManager: next } }))
  return next
}

export async function setModuleEnabled(id: PrefModuleId, value: boolean): Promise<boolean> {
  const prev = isModuleEnabled(state.prefs, id)
  await optimisticPref(`mod:${id}`, p => ({ ...p, ...withModuleEnabled(p, id, value) }), p => reconcilePrefs({ ...p, ...withModuleEnabled(p, id, prev) }), () => (api.setModuleEnabled ? api.setModuleEnabled(id, value) : api.setPrefs(withModuleEnabled(state.prefs, id, value))))
  return isModuleEnabled(state.prefs, id)
}

export function setSidebarAccountsCollapsed(value: boolean): Promise<void> {
  const prev = state.prefs.sidebarAccountsCollapsed !== false
  return optimisticPref('sidebar:accounts', p => ({ ...p, sidebarAccountsCollapsed: value }), p => ({ ...p, sidebarAccountsCollapsed: prev }), () => api.setPrefs({ sidebarAccountsCollapsed: value }))
}

export function setPinnedCollapsed(value: boolean): Promise<void> {
  return optimisticPref('sidebar:pinned', p => ({ ...p, pinnedCollapsed: value }), p => ({ ...p, pinnedCollapsed: !value }), () => api.setPrefs({ pinnedCollapsed: value }))
}

export function setFullQuota(enabled: boolean): Promise<void> {
  const prev = state.prefs.fullQuotaUntil
  const next = enabled ? Date.now() + FULL_QUOTA_MAX_MS : null
  const withUntil = (p: Prefs, until: number | null | undefined): Prefs => {
    const copy = { ...p }
    if (typeof until === 'number' && until > 0) copy.fullQuotaUntil = until
    else delete copy.fullQuotaUntil
    return copy
  }
  return optimisticPref('accounts:fullQuota', p => withUntil(p, next), p => withUntil(p, prev), () => api.setPrefs({ fullQuotaUntil: next }))
}

/** Manual correction of an organizer group. The main process rejects cycles and missing conversations. */
export async function placeConversation(id: string, organizerId: string | null): Promise<void> {
  try { await api.setCoordinator(id, organizerId); if (organizerId) await setOrganizerExpanded(organizerId, true) } catch (error) { toast(errorText(error)) }
}

export function setOrganizerExpanded(id: string, expanded: boolean): Promise<void> {
  const prev = { open: state.prefs.expandedOrganizers?.includes(id), closed: state.prefs.collapsedOrganizers?.includes(id) }
  return optimisticPref(`org:${id}`, p => ({ ...p, ...organizerDisclosure(p, id, expanded) }), p => reconcilePrefs({
    ...p,
    expandedOrganizers: [...(p.expandedOrganizers ?? []).filter(c => c !== id), ...(prev.open ? [id] : [])],
    collapsedOrganizers: [...(p.collapsedOrganizers ?? []).filter(c => c !== id), ...(prev.closed ? [id] : [])]
  }), () => api.setOrganizerExpanded(id, expanded))
}

export function openCode(sessionId: string, target: CodeTarget): void {
  if (state.activeId !== sessionId) return
  browserContextEpoch++
  set(s => ({ browserBeforeCode: s.browserBeforeCode ?? s.browserOpen, browserOpen: false, codeTarget: target }))
}
export function closeCode(): void { set(s => ({ browserOpen: s.browserBeforeCode ?? s.browserOpen, browserBeforeCode: undefined, codeTarget: undefined })) }
export function toggleBrowser(): void { browserContextEpoch++; set(s => browserVisibility(s, !s.browserOpen)) }

let serverPreviewTicket = 0
let pendingServerPreview: { key: string; epoch: number; promise: Promise<void> } | undefined
/** A click owns its conversation/window. Recheck listening state and never redirect a later selection. */
export function openLocalServer(id: string, port: number): Promise<void> {
  let url: string
  try { url = localServerPreviewUrl(port) } catch (error) { toast(errorText(error)); return Promise.resolve() }
  const key = `${id}:${port}`
  if (pendingServerPreview?.key === key && pendingServerPreview.epoch === browserContextEpoch && state.activeId === id && state.browserOpen && !state.projectHome) return pendingServerPreview.promise
  if (!state.sessions.some(s => s.id === id)) return Promise.resolve()
  let epoch = browserContextEpoch
  const ticket = ++serverPreviewTicket
  const valid = () => ticket === serverPreviewTicket && epoch === browserContextEpoch && state.activeId === id && state.browserOpen && !state.projectHome && state.sessions.some(s => s.id === id)
  const promise = (async () => {
    const selected = select(id)
    epoch = browserContextEpoch
    set(s => browserVisibility(s, true))
    try {
      await selected; if (!valid()) return
      const snapshot = await api.localServers(id); if (!valid()) return
      if (!listeningLocalServers(snapshot).some(server => server.port === port)) {
        throw Error(state.prefs.language === 'en' ? 'This server is no longer confirmed listening.' : 'Ce serveur n’est plus confirmé en écoute.')
      }
      const browser = await api.browserState(id); if (!valid()) return
      const existing = browser.tabs.find(tab => localServerTabMatches(tab.url, port))
      const next = await api.browserCommand(id, existing ? { kind: 'activate', tabId: existing.id } : { kind: 'new', url })
      if (valid()) set(cur => ({ browsers: { ...cur.browsers, [id]: next } }))
    } catch (error) { if (valid()) toast(errorText(error)) }
  })()
  pendingServerPreview = { key, epoch, promise }
  void promise.finally(() => { if (pendingServerPreview?.promise === promise) pendingServerPreview = undefined })
  return promise
}

export { api }
