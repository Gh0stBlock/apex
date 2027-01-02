// Types shared by the main process and the window.
import type { VaultRequest } from './passwordVault'
import type { CollapsedCategories, ConversationFolder,ConversationFolderId } from './categories'
import type {TokenUsage} from './tokenUsage'
import type {FastModeAvailability, FastModeStatus} from './fastMode'
import type {RecoveryView} from './recovery'
import type {RoutinesView} from './localRoutines'
import type {UpdateView} from './updates'
import type {PlanStep} from './progress'
import type {ConversationOrders} from './conversationOrder'
import type {SidebarShortcut} from './sidebarShortcuts'
import type {ApexProject} from './projects'
import type {MessageFile} from './fileAttachments'
import type {HistoryState} from './history'
import type {BrowserFind,BrowserDownload,BrowserDownloadAction} from './browserControls'
import type {ModulePrefs} from './modules'
import type {LoadSettings,LoadView} from './loadManager'

export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'auto' | 'bypassPermissions'
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'
export type Provider = 'claude' | 'codex' | 'abliteration' | 'experiential' | 'antigravity' | 'grok' | 'grok-api'
export type AccountRouting = 'auto' | 'manual'

/** Old saved accounts have no provider field and are all Claude accounts. */
export function providerOf(account: Pick<Account, 'provider'> | undefined): Provider {
  return account?.provider ?? 'claude'
}

export const PROVIDER_LABELS: Record<Provider, string> = { claude: 'Claude', codex: 'ChatGPT · Codex', abliteration:'Abliteration',experiential:'Experiential', antigravity:'Antigravity', grok:'Grok', 'grok-api':'Grok API' }
export const PROVIDER_NAMES: Record<Provider, string> = { claude: 'Anthropic · Claude', codex: 'OpenAI · ChatGPT', abliteration:'Abliteration · API',experiential:'Experiential · API', antigravity:'Google · Antigravity', grok:'xAI · Grok', 'grok-api':'xAI · Grok API' }
export function isApiAccount(account:Pick<Account,'provider'>|undefined):account is {provider:'abliteration'|'experiential'|'grok-api'} {return account?.provider==='abliteration' || account?.provider==='experiential' || account?.provider==='grok-api'}

export const PERMISSION_MODES: { value: PermissionMode; label: string; hint: string }[] = [
  { value: 'default', label: 'Manuel', hint: 'Demande avant de modifier ou lancer une commande' },
  { value: 'acceptEdits', label: 'Accepter les modifs', hint: 'Modifie les fichiers sans demander' },
  { value: 'plan', label: 'Plan', hint: 'Explore et propose un plan, ne modifie rien' },
  { value: 'auto', label: 'Auto', hint: 'Un classifieur vérifie chaque action' },
  { value: 'bypassPermissions', label: 'Sans permission', hint: 'Ne demande jamais' }
]

export const EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']

/** Legacy Apex defaults: `opus` tracks the newest Opus exposed by Claude Code (Opus 5.6 on 2.1.354+). */
export const DEFAULT_MODEL = 'opus'
export const DEFAULT_EFFORT: Effort = 'xhigh'
export const DEFAULT_MODE: PermissionMode = 'bypassPermissions'
/** A new installation: the account's own default model, high effort and approval before changes. */
export const FRESH_DEFAULT_MODEL = 'default'
export const FRESH_DEFAULT_EFFORT: Effort = 'high'
export const FRESH_DEFAULT_MODE: PermissionMode = 'default'

export interface ModelOption {
  value: string
  resolvedModel?: string
  supportsFastMode?: boolean
  label: string
  description?: string
  efforts?: Effort[]
  defaultEffort?: Effort
  contextLength?:number
  maxInputTokens?:number
  inputModalities?:string[]
}

/** Used until an account has answered once with its own list. */
export const FALLBACK_MODELS: ModelOption[] = [
  { value: 'default', label: 'Par défaut du compte' },
  { value: 'opus', label: 'Opus' },
  { value: 'opus[1m]', label: 'Opus (1M)' },
  { value: 'sonnet', label: 'Sonnet' },
  { value: 'haiku', label: 'Haiku' }
]

export interface UsageWindow {
  utilization: number // 0..1
  resetsAt: number // epoch seconds
}

export interface AccountUsage {
  status: string // allowed | allowed_warning | rejected
  rateLimitType?: string
  resetsAt?: number // epoch seconds, of the window that rejected
  fiveHour?: UsageWindow
  sevenDay?: UsageWindow
  isUsingOverage?: boolean
  updatedAt: number // epoch ms
  /** Codex can report windows other than the Claude 5-hour / weekly windows. */
  windows?: (UsageWindow & { label: string })[]
  modelRejections?:{model:string;resetsAt?:number;observedAt:number}[]
  ordinaryUsageAllowed?:boolean|null
  ordinaryObservedAt?:number
  spendControlReached?:boolean
  spendWindow?:UsageWindow
  primaryPoolId?:string
  pools?:{id:string;name?:string;normalModel?:string;windows:(UsageWindow & {label:string})[];observedAt:number;spendControlReached?:boolean;spendWindow?:UsageWindow}[]
  /** Claude's per-model weekly limits (Fable): their own gauge, inside the weekly one. */
  scoped?: ScopedUsageWindow[]
}
export interface ScopedUsageWindow extends UsageWindow {
  label: string
  /** The model may use up to this share of the weekly limit. */
  sharePercent?: number
}

/** A free limit reset granted by the provider (ChatGPT's « Full reset »). Times are epoch seconds. */
export interface ResetCredit { id: string; title?: string; description?: string; grantedAt: number; expiresAt?: number }
export interface ResetCredits {
  /** Count reported by the provider; the detail list may be shorter. */
  available: number
  credits?: ResetCredit[]
  updatedAt: number // epoch ms
  /** Claude only says whether some are left: no count, and they are used in Claude itself. */
  countUnknown?: boolean
  /** Epoch ms after which this answer no longer holds; nothing is shown past it. */
  validUntil?: number
}

/** Claude limits that bind one model (Fable, Opus, Sonnet), not the whole account. */
export const MODEL_SCOPED_LIMITS = new Set(['seven_day_opus', 'seven_day_sonnet', 'seven_day_overage_included'])

/** True while the account cannot answer: a window is full, it has not reset yet, and no extra usage covers it. */
export function usageLimited(u: AccountUsage | undefined, now = Date.now()): boolean {
  if (!u || u.isUsingOverage) return false
  const full = (w: UsageWindow | undefined): boolean => !!w && w.utilization >= 1 && w.resetsAt * 1000 > now
  if (full(u.fiveHour) || full(u.sevenDay)) return true
  if (u.windows?.some(full)) return true
  // A model's own weekly limit (Fable's) leaves the account usable with other models.
  return u.status === 'rejected' && !!u.resetsAt && u.resetsAt * 1000 > now && !MODEL_SCOPED_LIMITS.has(u.rateLimitType ?? '')
}

/** A window's utilization as of now: 0 once its reset time has passed. */
export function currentUtilization(w: UsageWindow | undefined, now = Date.now()): number | undefined {
  if (!w) return undefined
  return w.resetsAt && w.resetsAt * 1000 <= now ? 0 : w.utilization
}

export interface Account {
  /** Optional sign-in hint. Only native auth status supplies the actual email. */
  expectedEmail?:string
  id: string
  fastMode?: FastModeAvailability
  provider?: Provider
  label: string
  letter: string
  color: string
  /** 'cli' = the login the plain `claude` command already uses. 'profile' = own config dir and own keychain entry. */
  kind: 'cli' | 'profile'
  configDir: string | null
  email?: string
  orgName?: string
  orgId?: string
  accountUuid?: string
  subscriptionType?: string
  loggedIn: boolean
  /** Epoch ms when the provider's OAuth session reaches its hard renewal limit (Claude `loginExpiresAt`). */
  loginExpiresAt?: number
  checkedAt?: number
  models?: ModelOption[]
  usage?: AccountUsage
  /** Free limit resets the account can still use, with their expiry. */
  resetCredits?: ResetCredits
  loginPending?: boolean
  /** Non-secret device verification code & sign-in URL displayed while an OAuth device-code login is pending (Grok). */
  loginCode?: string
  loginUrl?: string
  error?: string
  /** This account's own cloud environment (env_…), for cloud sessions started from Relais. */
  cloudEnvId?: string
  defaultModel?: string
  defaultEffort?: Effort
  /** Public API billing metadata only. Credentials never belong to Account or state.json. */
  apiBalance?:{availableUsd:number;usageUsd:number;updatedAt:number;totalCreditsUsd?:number}
  apiSpending?:{weekStart:string;amountUsd:number;unpricedTokens:number;partial:boolean;updatedAt?:number;estimated:true}
  apiKeyLimits?:{dailyLimitUsd?:number|null;dailyRemainingUsd?:number|null;dailyUsageUsd?:number;requestsPerMinute?:number|null;tokensPerMinute?:number|null;updatedAt:number}
}

export type SessionStatus = 'idle' | 'starting' | 'running' | 'waiting' | 'error'
export interface BackgroundWorkState {count:number;tasks:{id:string;label:string}[];lastSignalAt?:number;unconfirmed?:boolean}

export interface SessionSummary {
  coordinatesPRs?: boolean
  /** Apex relaunches this conversation every time it opens. */
  launchRelaunch?: boolean
  revision?:number
  scheduledAccountId?:string
  pendingConfiguration?:boolean
  googleResume?:'suggested' | 'available'
  /** The organizer conversation this one is grouped under in navigation. */
  coordinatorId?:string
  pendingMessages?:{queued:number;unconfirmed:number}
  lastSignalAt?:number
  limit?:Pick<LimitInfo,'accountId'|'resetsAt'|'model'|'reserve'|'autoResume'|'resumeAt'>
  transition?:'switching'
  background?:BackgroundWorkState
  projectId?:string
  id: string
  unread?:boolean
  fastMode?: boolean
  fastModeStatus?: FastModeStatus
  provider?: Provider
  title: string
  cwd: string
  accountId: string | null
  accountRouting?: AccountRouting
  model?: string
  effort?: Effort
  permissionMode?: PermissionMode
  pinned: boolean
  /** Kept at the top of its own folder or group instead of the global Pinned section. */
  pinnedInFolder?: boolean
  categoryOverride?: ConversationFolderId
  archived: boolean
  lastActivityAt: number
  createdAt?: number
  source: 'relais' | 'desktop' | 'cli'
  hasTranscript: boolean
  status: SessionStatus
  heldElsewhere: boolean
}

export interface Prefs {
  hideEmptySystemFolders?:boolean
  claudeImportChoice?:'yes'|'later'|'no'
  /** Organizer conversations whose grouped conversations are shown. */
  expandedOrganizers?:string[]
  /** Explicitly folded groups, taking precedence over automatic reveal on selection/search. */
  collapsedOrganizers?:string[]
  setupCompleted?:boolean
  fallbackToChatGPT?:boolean
  sidebarWidth?:number
  sidebarAccountsCollapsed?:boolean
  /** Quick access above the conversation list: tools and a few conversations. */
  sidebarShortcuts?:SidebarShortcut[]
  /** The Pinned section is folded. Missing: open. */
  pinnedCollapsed?:boolean
  /** Modular opt-in feature toggles (all off on a fresh installation). */
  modules?:ModulePrefs
  conversationOrders?:ConversationOrders
  collapsedCategories?: CollapsedCategories
  customFolders?:ConversationFolder[]
  language?: 'fr' | 'en'
  /** Light, dark, or follow macOS (default). */
  appearance?: Appearance
  defaultAccountId?: string
  defaultModel: string
  defaultEffort: Effort
  defaultMode: PermissionMode
  antigravityDefaultMode?: PermissionMode
  lastCwd?: string
  recentCwds: string[]
  autoSwitch: boolean
  /** Claude hands long work to a background fork of the conversation and stays free to answer. Missing: on. */
  stayAvailable?: boolean
  /** Epoch ms until which automatic routing may use included quota up to 100 % (now + 24 h at most; missing/null/past = off). */
  fullQuotaUntil?: number | null
  /** Ask before connector actions that send, share or delete (see shared/guard.ts). */
  guardConnectors: boolean
  /** Missing or `important`: questions, errors, decisions and what the user asked for. `all`: every finished turn. */
  notifications?: 'important' | 'all'
  /** Suggested replies in the empty composer (Claude subscriptions). Missing: on. */
  promptSuggestions?: boolean
  /** Voice control (spec 2026-11-12-jarvis). Absent in old profiles: off with defaults. */
  jarvis?: import('./jarvis/types').JarvisPrefs
  /** Load Manager queue and remote-machine settings. */
  loadManager?: LoadSettings
}

// ---- Conversation items ----

export type Item =
  | {kind:'plan';id:string;steps:PlanStep[]}
  | { kind: 'user'; id: string; text: string; provider?: Provider; engineModel?: string; resumeRequest?:boolean; images?: number; attachments?: MessageImage[];files?:MessageFile[]; tokenUsage?: TokenUsage;timestamp?:number;delivery?:'queued'|'sent'|'unconfirmed' }
  | { kind: 'usage'; id: string; usage: TokenUsage; wholeTurn?: boolean }
  | { kind: 'text'; id: string; text: string; messageId?: string; phase?: 'progress' | 'final';model?:string }
  | { kind: 'thinking'; id: string; text: string }
  | { kind: 'tool'; id: string; name: string; toolKind?: string; location?: string; input: unknown; result?: string; isError?: boolean; done: boolean }
  | { kind: 'notice'; id: string; tone: 'info' | 'warn' | 'error'; text: string; fromConversation?: string; receivedAt?: number; relayState?:'dispatching'|'submitted'|'unconfirmed'; inboxRead?: boolean; includedInPrompt?: boolean }

/**
 * A patch upserts one item by id: merges its fields into the existing item, or appends it when it
 * carries a `kind` and no item has that id yet. A patch without `kind` for an unknown id is dropped.
 */
export type ItemPatch = { id: string; kind?: Item['kind'] } & Record<string, unknown>

export interface PermissionRequest {
  requestId: string
  toolName: string
  input: Record<string, unknown>
  description?: string
  suggestions?: unknown[]
  options?: import('./antigravity').AntigravityPermissionOption[]
  blockedPath?: string
  provider?: Provider
}

export interface LimitInfo {
  model?:string
  accountId: string
  message: string
  resetsAt?: number // epoch seconds
  lastPrompt?: string
  /** True when Apex paused proactively at the 90%/95% reserve cap rather than hitting 100%. */
  reserve?: boolean
  /** True when Apex Limit Manager armed an automatic resume as soon as credits reopen. */
  autoResume?: boolean
  /** Epoch seconds of the earliest expected reset across eligible accounts. */
  resumeAt?: number
}

export type SessionEvent =
  | {type:'background';state:BackgroundWorkState}
  | { type: 'items'; patches: ItemPatch[];clearDraft?:boolean }
  | { type: 'draft'; text: string | null; thinking: boolean }
  | { type: 'status'; status: SessionStatus }
  | { type: 'permission'; request: PermissionRequest }
  | { type: 'permission-cleared'; requestId: string }
  | { type: 'limit'; limit: LimitInfo | null }
  /** The engine's guess of the user's next message, shown in the empty composer. Null once it no longer applies. */
  | { type: 'suggestion'; text: string | null }
  /** `underWay`: the turn only started background work; what the user asked for is still to come. */
  | { type: 'turn-done'; isError: boolean; underWay?: true }

export interface ConversationSnapshot {
  preparedMission?: string
  summary?:SessionSummary
  revision?:number
  eventSequence?:number
  thinking?:boolean
  history?:HistoryState
  committedUserIds?:string[]
  background?:BackgroundWorkState
  id: string
  items: Item[]
  hiddenBefore: number
  status: SessionStatus
  draft: string | null
  pending: PermissionRequest[]
  limit: LimitInfo | null
  suggestion?: string
}

export type PermissionDecision =
  | { behavior: 'allow'; updatedInput?: Record<string, unknown>; remember?: boolean }
  | { behavior: 'deny'; message?: string }

export interface NewSessionInput {
  /** Internal orchestration metadata, established before the first native send. */
  coordinatorId?:string
  autoTitle?:string
  projectId?:string
  /** Written by the user in the Mac composer, not by an agent or a routine: its turn may end with a suggested reply. */
  byUser?:boolean
  fastMode?: boolean
  /** Chosen by the window so it can listen to the conversation before it starts. */
  id?: string
  categoryOverride?: ConversationFolderId
  cwd: string
  accountId: string
  accountRouting?: AccountRouting
  model: string
  effort: Effort
  permissionMode: PermissionMode
}

export interface SessionPatch {
  fastMode?: boolean
  /** Null clears the manual choice and resumes automatic classification. */
  categoryOverride?: ConversationFolderId | null
  title?: string
  pinned?: boolean
  pinnedInFolder?: boolean
  archived?: boolean
  accountId?: string
  accountRouting?: AccountRouting
  model?: string
  effort?: Effort
  permissionMode?: PermissionMode
}

/** Stop/Escape interrupts the response only; `local` also stops the conversation's local background work. */
export type InterruptScope='foreground'|'local'

export interface ImageAttachment {
  mediaType: string
  base64: string
}
export interface MessageImage { url: string; width: number; height: number }

export interface BootState {
  vaultRequests?:VaultRequest[]
  eventCursor?:number
  projects?:ApexProject[]
  recovery?:RecoveryView
  routines?:RoutinesView
  updates?:UpdateView
  githubBridge?:import('./githubBridge').GitHubBridgeSnapshot
  accounts: Account[]
  prefs: Prefs
  sessions: SessionSummary[]
  claudeVersion: string | null
  claudeBin: string | null
  codexBin?: string | null
  dataDir: string
  /** Working folder for a new conversation without a project (~/Claude when it exists). */
  newConversationCwd?: string | null
  commonRulesPath?: string
  testWallet?: TestWalletInfo
  testWalletError?: string
}

export type Appearance = 'system' | 'light' | 'dark'
export const APPEARANCES: readonly Appearance[] = ['system', 'light', 'dark']
export function isAppearance(value: unknown): value is Appearance { return typeof value === 'string' && (APPEARANCES as readonly string[]).includes(value) }

export interface TestWalletInfo { address: string; portfolioUrl: string }

export interface RecurringTask {
  id: string
  name: string
  source: 'cloud' | 'local'
  enabled: boolean | null
  accountId?: string
  cron?: string
  timezone?: string
  nextRunAt?: string
  lastRunAt?: string
  lastStatus?: string
  description?: string
  path?: string
}

export interface RoutineSnapshot { tasks: RecurringTask[]; checkedAt: number }

export type RelaisEvent = (
  | {type:'projects';projects:ApexProject[]}
  | {type:'unread';sessionId:string;unread:boolean}
  | {type:'updates';view:UpdateView}
  | {type:'recovery';view:RecoveryView}
  | {type:'routines';view:RoutinesView}
  | {type:'load-manager';view:LoadView}
  | {type:'cloud-tasks';sessionId:string;snapshot:import('./cloudTasks').CloudTaskSnapshot}
  | {type:'github-bridge';snapshot:import('./githubBridge').GitHubBridgeSnapshot}
  | {type:'test-wallet';wallet?:TestWalletInfo;error?:string}
  | {type:'vault';count:number}
  | {type:'vault-requests';requests:VaultRequest[]}
  | {type:'engine';claudeVersion:string|null}
  | { type: 'session'; sessionId: string; event: SessionEvent;sequence?:number;revision?:number }
  | { type: 'catalog'; sessions: SessionSummary[] }
  /** Windows only: what changed since the list this window has. The main process keeps using `catalog`. */
  | ({ type: 'catalog-changes' } & import('./catalogChanges').CatalogChanges)
  | { type: 'accounts'; accounts: Account[] }
  | { type: 'prefs'; prefs: Prefs }
  | { type: 'open-session'; sessionId: string }
  /** A screen asked for by voice, in the main window only. */
  | { type: 'open-place'; place: import('./jarvisOrders').JarvisPlace; id?: string }
  | { type: 'browser'; sessionId: string; state: BrowserState; reveal?: boolean }
  | {type:'browser-focus';sessionId:string;target:'address'|'find'|'conversations'|'page'}
  | { type: 'session-removed'; sessionId: string }
) & {cursor?:number}

export interface BrowserTab {
  id: string
  title: string
  url: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  error?: string
  zoom?:number
  find?:BrowserFind
}
export interface BrowserState { tabs: BrowserTab[]; activeTabId: string | null;downloads?:BrowserDownload[] }
export type BrowserAction =
  | { kind: 'navigate'; url: string; tabId?: string }
  | { kind: 'new'; url?: string }
  | { kind: 'activate' | 'close'; tabId: string }
  | { kind: 'back' | 'forward' | 'reload' }
  | {kind:'find';query:string;next?:boolean;forward?:boolean}
  | {kind:'stopFind'}
  | {kind:'focusPage'}
  | {kind:'zoom';direction:-1|0|1}
  | {kind:'download';id:string;action:BrowserDownloadAction}
