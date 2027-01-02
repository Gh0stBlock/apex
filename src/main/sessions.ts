// Live conversations. Each conversation that is talking has one claude process, started with the
// account, model, effort and mode chosen for it. Changing account or effort restarts the process on
// the same transcript (--resume) at the next message; model and mode change in place.
//
// Invariants:
// - At most one process per conversation: every (re)start goes through `r.starting`, set before the
//   first await, and a process asked to stop is never reused.
// - A limit is declared only when a turn actually failed on it (never on a warning, never while extra
//   usage covers the request), and only the prompt of that failed turn is ever sent again.

import { randomUUID } from 'node:crypto'
import { attentionText, doneText, errorText, isDecision, type ConversationNotificationKind } from './notificationText'
import { existsSync,statSync } from 'node:fs'
import {stat} from 'node:fs/promises'
import { GUARDED_RULES } from '../shared/guard'
import { isSignInError } from '../shared/authErrors'
import {automaticTaskApproval} from '../shared/taskApprovals'
import {promptWithProjectContext} from '../shared/projects'
import { applyPatches,buildIndex,normalizeEntry } from '../shared/transcript'
import {insertPendingUsers,mergeTimelineTail} from '../shared/timeline'
import {
  PERMISSION_MODES,
  providerOf,
  isApiAccount,
  PROVIDER_LABELS,
  usageLimited,
  type Account,
  type BackgroundWorkState,
  type ConversationSnapshot,
  type Effort,
  type ImageAttachment,
  type InterruptScope,
  type Item,
  type ItemPatch,
  type LimitInfo,
  type NewSessionInput,
  type PermissionDecision,
  type PermissionMode,
  type PermissionRequest,
  type RelaisEvent,
  type SessionEvent,
  type SessionPatch,
  type SessionStatus,
  type SessionSummary
} from '../shared/types'
import type { Accounts } from './accounts'
import { ClaudeProcess, type SpawnSpec } from './claudeProcess'
import { childEnv, claudeBin } from './env'
import { foreignHolders, type Holder } from './liveRegistry'
import type { Store } from './store'
import { readConversation,readConversationSince,type TranscriptMark } from './transcripts'
import { sharedInstructions } from './instructions'
import { EngineQueue } from './engineQueue'
import {availabilityInstructions,availabilityMode,handsOver,type AvailabilityMode} from '../shared/availability'
import { ImageStore } from './images'
import {claudeModelTokens, claudeTokens, maxTokens, sumTokens, tokenDelta, zeroTokens, type TokenUsage} from '../shared/tokenUsage'
import {fastModeAvailable, nativeFastMode, supportsFastMode, type FastModeStatus} from '../shared/fastMode'
import {confirmedMessageReceipts,type MessageReceipt} from '../shared/pendingMessages'
import {promptWithFiles,type MessageFile,type LocalMessageFile} from '../shared/fileAttachments'
import {historyLimit,MAX_HISTORY_ITEMS,type ConversationOpenOptions} from '../shared/history'
import {isGrokProvider} from '../shared/grok'
import {abliterationCliModel} from '../shared/abliteration'
import {experientialCliModel} from '../shared/experiential'
import {modelEffort} from '../shared/accountModels'
import {accountReserveState,isFullQuotaActive,planSend,providerReserveStatus,routeProviderAccount,type AccountRouteCandidate} from '../shared/quota'
import {RESUME_INTERRUPTED_PROMPT} from '../shared/recovery'
import {QuotaHeldError,type Parking,type ReservePauseInput} from './limitManager'
import {DraftThrottle} from './draftThrottle'
import {boundedAdd,boundedSet,fullQuotaOverageNotice,Interruptions,pauseWindow,reserveAttachmentsError,reserveDetail,reservePauseNotice,sentUserItem,type UserItem} from './engineRuntime'

const IDLE_STOP_MS = 5 * 60 * 1000
/** A suggested reply is a few words. Anything longer is not one, and could not be read in the empty composer. */
const MAX_SUGGESTION = 300
const VALID_MODES = new Set<string>(PERMISSION_MODES.map((m) => m.value))

interface Prompt {
  startedAt?:number
  files?:MessageFile[]
  id?: string
  text: string
  images: ImageAttachment[]
}
export interface ClaudeExhaustion {
  id:string
  accountId:string
  failedAccounts:ReadonlySet<string>
  prompt:{text:string;images:ImageAttachment[];files?:MessageFile[]}
  valid:()=>boolean
}

/** `fresh`: never written to the engine, so its own id is still free. */
interface UnreadMessage {id:string;content:string|unknown[];skipSuggestion:boolean;byUser:boolean;fresh?:boolean}
/** Calls the CLI can let go on without the turn, although it lists no task for them. */
const DETACHABLE=/^(?:mcp__.+|WebFetch|WebSearch)$/
/** Most local calls end sooner: only a longer one is worth moving. */
const CALL_PATIENCE_MS=2000
/** First CLI version that moves all of DETACHABLE to the background for a message to read `now`. */
const DETACH_VERSION=[2,1,287]
const detaches=(version:string|undefined):boolean=>{
  const parts=(version ?? '').split('.').map(part=>parseInt(part,10) || 0)
  for(let at=0;at<3;at++)if(parts[at]!==DETACH_VERSION[at])return (parts[at] ?? 0)>DETACH_VERSION[at]
  return true
}

interface Runtime {
  nativeSettingsUncertain?:boolean
  seenResults?:Set<string>
  liveItems?:Item[]
  liveIndex?:Map<string,number>
  evictRefused?:{lastActivity:number;stamp:string}
  /** Sends on their way. Across their waits nothing else says that this runtime is in use. */
  sends?:number
  finalCandidateIds?:string[]
  receiptCheck?:Promise<void>
  receiptStamp?:string
  /** Transcript end taken when nothing awaited a receipt, before the oldest message now awaiting one was sent. */
  receiptFrom?:TranscriptMark
  sendCancelEpoch?:number
  /** Visible messages written to the CLI but not yet echoed in its native transcript. Never replayed. */
  pendingVisible?:Map<string,Extract<Item,{kind:'user'}>>
  confirmedVisibleIds?:Map<string,string>
  sentMessages?:Map<string,Extract<Item,{kind:'user'}>>
  manuallyInterrupted?:boolean
  fastModeStatus?: FastModeStatus
  fastModeUncertain?: boolean
  modelUsageLast?: TokenUsage
  streamingMessageId?: string
  streamingModel?:string
  streamingUsage?: TokenUsage
  streamingTotals?: Map<string, TokenUsage>
  lastUsagePromptId?: string
  id: string
  proc: ClaudeProcess | null
  procAccountId: string | null
  procEffort?: Effort
  procModel?:string
  procAvailability?:AvailabilityMode
  starting: Promise<ClaudeProcess> | null
  cancelStart: boolean
  status: SessionStatus
  pending: Map<string, PermissionRequest>
  draft: string | null
  thinking: boolean
  /** The CLI's guess of the user's next message, valid until the conversation moves on. */
  suggestion?: string
  lastActivity: number
  backgroundTasks: number
  backgroundTaskIds: Set<string>
  backgroundLabels?:Map<string,string>
  backgroundSignalAt?:number
  backgroundUnconfirmed?:boolean
  /** The main thread has a turn under way; false while only background work runs. */
  turnActive?:boolean
  /** Messages the engine has not read yet, and the main thread's steps they would wait for. */
  unread?:Map<string,UnreadMessage>
  blocking?:Set<string>
  /** Tool calls of the main thread without a result yet, by name, and when the latest one was asked for. */
  calls?:Map<string,string>
  callsAt?:number
  /** The model is writing: nothing may cut it. */
  writing?:boolean
  unreadTimer?:ReturnType<typeof setTimeout>
  /** One message is going past the running calls; `native` once it is on its way. No other may reach the engine then. */
  passing?:{native?:string}
  /** Messages kept here meanwhile, in order. */
  kept?:UnreadMessage[]
  queue?:EngineQueue
  /** Messages sent again under a new native id, mapped to the one the user sees. */
  resent?:Map<string,string>
  /** This engine reads usage apart from its turn: messages and interrupts sent after the request do not wait. */
  usageDetached?:boolean
  /** Accounts.signIn() when this engine started. */
  procSignIn?:string
  engineVersion?:string
  /** The engine says itself when it reads a message (`command_lifecycle`). */
  reportsReads?:boolean
  /** This turn gave its work to a background fork: its end is not the end of the work. */
  handedOver?:boolean
  /** The last turn ended that way: the reply it suggests would come too early. */
  underWay?:boolean
  limit: LimitInfo | null
  /** Prompts sent by Relais whose turn has not ended yet. */
  outstanding: Prompt[]
  /** The prompt whose turn failed on a limit: the only one "continue on another account" resends. */
  failedPrompt: Prompt | null
  limitHit: boolean
  autoPending:boolean
  autoResumeInterrupted?:boolean
  reservePausing?:boolean
  autoInFlight?:Promise<void>
  autoHandoverPending?:boolean
  autoEpoch:number
  failedAccounts:Set<string>
  turn: number
}

export interface CatalogLike {
  summary(id: string): SessionSummary | undefined
  transcriptPath(id: string): string | undefined
}

export interface SessionDeps {
  store: Store
  accounts: Accounts
  catalog: CatalogLike
  emit: (e: RelaisEvent) => void
  catalogChanged: () => void
  notify: (title: string, body: string, sessionId: string, kind: ConversationNotificationKind) => void
  shouldNotify: (sessionId: string) => boolean
  // Replaceable in tests.
  spawn?: (spec: SpawnSpec) => ClaudeProcess
  resolveBin?: () => Promise<string | null>
  envFor?: (configDir: string | null) => Promise<NodeJS.ProcessEnv>
  /** Extra variables of the Load Manager for this conversation's commands. */
  loadEnv?: (conversationId: string) => Record<string, string>
  holders?: (own: Set<number>,maxAgeMs?:number) => Promise<Map<string, Holder>>
  browserMcp?: (conversationId: string, accountId: string) => Promise<Record<string, unknown> | string>
  onPoolExhausted?:(failure:ClaudeExhaustion)=>Promise<boolean>
  onReservePause?:(input:ReservePauseInput)=>void
  onCancelLimitPause?:(id:string)=>void
  projectContext?:(id:string)=>string|undefined
  fileContext?:(files:MessageFile[])=>Promise<LocalMessageFile[]>
  eventSequence?:(id:string)=>number
  /** Live active-conversation counts by account for load-aware routing. Absent or undefined: legacy routing. */
  activeAccounts?:(excludeId?:string)=>ReadonlyMap<string,number>|undefined
}

/**
 * Settings given to one claude process on top of the shared ~/.claude/settings.json:
 * - `ask` rules for connector actions that send, share or delete (they hold even in bypass mode);
 * - the account's own cloud environment, since the shared file can only name one.
 */
export function processSettings(account: Account, guard: boolean, fastMode = false): Record<string, unknown> {
  // Explicit false also overrides an externally enabled user/project fastMode preference.
  const s: Record<string, unknown> = {fastMode}
  if (guard) s.permissions = { ask: GUARDED_RULES }
  if (account.cloudEnvId) s.remote = { defaultEnvironmentId: account.cloudEnvId }
  return s
}

export const HELD_MESSAGE =
  'Cette conversation tourne en ce moment dans une autre app (l’app Claude ou un terminal). Ferme-la là-bas, ou crée une copie ici pour continuer sans risque.'

/** Listed by an engine whose usage reads hold nothing up (Claude Code 2.1.355). */
const DETACHED_USAGE='get_usage_detached_v1',USAGE_WAIT_MS=10_000

export class SessionManager {
  private images: ImageStore
  private runtimes = new Map<string, Runtime>()
  private drafts = new DraftThrottle((id, draft) => this.ev(id, draft))
  private reaper: NodeJS.Timeout
  private receiptTimer?:NodeJS.Timeout
  private receiptBatch:Promise<void>|undefined
  private held = new Set<string>()
  private closing=false
  private settingsChanges = new Map<string,Promise<void>>()
  private interruptions = new Interruptions()
  private spawnProc: (spec: SpawnSpec) => ClaudeProcess
  private resolveBin: () => Promise<string | null>
  private envFor: (configDir: string | null) => Promise<NodeJS.ProcessEnv>
  private holders: (own: Set<number>,maxAgeMs?:number) => Promise<Map<string, Holder>>

  constructor(private deps: SessionDeps) {
    this.images = new ImageStore(deps.store.dir)
    this.spawnProc = deps.spawn ?? ((spec) => new ClaudeProcess(spec))
    this.resolveBin = deps.resolveBin ?? claudeBin
    this.envFor = deps.envFor ?? childEnv
    this.holders = deps.holders ?? ((own,maxAgeMs) => foreignHolders(own,maxAgeMs))
    this.reaper = setInterval(() => this.reapIdle(), 60 * 1000)
    for(const [id,record] of Object.entries(deps.store.state.sessions))if(!record.deleted && record.provider!=='codex' && record.provider!=='antigravity' && !isGrokProvider(record.provider) && record.outgoingMessages?.length)this.rt(id)
  }

  // ---- runtime bookkeeping ----

  private rt(id: string): Runtime {
    let r = this.runtimes.get(id)
    if (!r) {
      r = {
        id,
        proc: null,
        procAccountId: null,
        starting: null,
        cancelStart: false,
        status: 'idle',
        pending: new Map(),
        draft: null,
        thinking: false,
        lastActivity: Date.now(),
        backgroundTasks: 0,
        backgroundTaskIds: new Set(),
        limit: null,
        outstanding: [],
        failedPrompt: null,
        limitHit: false,
        autoPending:false,
        autoEpoch:0,
        failedAccounts:new Set(),
        turn: 0
      }
      this.runtimes.set(id, r)
      const recovered=this.deps.store.session(id).outgoingMessages ?? []
      if(recovered.length){this.scheduleReceiptCheck();r.pendingVisible=new Map(recovered.map(item=>[item.id,{...item,delivery:'unconfirmed'}]));r.sentMessages=new Map(recovered.map(item=>[item.id,item]))}
    }
    return r
  }

  statusOf(id: string): SessionStatus {
    return this.runtimes.get(id)?.status ?? 'idle'
  }

  fastModeStatus(id: string): FastModeStatus | undefined {
    return this.runtimes.get(id)?.fastModeStatus
  }

  /** Conversations with a runtime, or held by another app: their summary can change without the store. */
  liveIds(): string[] {
    return [...this.runtimes.keys(), ...this.held]
  }

  isHeld(id: string): boolean {
    return this.held.has(id)
  }

  ownPids(): Set<number> {
    const s = new Set<number>()
    for (const r of this.runtimes.values()) if (r.proc?.alive && r.proc.pid) s.add(r.proc.pid)
    return s
  }

  processOwners():ReadonlyMap<number,string> {
    return new Map([...this.runtimes.values()].filter(runtime=>runtime.proc?.alive && runtime.proc.pid).map(runtime=>[runtime.proc!.pid!,runtime.id]))
  }

  /** Refreshes which conversations another claude process holds right now. Returns true on change. */
  async refreshHeld(): Promise<boolean> {
    let holders:Map<string,Holder>
    try{holders=await this.holders(this.ownPids())}catch{return false} // Retain known locks when observation fails.
    const next = new Set(holders.keys())
    const changed = next.size !== this.held.size || [...next].some((id) => !this.held.has(id))
    this.held = next
    return changed
  }

  private ev(id: string, event: SessionEvent): void {
    this.deps.emit({ type: 'session', sessionId: id, event })
  }

  private items(id: string, patches: ItemPatch[],clearDraft=false): void {
    if(!patches.length)return
    const r=this.rt(id);r.liveItems ??=[];r.liveIndex ??=new Map()
    applyPatches(r.liveItems,r.liveIndex,patches)
    if(r.liveItems.length>1000){r.liveItems=r.liveItems.slice(-800);r.liveIndex=buildIndex(r.liveItems)}
    this.ev(id, { type: 'items', patches,...(clearDraft?{clearDraft:true}:{}) })
  }

  private notice(id: string, tone: 'info' | 'warn' | 'error', text: string): void {
    this.items(id, [{ id: `n-${randomUUID()}`, kind: 'notice', tone, text }])
  }

  private clearLimit(r: Runtime): void {
    if (!r.limit) return
    r.limit = null
    this.ev(r.id, { type: 'limit', limit: null })
  }

  private setStatus(r: Runtime, status: SessionStatus): void {
    if (r.status === status) return
    r.status = status
    if (status === 'running') this.setSuggestion(r, undefined)
    this.ev(r.id, { type: 'status', status })
  }

  private setSuggestion(r: Runtime, text: string | undefined): void {
    if (r.suggestion === text) return
    r.suggestion = text
    this.ev(r.id, { type: 'suggestion', text: text ?? null })
  }

  /** Suggested replies spend a little quota: only on a subscription that still has some to spare. */
  private suggests(account: Account, model: string | undefined): boolean {
    if (this.deps.store.state.prefs.promptSuggestions === false || isApiAccount(account)) return false
    const { tier } = accountReserveState(account, model ?? 'default')
    return tier === 'under_reserve' || tier === 'unknown'
  }

  private flushDraft(r: Runtime): void {
    this.drafts.now(r.id, { type: 'draft', text: r.draft, thinking: r.thinking })
  }

  private scheduleDraft(r: Runtime): void {
    this.drafts.schedule(r.id, { type: 'draft', text: r.draft, thinking: r.thinking })
  }

  private meta(id: string): SessionSummary {
    const m = this.deps.catalog.summary(id)
    if (!m) throw new Error('Conversation introuvable')
    return m
  }

  private accountFor(meta: SessionSummary): Account {
    const account = this.deps.accounts.get(meta.accountId) ?? (isApiAccount(meta)?undefined:this.deps.accounts.defaultAccount(meta.provider ?? 'claude'))
    if (!account) throw new Error('Aucun compte : ajoute un compte dans Relais (Comptes, en bas à gauche).')
    return account
  }

  private isBusy(r: Runtime): boolean {
    return r.status === 'running' || r.status === 'waiting' || r.status === 'starting' || !!r.starting || (!!r.proc?.alive && (r.backgroundTasks > 0 || [...(r.pendingVisible?.values() ?? [])].some(item=>item.delivery==='queued')))
  }

  backgroundState(id:string):BackgroundWorkState|undefined {
    const r=this.runtimes.get(id)
    if(!r || (!r.backgroundSignalAt && !r.backgroundTasks))return undefined
    return {count:r.backgroundTasks,tasks:[...r.backgroundTaskIds].slice(0,20).map(id=>({id,label:r.backgroundLabels?.get(id) ?? `Task ${id}`})),lastSignalAt:r.backgroundSignalAt,...(r.backgroundUnconfirmed?{unconfirmed:true}:{})}
  }
  activityMeta(id:string):Pick<SessionSummary,'pendingMessages'|'lastSignalAt'|'limit'|'pendingConfiguration'> {
    const runtime=this.runtimes.get(id)
    if(!runtime)return {}
    const messages=[...(runtime.pendingVisible?.values() ?? [])]
    const record=this.deps.store.session(id),prefs=this.deps.store.state.prefs,api=isApiAccount(this.deps.accounts.get(runtime.procAccountId))
    // Compare with the effective choice (the catalog's fallback), not an absent saved field.
    const selected={model:record.model ?? prefs.defaultModel,effort:record.effort ?? prefs.defaultEffort}
    const pendingConfiguration=!!runtime.proc?.usable && this.isBusy(runtime) && ((api && runtime.procModel!==selected.model) || runtime.procEffort!==selected.effort || runtime.nativeSettingsUncertain===true)
    return {pendingConfiguration,pendingMessages:{queued:messages.filter(item=>item.delivery==='queued').length,unconfirmed:messages.filter(item=>item.delivery==='unconfirmed').length},lastSignalAt:runtime.lastActivity,...(runtime.limit?{limit:{accountId:runtime.limit.accountId,resetsAt:runtime.limit.resetsAt,model:runtime.limit.model}}:{})}
  }
  private backgroundChanged(r:Runtime):void {
    r.backgroundSignalAt=Date.now()
    this.ev(r.id,{type:'background',state:this.backgroundState(r.id)!});this.deps.catalogChanged()
  }
  /** Messages still waiting for their echo in the transcript: the durable outbox and the live ones, once each. */
  private awaiting(r:Runtime,outgoing=this.deps.store.session(r.id).outgoingMessages):UserItem[] {
    return [...new Map([...(outgoing ?? []),...(r.pendingVisible?.values() ?? [])].map(item=>[item.id,item])).values()]
  }
  private awaitsReceipt(r:Runtime):boolean {
    return !!(r.pendingVisible?.size || this.deps.store.session(r.id).outgoingMessages?.length)
  }
  private acknowledgeRead(r:Runtime,read:{items:Item[];userIds:readonly string[]},awaiting:UserItem[]):void {
    const again=read.userIds.flatMap(nativeId=>{const clientId=r.resent?.get(nativeId);return clientId && awaiting.some(item=>item.id===clientId)?[{clientId,nativeId}]:[]})
    const others=awaiting.filter(item=>!again.some(receipt=>receipt.clientId===item.id))
    this.acknowledgeVisible(r,[...again,...confirmedMessageReceipts(read.items,read.userIds,others,[...(r.sentMessages?.values() ?? awaiting)])])
  }
  private acknowledgeVisible(r:Runtime,receipts:readonly MessageReceipt[]):void {
    let changed=false
    for(const {clientId:id,nativeId} of receipts) {
      this.rememberConfirmed(r,id,nativeId)
      const pending=r.pendingVisible?.get(id)
      if(pending){r.pendingVisible!.delete(id);this.items(r.id,[{...pending,delivery:'sent'}]);changed=true}
    }
    this.deps.store.confirmOutgoingMessages(r.id,new Set(receipts.map(receipt=>receipt.clientId)))
    if(changed)this.deps.catalogChanged()
  }
  private confirmVisibleMessages(r:Runtime,force=true):Promise<void> {
    if(r.receiptCheck)return r.receiptCheck
    if(!this.awaitsReceipt(r))return Promise.resolve()
    const task=(async()=>{
      try {
        const path=this.deps.catalog.transcriptPath(r.id)
        if(!path)return
        const info=await stat(path),stamp=`${path}:${info.size}:${info.mtimeMs}`
        if(!force && r.receiptStamp===stamp)return
        // A just-sent message echoes after the mark taken before it: read that tail, or everything when it cannot decide.
        const tail=r.receiptFrom?.path===path?await readConversationSince(r.receiptFrom,info,this.images):undefined
        const read=tail ?? await readConversation(path,this.images)
        if(this.runtimes.get(r.id)!==r || this.closing)return
        r.receiptStamp=stamp
        this.acknowledgeRead(r,read,this.awaiting(r))
      }catch { /* Missing/partial history never confirms a queued send or triggers a replay. */ }
    })().finally(()=>{if(r.receiptCheck===task)r.receiptCheck=undefined})
    r.receiptCheck=task
    return task
  }
  private scheduleReceiptCheck(): void {
    if (this.closing || this.receiptTimer) return
    this.receiptTimer = setTimeout(async () => {
      this.receiptTimer = undefined
      try { await this.reconcilePendingReceipts() }
      finally { if ([...this.runtimes.values()].some(r => this.awaitsReceipt(r))) this.scheduleReceiptCheck() }
    }, 5000)
    this.receiptTimer.unref()
  }

  /** Read-only receipt reconciliation, coalesced and sequential across conversations. Never sends prompts. */
  reconcilePendingReceipts():Promise<void> {
    if(this.receiptBatch)return this.receiptBatch
    if(this.closing)return Promise.resolve()
    const task=(async()=>{for(const runtime of this.runtimes.values())if(this.awaitsReceipt(runtime) && !this.closing)await this.confirmVisibleMessages(runtime,false)})().finally(()=>{if(this.receiptBatch===task)this.receiptBatch=undefined})
    this.receiptBatch=task
    return task
  }
  /** Where the transcript ends now (before a send): its echo can only be written after this point. */
  private transcriptMark(id:string):TranscriptMark|undefined {
    const path=this.deps.catalog.transcriptPath(id)
    if(!path)return undefined
    try{const info=statSync(path);return {path,ino:info.ino,size:info.size}}catch{return {path,ino:0,size:0}} // Not written yet: read it all.
  }
  private rememberConfirmed(r:Runtime,id:string,nativeId=id):void {
    boundedSet(r.confirmedVisibleIds ??=new Map(),id,nativeId,1024)
  }

  // ---- reading ----

  async snapshot(id: string,options:ConversationOpenOptions={}): Promise<ConversationSnapshot> {
    const limit=historyLimit(options.limit)
    const rec = this.deps.store.session(id)
    let path = this.deps.catalog.transcriptPath(id)
    let copyNote: string | null = null
    if (!path && rec.forkOf) {
      path = this.deps.catalog.transcriptPath(rec.forkOf)
      copyNote = 'Copie : l’historique ci-dessus sera repris dans cette conversation au premier message.'
    }
    let read:Awaited<ReturnType<typeof readConversation>> = path ? await readConversation(path, this.images,limit) : { items: [], hiddenBefore: 0, cutOff: false,userIds:[] }
    let r = this.runtimes.get(id)
    const currentRec = this.deps.store.session(id)
    if (!r && currentRec.outgoingMessages?.length) r = this.rt(id)
    // A queued prompt can be consumed while the bounded file read is in flight. Read once more to
    // obtain its actual position; a transport echo alone must not move the preceding response.
    if(path && r && currentRec.outgoingMessages?.some(item=>item.delivery==='queued' && r!.confirmedVisibleIds?.has(item.id) && !read.userIds.includes(r!.confirmedVisibleIds.get(item.id)!)))read=await readConversation(path,this.images,limit)
    const recordedIds=new Set(read.userIds)
    let committed=recordedIds
    if (r) {
      const awaiting=this.awaiting(r,currentRec.outgoingMessages)
      this.acknowledgeRead(r,read,awaiting)
      committed=new Set([...read.userIds,...[...(r.confirmedVisibleIds ?? [])].filter(([,nativeId])=>recordedIds.has(nativeId)).map(([clientId])=>clientId)])
      read.items=mergeTimelineTail(read.items,r.liveItems ?? [],committed,!read.hiddenBefore && !read.cutOff)
      read.items=insertPendingUsers(read.items,awaiting.map(item=>r!.confirmedVisibleIds?.has(item.id)?{...item,delivery:'sent'}:item),committed)
      const notPositioned=new Set((this.deps.store.session(id).outgoingMessages ?? []).filter(item=>!!r!.proc?.alive && r!.pendingVisible?.get(item.id)?.delivery!=='unconfirmed' && item.delivery==='queued' && !committed.has(item.id)).map(item=>item.id))
      read.items=read.items.map(item=>item.kind==='user' && notPositioned.has(item.id)?{...item,delivery:'queued' as const}:item)
    }
    const recordedUsage = currentRec.tokenUsageByPrompt ?? (currentRec.forkOf ? this.deps.store.session(currentRec.forkOf).tokenUsageByPrompt : undefined)
    for (const item of read.items) if (item.kind === 'user' && recordedUsage?.[item.id]) item.tokenUsage = recordedUsage[item.id]
    const liveUsage = r ? this.currentStreamingUsage(r) : undefined
    if (liveUsage) read.items.push({id: `usage:turn:${liveUsage.promptId}`, kind: 'usage', wholeTurn: true, usage: liveUsage.usage})
    if (read.cutOff) read.items.unshift({ id: 'cut', kind: 'notice', tone: 'info', text: 'Début de l’historique non affiché (conversation très longue).' })
    if (copyNote) read.items.push({ id: 'copy-note', kind: 'notice', tone: 'info', text: copyNote })
    return {
      id,
      eventSequence:this.deps.eventSequence?.(id),
      thinking:r?.thinking ?? false,
      history:{limit,hasMore:read.hiddenBefore>0 && limit<MAX_HISTORY_ITEMS,limited:read.cutOff || (read.hiddenBefore>0 && limit>=MAX_HISTORY_ITEMS)},
      background:this.backgroundState(id),
      // A live echo is not proof that this disk snapshot contains the message yet.
      committedUserIds:[...committed],
      items: read.items,
      hiddenBefore: read.hiddenBefore,
      status: r?.status ?? 'idle',
      draft: r?.draft ?? null,
      pending: r ? [...r.pending.values()] : [],
      limit: r?.limit ?? null,
      ...(r?.suggestion ? { suggestion: r.suggestion } : {})
    }
  }

  // ---- starting and sending ----

  async startSession(input: NewSessionInput, text: string, images: ImageAttachment[],files:MessageFile[]=[],valid?:()=>boolean,messageId?:string,parking:Parking='typed'): Promise<string> {
    if(this.closing)throw new Error('Apex est en cours de fermeture.')
    if(valid && !valid())throw new Error('Création de conversation annulée.')
    if (!existsSync(input.cwd)) throw new Error(`Le dossier ${input.cwd} n’existe pas`)
    if (!this.deps.accounts.get(input.accountId)) throw new Error('Choisis un compte')
    const account=this.deps.accounts.get(input.accountId)!
    if(isApiAccount(account)) {
      if(!account.models?.some(model=>model.value===input.model))throw Error('Choisis un modèle disponible sur ce compte API.')
      input={...input,effort:modelEffort(account,input.model,input.effort)}
    }
    if(input.fastMode!==undefined && typeof input.fastMode!=='boolean') throw new Error('Choix du mode rapide invalide')
    if(input.fastMode===true && !fastModeAvailable(this.deps.accounts.get(input.accountId),input.model)) throw new Error('Le mode rapide n’est pas disponible pour ce compte et ce modèle.')
    const fresh =
      typeof input.id === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.id) &&
      !this.deps.store.state.sessions[input.id] &&
      !this.deps.catalog.transcriptPath(input.id)
    const id = fresh ? (input.id as string) : randomUUID()
    const now = Date.now()
    this.deps.store.patchSession(id, {
      createdInRelais: true,
      provider:providerOf(account),
      projectId:input.projectId,
      coordinatorId:input.coordinatorId,
      autoTitle:input.autoTitle,
      autoTitlePending: !input.autoTitle,
      categoryOverride: input.categoryOverride,
      cwd: input.cwd,
      accountId: input.accountId,
      ...(providerOf(account)==='claude' && input.accountRouting?{accountRouting:input.accountRouting}:{}),
      model: input.model,
      effort: input.effort,
      permissionMode: input.permissionMode,
      fastMode:input.fastMode===true,
      createdAt: now,
      lastActivityAt: now,
      firstPrompt: text.slice(0, 500)
    })
    this.deps.store.rememberCwd(input.cwd)
    this.deps.catalogChanged()
    try {
      await this.send(id, text, images,false,files,valid,messageId,input.byUser,parking)
    } catch (e) {
      if (!this.deps.catalog.transcriptPath(id) && !this.deps.store.session(id).outgoingMessages?.length) {
        this.runtimes.get(id)?.proc?.kill()
        delete this.deps.store.state.sessions[id]
        this.deps.store.save()
        this.runtimes.delete(id)
        this.deps.catalogChanged()
      }
      throw e
    }
    return id
  }

  async send(id: string, text: string, images: ImageAttachment[] = [],automatic=false,files:MessageFile[]=[],valid?:()=>boolean,messageId?:string,byUser=false,parking:Parking='typed'): Promise<void|'parked'|'unconfirmed'> {
    await this.interruptions.afterLocalStop(id)
    if(valid && !valid())throw new Error('Envoi annulé.')
    const r = this.rt(id)
    r.sends=(r.sends ?? 0)+1
    try{return await this.sendOn(r,id,text,images,automatic,files,valid,messageId,byUser,parking)}finally{r.sends--}
  }
  private async sendOn(r:Runtime,id:string,text:string,images:ImageAttachment[],automatic:boolean,files:MessageFile[],valid:(()=>boolean)|undefined,messageId:string|undefined,byUser:boolean,parking:Parking): Promise<void|'parked'|'unconfirmed'> {
    if (!text.trim() && !images.length && !files.length) return
    if(files.length && !this.deps.fileContext)throw new Error('Pièces jointes indisponibles dans ce moteur.')
    const sendingAccount=this.accountFor(this.meta(id))
    if(isApiAccount(sendingAccount) && images.length && !sendingAccount.models?.find(option=>option.value===this.meta(id).model)?.inputModalities?.includes('image'))throw Error('Ce modèle API accepte le texte uniquement. Choisis un modèle avec images.')
    if(this.closing) throw new Error('Apex est en cours de fermeture.')
    if(!automatic) {r.autoEpoch++;r.autoPending=false;r.failedAccounts.clear()}
    const epoch=r.autoEpoch
    const sendCancelEpoch=r.sendCancelEpoch ?? 0
    r.manuallyInterrupted=false
    await this.settingsChanges.get(id)
    if(!automatic && !this.isBusy(r) && !r.starting && !r.outstanding.length && !r.pending.size && this.canAutoSwitch(id)) {
      const current=this.meta(id)
      const currentAccount=this.accountFor(current)
      if(providerOf(currentAccount)==='claude') {
        const model=current.model ?? 'default'
        const routing=this.deps.store.session(id).accountRouting
        const lang=this.lang()
        const plan=planSend(()=>this.deps.accounts.list(),currentAccount,model,routing,this.deps.store.state.prefs,{active:()=>this.deps.activeAccounts?.(id),stayOnPreferred:true})
        r.autoHandoverPending=false
        if(plan.action==='switch') await this.update(id,{accountId:plan.account.id,...(routing==='auto'?{accountRouting:'auto'}:{})},valid)
        else if(plan.action==='wait' && this.deps.onReservePause) {
          // Use full quota: a send to an account already at 100 % could start paid extra usage, so it waits as well.
          const {reason,window,dueAt}=plan
          if(images.length || files.length) throw new Error(reserveAttachmentsError('Claude',reason==='limit',lang))
          if(parking==='automatic')throw new QuotaHeldError()
          this.notice(id,'info',reason==='limit'?fullQuotaOverageNotice(currentAccount.label,lang):reservePauseNotice(window,lang))
          this.deps.onReservePause({id,provider:'claude',accountId:currentAccount.id,model,reason,...pauseWindow(window),pendingPrompt:text,dueAt,parking})
          return 'parked'
        }
      }
    }
    // Another app may have opened this conversation since our last message: never write alongside it.
    const holders = await this.holders(this.ownPids(),0)
    if(this.closing)throw new Error('Apex est en cours de fermeture.')
    if(valid && !valid())throw new Error('Envoi annulé.')
    if (holders.has(this.deps.store.session(id).claudeSessionId ?? id)) {
      if (!this.held.has(id)) {
        this.held.add(id)
        this.deps.catalogChanged()
      }
      if (r.proc?.alive && !this.isBusy(r)) void r.proc.stop()
      throw new Error(HELD_MESSAGE)
    }
    r.cancelStart = false
    let proc = await this.ensureProcess(r)
    const localFiles=files.length?await this.deps.fileContext!(files):[]
    if(this.closing || (r.sendCancelEpoch ?? 0)!==sendCancelEpoch || (valid && !valid())) {
      if(r.proc===proc && !r.outstanding.length && !r.backgroundTasks)this.setStatus(r,'idle')
      throw new Error('Envoi annulé.')
    }
    // A choice made during initialization must configure the process before its first user send.
    for(let attempt=0;attempt<3;attempt++) {
      await this.settingsChanges.get(id)
      const current=this.meta(id),account=this.accountFor(current)
      if((!isApiAccount(account) || r.procModel===current.model) && r.procEffort===current.effort)break
      proc=await this.ensureProcess(r)
    }
    await this.settingsChanges.get(id)
    const chosen=this.meta(id)
    if((isApiAccount(this.accountFor(chosen)) && r.procModel!==chosen.model) || r.procEffort!==chosen.effort)throw Error('Le choix du modèle change encore. Réessaie dans un instant.')
    if(this.closing)throw new Error('Apex est en cours de fermeture.')
    if(r.fastModeUncertain) throw new Error('État du mode rapide non confirmé. Attends la fin des tâches en cours avant de réessayer.')
    if (r.cancelStart) {
      r.cancelStart = false
      this.setStatus(r, 'idle')
      throw new Error('Envoi annulé')
    }
    if(automatic && (r.autoEpoch!==epoch || r.manuallyInterrupted || this.closing || !this.canFailoverOnLimit(id))) {
      if(r.status==='starting' && !r.outstanding.length) this.setStatus(r,'idle')
      throw new Error('Reprise automatique annulée.')
    }
    const uuid = messageId ?? randomUUID()
    // Background work alone holds nothing up: the engine starts on this message at once.
    const queued=r.outstanding.length>0 || r.status==='running' || r.status==='waiting'
    if(valid && !valid()) {
      if(!r.outstanding.length)this.setStatus(r,'idle')
      throw new Error('Envoi annulé.')
    }
    if(this.closing || r.manuallyInterrupted || r.cancelStart || (r.sendCancelEpoch ?? 0)!==sendCancelEpoch || (automatic && r.autoEpoch!==epoch) || r.proc!==proc || !proc.usable)throw new Error('Envoi annulé.')
    const wireText = promptWithFiles(promptWithProjectContext(text,this.deps.projectContext?.(id),this.deps.store.session(id).handoffContext),localFiles)
    const currentAccount=this.accountFor(this.meta(id))
    if(isApiAccount(currentAccount) && images.length && !currentAccount.models?.find(option=>option.value===this.meta(id).model)?.inputModalities?.includes('image'))throw Error('Ce modèle API accepte le texte uniquement. Choisis un modèle avec images.')
    const content: string | unknown[] = images.length
      ? [
          ...images.map((img) => ({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.base64 } })),
          ...(wireText.trim() ? [{ type: 'text', text: wireText }] : [])
        ]
      : wireText
    this.clearLimit(r)
    r.failedPrompt = null
    if(!this.awaitsReceipt(r))r.receiptFrom=this.transcriptMark(id)
    const item=sentUserItem(uuid,text,images.length,this.images.forMessage(uuid,images),localFiles,queued?'queued':undefined)
    try{this.deps.store.stageOutgoingMessage(id,item)}catch(error){if(!r.outstanding.length && !r.pending.size && !r.backgroundTasks)this.setStatus(r,'idle');throw error}
    r.pendingVisible ??= new Map()
    r.pendingVisible.set(uuid,item)
    this.scheduleReceiptCheck()
    boundedSet(r.sentMessages ??=new Map(),uuid,item,128)
    this.items(id, [item])
    this.setSuggestion(r, undefined)
    // Nobody reads the suggestion of a turn an agent or a routine started: do not pay for it.
    const skipSuggestion=!byUser || !this.suggests(currentAccount, this.meta(id).model)
    const keep=!!r.passing
    if (!keep && !proc.sendUser(content, uuid, skipSuggestion)) {
      r.pendingVisible.set(uuid,{...item,delivery:'unconfirmed'})
      this.items(id,[{id:uuid,delivery:'unconfirmed'}])
      if(!r.outstanding.length && !r.pending.size && !r.backgroundTasks)this.setStatus(r,'idle')
      this.deps.catalogChanged();return 'unconfirmed'
    }
    r.outstanding.push({ id: uuid, text, images,files,startedAt:item.timestamp })
    r.turn++
    r.turnActive=true
    r.lastActivity = Date.now()
    if (!queued && r.status !== 'waiting') this.setStatus(r, 'running')
    if(keep)(r.kept ??=[]).push({id:uuid,content,skipSuggestion,byUser,fresh:true})
    else if(queued) {
      (r.unread ??=new Map()).set(uuid,{id:uuid,content,skipSuggestion,byUser})
      this.letThrough(r)
    }
    const rec = this.deps.store.session(id)
    this.deps.store.patchSession(id, { lastActivityAt: Date.now(), firstPrompt: rec.firstPrompt ?? text.slice(0, 500), handoffContext: undefined })
    this.deps.catalogChanged()
  }

  private ensureProcess(r: Runtime): Promise<ClaudeProcess> {
    if (r.starting) return r.starting
    let meta: SessionSummary
    let account: Account
    try {
      meta = this.meta(r.id)
      account = this.accountFor(meta)
      if(isApiAccount(account) && (!account.loggedIn || !account.models?.some(option=>option.value===meta.model)))throw Error('Vérifie la clé et les modèles de ce compte API dans Réglages.')
    } catch (e) {
      return Promise.reject(e)
    }
    const busy = r.status === 'running' || r.status === 'waiting' || r.outstanding.length>0 || r.backgroundTasks>0 || [...(r.pendingVisible?.values() ?? [])].some(item=>item.delivery==='queued')
    if(r.fastModeUncertain && this.isBusy(r)) return Promise.reject(new Error('État du mode rapide non confirmé. Attends la fin des tâches en cours avant de réessayer.'))
    if(r.nativeSettingsUncertain && this.isBusy(r))return Promise.reject(new Error('Réglage du moteur non confirmé. Attends la fin de la réponse avant de réessayer.'))
    if(!isApiAccount(account) && r.proc?.usable && r.procAccountId===account.id && r.procEffort!==meta.effort && busy)return this.applyEffort(r,r.proc,meta.effort)
    if (r.proc?.usable) {
      if(isApiAccount(account) && r.procAccountId===account.id && (r.procModel!==meta.model || r.procEffort!==meta.effort) && busy)return Promise.reject(Error('Le nouveau modèle sera utilisé après la réponse en cours. Attends sa fin avant d’envoyer le prochain message.'))
      const matches=!isApiAccount(account) || r.procModel===meta.model
      const availability=this.availabilityOf(r.id,isApiAccount(account))
      if (!r.fastModeUncertain && !r.nativeSettingsUncertain && matches && r.procAccountId === account.id && (r.procEffort === meta.effort || busy) && (r.procAvailability === availability || busy)) return Promise.resolve(r.proc)
      if (busy) return Promise.reject(new Error('Attends la fin de la réponse (ou arrête-la) avant de changer de compte.'))
    }
    // Set synchronously, before any await: a second send during the restart waits on the same promise.
    const p = this.restart(r)
    r.starting = p
    const clear = (): void => {
      if (r.starting === p) r.starting = null
    }
    p.then(clear, clear)
    return p
  }

  /** Work is running and must not be restarted: the running engine takes the new effort, so the message can leave. */
  private async applyEffort(r:Runtime,proc:ClaudeProcess,effort:Effort|undefined):Promise<ClaudeProcess> {
    try {
      if(!effort)throw new Error('No effort chosen')
      await proc.request('apply_flag_settings',{settings:{effortLevel:effort}},15000)
    } catch {throw new Error('Le nouvel effort sera utilisé après la réponse en cours. Attends sa fin avant d’envoyer le prochain message.')}
    if(r.proc===proc)r.procEffort=effort
    return proc
  }

  /**
   * The engine reads a new message between two steps, so one typed during a long command would wait for its end. Moving
   * that step to the background (Ctrl+B in the CLI) ends the wait at once: the command goes on and nothing is
   * interrupted. An engine that refuses leaves the message waiting, as before.
   */
  private letThrough(r:Runtime):void {
    if(!this.userWaits(r) || !r.proc?.usable)return
    this.watchCalls(r)
    if(r.blocking?.size && !r.pending.size)void r.proc.request('background_tasks',{},10000).catch(()=>undefined)
  }

  private userWaits(r:Runtime):boolean {return [...(r.unread?.values() ?? [])].some(message=>message.byUser)}

  /** A local tool or a web page is no task, so nothing announces one that lasts: look while a message waits. */
  private watchCalls(r:Runtime):void {
    if(r.unreadTimer)return
    r.unreadTimer=setTimeout(()=>{
      r.unreadTimer=undefined
      if(!this.userWaits(r) || !r.proc?.usable || this.closing)return
      if(!r.passing && this.waitsOnCalls(r) && (this.engineQueue(r) ?? Infinity)<=r.unread!.size)void this.passCalls(r,r.proc)
      this.watchCalls(r)
    },500)
    r.unreadTimer.unref()
  }

  /**
   * Such a call runs and is the last of its step. The engine would drop a reply being written, a shell command just
   * starting (it has its `task_started` for that) and, while a hook checks it, any call still behind this one.
   */
  private waitsOnCalls(r:Runtime):boolean {
    const [running,behind]=r.calls?.values() ?? []
    return r.reportsReads===true && !r.writing && !r.pending.size && !!running && !behind && DETACHABLE.test(running)
      && Date.now()-(r.callsAt ?? 0)>=CALL_PATIENCE_MS && detaches(r.engineVersion)
  }

  private engineQueue(r:Runtime):number|undefined {return r.queue?.waiting(this.deps.catalog.transcriptPath(r.id))}

  /** Its record follows the fact by a moment. */
  private async queueEmpties(r:Runtime):Promise<boolean> {
    for(let look=0;look<10;look++) {
      if(this.engineQueue(r)===0)return true
      await new Promise(done=>setTimeout(done,50))
    }
    return false
  }

  /**
   * Sends the user's oldest waiting message to be read now: the calls go on in the background and their results still
   * come. The engine drops them instead when anything else waits in its queue, so every waiting message is taken back
   * first and the others follow once that one is read. A message the engine no longer holds was read meanwhile, and is
   * never sent twice.
   */
  private async passCalls(r:Runtime,proc:ClaudeProcess):Promise<void> {
    const pass:{native?:string}={}
    r.passing=pass
    // The latest first, so that what is read meanwhile is always older than what is sent again.
    for(const [uuid,message] of [...r.unread!].reverse()) {
      const reply=await proc.request('cancel_async_message',{message_uuid:uuid},30000).catch(()=>undefined)
      if(r.proc!==proc)return
      if(reply?.cancelled===true)(r.kept ??=[]).unshift(message)
      if(reply)r.unread?.delete(uuid)
      else r.engineVersion=undefined // This engine cannot take a message back: it stays in the queue, as before.
      if(!reply || r.passing!==pass)break
    }
    const first=await this.queueEmpties(r) && r.passing===pass && this.waitsOnCalls(r)?r.kept?.find(message=>message.byUser):undefined
    if(r.proc!==proc || (r.passing && r.passing!==pass))return
    if(!first)return this.passed(r)
    r.kept=r.kept!.filter(message=>message!==first)
    pass.native=this.sendAgain(r,first,true)
    if(!pass.native)this.passed(r)
  }

  /** That message is read, or its turn is over: the ones kept meanwhile join the ordinary queue. */
  private passed(r:Runtime):void {
    r.passing=undefined
    const kept=r.kept ?? []
    r.kept=undefined
    for(const message of kept) {
      const native=this.sendAgain(r,message)
      if(native)(r.unread ??=new Map()).set(native,{...message,fresh:false})
    }
    this.letThrough(r)
  }

  /** Under a new native id, since the CLI drops one it has cancelled. */
  private sendAgain(r:Runtime,message:UnreadMessage,now=false):string|undefined {
    const native=message.fresh?message.id:randomUUID()
    if(native!==message.id)boundedSet(r.resent ??=new Map(),native,message.id,128)
    if(r.proc?.sendUser(message.content,native,message.skipSuggestion,now))return native
    const pending=r.pendingVisible?.get(message.id)
    if(pending)r.pendingVisible!.set(message.id,{...pending,delivery:'unconfirmed'})
    this.items(r.id,[{id:message.id,delivery:'unconfirmed'}])
    this.deps.catalogChanged()
    return undefined
  }

  /**
   * Availability tier for this conversation: off for leaf grouped workers, API-billed accounts or when disabled in
   * Settings; orchestrator mode whenever it coordinates active grouped conversations or pull requests.
   */
  private availabilityOf(id:string,apiAccount:boolean):AvailabilityMode {
    const {prefs,sessions}=this.deps.store.state
    return availabilityMode(id,{stayAvailable:prefs.stayAvailable,apiAccount,sessions})
  }

  private async restart(r: Runtime): Promise<ClaudeProcess> {
    this.setStatus(r, 'starting')
    let created: ClaudeProcess | null = null
    try {
      const old = r.proc
      if (old?.alive) await old.stop()
      if (r.proc === old) r.proc = null
      // Read the choices after the stop: the user may have changed account, model or mode meanwhile.
      const meta = this.meta(r.id)
      const account = this.accountFor(meta)
      if (!account.loggedIn) throw new Error(`Le compte ${account.label} (${account.letter}) n’est pas connecté.`)
      const bin = await this.resolveBin()
      if (!bin) throw new Error('Le moteur Claude n’a pas pu être préparé. Vérifie ta connexion et réessaie.')
      if (!existsSync(meta.cwd)) throw new Error(`Le dossier ${meta.cwd} n’existe plus.`)
      if (account.kind === 'profile' && account.configDir) {
        const problems = this.deps.accounts.ensureProfileLinks(account.configDir)
        if (problems.length) throw new Error(`Profil du compte ${account.label} incohérent : ${problems.join(', ')}`)
      }
      const rec = this.deps.store.session(r.id)
      const hasTranscript = !!this.deps.catalog.transcriptPath(r.id)
      const forkFrom = !hasTranscript && rec.forkOf ? this.deps.store.session(rec.forkOf).claudeSessionId ?? rec.forkOf : undefined
      const spawnedModel = meta.model
      const apiAccount=isApiAccount(account)
      const option=apiAccount?account.models?.find(option=>option.value===spawnedModel):undefined
      if(apiAccount && !option)throw Error('Modèle API indisponible. Vérifie ce compte dans Réglages.')
      const spawnedMode = meta.permissionMode ?? this.deps.store.state.prefs.defaultMode
      let env=await this.envFor(account.configDir)
      if(apiAccount) {
        const claudeApi=account.provider==='experiential'?this.deps.accounts.experiential:account.provider==='abliteration'?this.deps.accounts.abliteration:undefined
        if(!claudeApi)throw Error('Compte API incompatible avec le moteur Claude.')
        env=claudeApi.environment(account,spawnedModel!,env)
      }
      Object.assign(env,this.deps.loadEnv?.(r.id))
      // The CLI needs both this variable and the initialize option below.
      const suggestions=!apiAccount && this.deps.store.state.prefs.promptSuggestions!==false
      if(suggestions)env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION='true'
      const mcp=await this.deps.browserMcp?.(r.id,account.id)
      if(this.closing)throw new Error('Apex est en cours de fermeture.')
      const availability=this.availabilityOf(r.id,apiAccount)
      const proc = this.spawnProc({
        bin,
        cwd: meta.cwd,
        env,
        apiKey:account.provider==='experiential'?this.deps.accounts.experiential!.credential(account.id):undefined,
        sessionId: rec.claudeSessionId ?? r.id,
        resume: hasTranscript,
        forkFrom,
        model: option?(account.provider==='experiential'?experientialCliModel(option):abliterationCliModel(option)):spawnedModel,
        effort: account.provider==='experiential' && !option?.efforts?.length?undefined:apiAccount?modelEffort(account,spawnedModel!,meta.effort):meta.effort,
        mode: spawnedMode,
        settings: {...processSettings(account, this.deps.store.state.prefs.guardConnectors, meta.fastMode===true && supportsFastMode(account,meta.model ?? 'default')),...(account.provider==='experiential'?{availableModels:[spawnedModel]}:{})},
        browserMcp: mcp, browserConversationId: r.id,
        commonInstructions: sharedInstructions()+(apiAccount?`\nInference provider: ${PROVIDER_LABELS[providerOf(account)]} API. Selected model: ${spawnedModel}. This is a separate API account, not an Anthropic subscription account. Use only the tools actually exposed in this session.`:'')+availabilityInstructions('claude',availability)
      })
      created = proc
      r.proc = proc
      r.procAccountId = account.id
      r.procSignIn=this.deps.accounts.signIn(account.id);r.usageDetached=false
      r.procEffort = meta.effort
      r.procModel=spawnedModel
      r.procAvailability=availability
      r.backgroundTasks = 0
      r.backgroundTaskIds.clear()
      r.backgroundLabels?.clear();r.backgroundUnconfirmed=false
      r.turnActive=false;r.handedOver=false;r.reportsReads=false;r.engineVersion=undefined
      const mark=this.transcriptMark(r.id)
      r.queue=new EngineQueue(mark?.path,mark?.size ?? 0)
      this.nothingWaits(r)
      if(r.backgroundSignalAt)this.backgroundChanged(r)
      this.resetStreaming(r)
      proc.on('message', (m: Record<string, any>) => this.onMessage(r, proc, m))
      proc.on('exit', (info: { code: number | null; signal: string | null; stderr: string }) => this.onExit(r, proc, info))
      proc.start()
      let init: Record<string, unknown>
      try {
        init = await proc.request('initialize', suggestions ? { promptSuggestions: true } : {}, 45000)
      } catch (e) {
        const detail = proc.stderr.trim().split('\n').slice(-3).join(' ')
        throw new Error(`claude n’a pas démarré${detail ? ' : ' + detail : ''} (${(e as Error).message})`)
      }
      if(this.closing)throw new Error('Apex est en cours de fermeture.')
      const email = (init.account as Record<string, unknown> | undefined)?.email
      if (account.email && typeof email === 'string' && email.toLowerCase() !== account.email.toLowerCase()) {
        throw new Error(`Le compte ${account.label} est maintenant connecté en tant que ${email} (attendu : ${account.email}). Vérifie-le dans Comptes.`)
      }
      this.deps.accounts.applyInit(account.id, init)
      r.fastModeStatus=nativeFastMode(init)
      r.fastModeUncertain=false
      r.nativeSettingsUncertain=false
      r.modelUsageLast = hasTranscript || forkFrom ? undefined : zeroTokens()
      if (hasTranscript || forkFrom) {
        try {
          const usage = await proc.request('get_usage', {skip_behaviors: true}, 6000)
          r.modelUsageLast = claudeModelTokens((usage.session as any)?.model_usage)
        } catch { /* Streamed main-loop counts remain usable when session totals are unavailable. */ }
      }
      if (forkFrom) this.deps.store.patchSession(r.id, { forkOf: undefined })
      // A change made while the process was starting: apply it now.
      const now = this.meta(r.id)
      if (!apiAccount && now.model !== spawnedModel) await proc.request('set_model', { model: !now.model || now.model === 'default' ? null : now.model }, 15000).catch(() => undefined)
      if (now.permissionMode && now.permissionMode !== spawnedMode) await proc.request('set_permission_mode', { mode: now.permissionMode }, 15000).catch(() => undefined)
      return proc
    } catch (e) {
      if (created) {
        created.kill()
        if (r.proc === created) r.proc = null
      }
      this.setStatus(r, 'idle')
      throw e
    }
  }

  // ---- what claude says ----

  private onMessage(r: Runtime, proc: ClaudeProcess, m: Record<string, any>): void {
    if (r.proc !== proc) return
    const fast=nativeFastMode(m)
    if(fast && (fast.state!==r.fastModeStatus?.state || fast.reason!==r.fastModeStatus?.reason)) {
      r.fastModeStatus=fast
      if(r.procAccountId) this.deps.accounts.applyInit(r.procAccountId,m)
      this.deps.catalogChanged()
    }
    r.lastActivity = Date.now()
    switch (m.type) {
      case 'stream_event':
        if (!m.parent_tool_use_id) this.onStream(r, m.event)
        break
      case 'assistant': {
        if (m.parent_tool_use_id) break
        const patches = this.images.enrich(normalizeEntry(m, this.images.native))
        for(const patch of patches)if(patch.kind==='tool') {
          (r.calls ??=new Map()).set(patch.id,String(patch.name))
          r.callsAt=Date.now()
          if(handsOver(patch.name,patch.input))r.handedOver=true
        }
        r.finalCandidateIds=patches.some(patch=>patch.kind==='tool')?[]:patches.filter(patch=>patch.kind==='text' && patch.phase!=='progress').map(patch=>patch.id)
        if (m.error === 'rate_limit' || m.error==='billing_error') r.limitHit = true
        const clearDraft=patches.some((p) => p.kind === 'text' || p.kind === 'notice')
        if (clearDraft) {
          r.draft = null
          r.thinking = false
        }
        this.items(r.id, patches,clearDraft)
        if(clearDraft)this.flushDraft(r) // Legacy phone clients still receive the ordinary draft event.
        this.mainTurn(r)
        break
      }
      case 'user':
      case 'attachment':
        if (!m.parent_tool_use_id) {
          const patches=this.images.enrich(normalizeEntry(m, this.images.native))
          let pendingChanged=false
          for(const patch of patches) {
            if(patch.done===true)r.calls?.delete(patch.id)
            if(patch.kind!=='user')continue
            const nativeId=patch.id
            patch.id=r.resent?.get(nativeId) ?? nativeId
            pendingChanged=!!r.pendingVisible?.delete(patch.id) || pendingChanged;this.rememberConfirmed(r,patch.id,nativeId);patch.delivery='sent'
          }
          this.items(r.id,patches)
          if(pendingChanged)this.deps.catalogChanged()
        }
        break
      case 'rate_limit_event':
        // Gauges only. A "rejected" here can still be served by extra usage: the turn's result decides.
        this.deps.accounts.updateUsage(r.procAccountId, m.rate_limit_info)
        break
      case 'control_request':
        this.onControlRequest(r, proc, m)
        break
      case 'control_cancel_request':
        if (typeof m.request_id === 'string' && r.pending.delete(m.request_id)) {
          this.ev(r.id, { type: 'permission-cleared', requestId: m.request_id })
          if (!r.pending.size && r.status === 'waiting') this.afterAnswer(r)
        }
        break
      case 'result':
        this.onResult(r, m)
        break
      case 'command_lifecycle':
        r.reportsReads=true
        // Taken back by `passCalls`, which hears of it a moment later: still waiting, not read.
        if(m.state==='queued' || (m.state==='cancelled' && r.passing))break
        r.unread?.delete(m.command_uuid)
        if(r.passing?.native===m.command_uuid)this.passed(r)
        break
      case 'prompt_suggestion': {
        // It can cross a message or a wake-up that already moved the conversation on.
        const text = typeof m.suggestion === 'string' ? m.suggestion.replace(/\u2014/g, '-').replace(/\s+/g, ' ').trim() : ''
        if (text && text.length <= MAX_SUGGESTION && r.status === 'idle' && !r.outstanding.length && !r.underWay) this.setSuggestion(r, text)
        break
      }
      case 'conversation_reset':
        this.setSuggestion(r, undefined)
        r.modelUsageLast = zeroTokens()
        this.resetStreaming(r)
        r.lastUsagePromptId = undefined
        break
      case 'system':
        this.onSystem(r, m)
        break
      default:
        break
    }
  }

  /** The turn or the engine ended: no message waits any more, and nothing holds one up. */
  private nothingWaits(r:Runtime):void {
    clearTimeout(r.unreadTimer);r.unreadTimer=undefined
    r.unread?.clear();r.blocking?.clear();r.calls?.clear();r.writing=false
    r.passing=undefined;r.kept=undefined
  }

  /** The main thread is working, whatever a background fork does. */
  private mainTurn(r:Runtime):void {
    r.turnActive=true
    if(r.status!=='waiting' && !r.starting)this.setStatus(r,'running')
  }

  /** The last pending request is settled. A fork can have asked it while the main thread was at rest. */
  private afterAnswer(r:Runtime):void {
    this.setStatus(r,r.turnActive===false?'idle':'running')
    this.letThrough(r)
  }

  private onStream(r: Runtime, ev: Record<string, any> | undefined): void {
    if (!ev) return
    if (ev.type === 'message_start') {
      r.streamingMessageId = typeof ev.message?.id === 'string' ? ev.message.id : undefined
      r.streamingModel=typeof ev.message?.model==='string'?ev.message.model:undefined
      r.streamingUsage = claudeTokens(ev.message?.usage,r.streamingModel)
      this.emitStreamingUsage(r)
      r.writing=true;r.calls?.clear()
      if(!r.reportsReads)r.unread?.clear()
      this.mainTurn(r)
    } else if (ev.type === 'message_stop') {
      r.writing=false
    } else if (ev.type === 'message_delta') {
      const usage = claudeTokens(ev.usage,r.streamingModel)
      if (usage) { r.streamingUsage = maxTokens(r.streamingUsage ?? zeroTokens(), usage); this.emitStreamingUsage(r) }
    } else if (ev.type === 'content_block_start') {
      const t = ev.content_block?.type
      if (t === 'text') {
        r.draft = ''
        r.thinking = false
      } else {
        r.thinking = t === 'thinking' || t === 'redacted_thinking'
      }
      this.scheduleDraft(r)
    } else if (ev.type === 'content_block_delta') {
      const d = ev.delta
      if (d?.type === 'text_delta' && typeof d.text === 'string') {
        r.draft = (r.draft ?? '') + d.text
        this.scheduleDraft(r)
      } else if (d?.type === 'thinking_delta' && !r.thinking) {
        r.thinking = true
        this.scheduleDraft(r)
      }
    }
  }

  private resetStreaming(r: Runtime): void {
    r.streamingTotals?.clear()
    r.streamingMessageId = undefined
    r.streamingModel = undefined
    r.streamingUsage = undefined
  }

  private emitStreamingUsage(r: Runtime): void {
    if (!r.streamingMessageId || !r.streamingUsage) return
    r.streamingTotals ??= new Map()
    r.streamingTotals.set(r.streamingMessageId, r.streamingUsage)
    const current = this.currentStreamingUsage(r)
    this.items(r.id, [{id: `usage:${r.streamingMessageId}`, kind: 'usage', usage: {...r.streamingUsage, partial: true}},
      ...(current ? [{id: current.promptId, tokenUsage: current.usage}, {id: `usage:turn:${current.promptId}`, kind: 'usage' as const, wholeTurn: true, usage: current.usage}] : [])])
  }

  private currentStreamingUsage(r: Runtime): {promptId: string; usage: TokenUsage} | undefined {
    const promptId = r.outstanding[0]?.id ?? r.lastUsagePromptId
    if (!promptId || !r.streamingTotals?.size) return undefined
    const previous = !r.outstanding.length ? this.deps.store.session(r.id).tokenUsageByPrompt?.[promptId] : undefined
    return {promptId, usage: {...sumTokens([...(previous ? [previous] : []), ...r.streamingTotals.values()])!, partial: true}}
  }

  private onControlRequest(r: Runtime, proc: ClaudeProcess, m: Record<string, any>): void {
    const req = m.request ?? {}
    if (req.subtype !== 'can_use_tool' || typeof m.request_id !== 'string') {
      proc.respondError(String(m.request_id ?? ''), `Relais ne gère pas la demande « ${req.subtype} »`)
      return
    }
    const p: PermissionRequest = {
      provider:providerOf(this.deps.accounts.get(r.procAccountId)),
      requestId: m.request_id,
      toolName: String(req.tool_name ?? 'outil'),
      input: (req.input ?? {}) as Record<string, unknown>,
      description: typeof req.description === 'string' ? req.description : undefined,
      suggestions: Array.isArray(req.permission_suggestions) ? req.permission_suggestions : undefined,
      blockedPath: typeof req.blocked_path === 'string' ? req.blocked_path : undefined
    }
    if(automaticTaskApproval(this.deps.catalog.summary(r.id)?.permissionMode,p.toolName,this.deps.store.state.prefs.guardConnectors)){
      if(this.closing || r.manuallyInterrupted || r.cancelStart || r.proc!==proc || !proc.usable || !this.deps.accounts.get(r.procAccountId)?.loggedIn){proc.respond(p.requestId,{behavior:'deny',message:'Demande annulée.'});return}
      proc.respond(p.requestId,{behavior:'allow',updatedInput:p.input});return
    }
    r.pending.set(p.requestId, p)
    r.draft = null
    this.flushDraft(r)
    this.setStatus(r, 'waiting')
    this.ev(r.id, { type: 'permission', request: p })
    this.notify(r.id, attentionText(p.toolName, p.input), 'attention')
  }

  private notify(id: string, body: string, kind: ConversationNotificationKind): void {
    if (this.deps.shouldNotify(id)) this.deps.notify(this.deps.catalog.summary(id)?.title ?? 'Conversation', body, id, kind)
  }

  private onResult(r: Runtime, m: Record<string, any>): void {
    if(typeof m.uuid==='string'){
      if(r.seenResults?.has(m.uuid))return
      boundedAdd(r.seenResults ??=new Set(),m.uuid,256)
    }
    void this.confirmVisibleMessages(r)
    if(!m.is_error && r.finalCandidateIds?.length)this.items(r.id,r.finalCandidateIds.map(id=>({id,phase:'final'})))
    r.finalCandidateIds=[]
    r.draft = null
    r.thinking = false
    this.flushDraft(r)
    const prompt = r.outstanding.shift() ?? null
    const total = claudeModelTokens(m.modelUsage ?? m.model_usage)
    const fullTurn = total && r.modelUsageLast ? tokenDelta(total, r.modelUsageLast) : undefined
    const streamedModels = [...new Set([...(r.streamingTotals?.values() ?? [])].flatMap(sample => Object.keys(sample.byModel ?? {})))]
    const mainTurn = claudeTokens(m.usage, streamedModels.length === 1 ? streamedModels[0] : undefined)
    const usage = fullTurn && (fullTurn.total > 0 || !mainTurn?.total)
      ? {...fullTurn, includesSubagents: true}
      : mainTurn ? {...mainTurn, partial: true, includesSubagents: false} : undefined
    if (total) r.modelUsageLast = total
    const promptId = prompt?.id ?? r.lastUsagePromptId
    if (promptId && usage && usage.total > 0) {
      const previous = !prompt?.id ? this.deps.store.session(r.id).tokenUsageByPrompt?.[promptId] : undefined
      const combined = previous ? {...sumTokens([previous, usage])!, includesSubagents: previous.includesSubagents && usage.includesSubagents} : usage
      const api=isApiAccount(this.deps.accounts.get(r.procAccountId))
      this.deps.store.recordTokenUsage(r.id, promptId, combined,api && r.procAccountId?{accountId:r.procAccountId,model:r.procModel,at:prompt?.startedAt}:undefined)
      if(api && r.procAccountId)this.deps.accounts.billingRecorded(r.procAccountId)
      this.items(r.id, [{id: promptId, tokenUsage: combined}, {id: `usage:turn:${promptId}`, kind: 'usage', wholeTurn: true, usage: combined}])
      r.lastUsagePromptId = promptId
    }
    r.streamingTotals?.clear()
    // Messages queued during a turn can be answered in that same turn: trust the CLI's count.
    // It does not know the ones Apex keeps, or is taking back.
    if (typeof m.queued_turn_count !== 'number' || m.queued_turn_count === 0) {
      const kept=new Set(r.passing?[r.resent?.get(r.passing.native ?? ''),...[...(r.kept ?? []),...(r.unread?.values() ?? [])].map(message=>message.id)]:[])
      r.outstanding = r.outstanding.filter(prompt=>kept.has(prompt.id ?? ''))
    }
    if(r.passing)this.passed(r)
    const hitLimit = m.is_error === true && (m.api_error_status === 429 || m.api_error_status===402 || r.limitHit)
    r.limitHit = false
    let failure: string | undefined
    if (hitLimit && !r.reservePausing) {
      this.onLimit(r, typeof m.result === 'string' ? m.result : undefined, prompt)
    } else if(!m.is_error && prompt) {
      r.failedAccounts.clear();r.autoPending=false
    } else if (!r.reservePausing && m.is_error && m.subtype && m.subtype !== 'success') {
      const why: Record<string, string> = {
        error_max_turns: 'nombre maximal de tours atteint',
        error_during_execution: 'erreur pendant l’exécution',
        error_max_budget_usd: 'budget maximal atteint'
      }
      failure = why[m.subtype] ?? m.subtype
      this.notice(r.id, 'error', `Tour interrompu : ${failure}`)
    } else if (!r.reservePausing && m.is_error && m.terminal_reason !== 'api_error' && typeof m.result === 'string' && m.result) {
      failure = m.result
      this.notice(r.id, 'error', m.result.slice(0, 600))
      if (isSignInError(m.result) && r.procAccountId) {
        void this.deps.accounts.check(r.procAccountId).catch(() => undefined)
      }
    } else if (!r.reservePausing && m.is_error && m.terminal_reason === 'api_error') {
      // The conversation already shows the API's own message: only the notification needs the reason.
      failure = typeof m.result === 'string' && m.result ? m.result : 'l’API a refusé la demande'
    }
    if(!r.outstanding.length) {
      r.turnActive=false
      this.nothingWaits(r)
    }
    const body=!r.reservePausing && !m.is_error && typeof m.result === 'string' && m.result?doneText(m.result):undefined
    // « It is under way » is not the end of what the user asked for: the end comes with the fork's result.
    const underWay=!!body && r.handedOver===true && r.backgroundTasks>0 && !isDecision(body)
    r.handedOver=false
    r.underWay=underWay
    if (!r.pending.size && !r.outstanding.length) this.setStatus(r, 'idle')
    this.deps.store.patchSession(r.id, { lastActivityAt: Date.now() })
    this.ev(r.id, { type: 'turn-done', isError: m.is_error === true && !r.reservePausing, ...(underWay?{underWay:true}:{}) })
    this.deps.catalogChanged()
    if (body) this.notify(r.id, body, underWay?'progress':'result')
    else if (!r.reservePausing && failure && !r.manuallyInterrupted) this.notify(r.id, errorText(failure), 'result')
    if (!r.reservePausing) {
      this.tryAutomaticResume(r)
      this.tryAutoHandover(r)
    }
  }

  private canAutoSwitch(id:string):boolean {
    const routing=this.deps.store.session(id).accountRouting
    if(routing==='manual')return false
    return routing==='auto' || this.deps.store.state.prefs.autoSwitch
  }
  /** Real hard limits honor global autoSwitch even on a manually pinned Claude conversation. */
  private canFailoverOnLimit(id:string):boolean {
    const routing=this.deps.store.session(id).accountRouting
    return routing==='auto' || this.deps.store.state.prefs.autoSwitch
  }
  private fullQuota(now=Date.now()):boolean {return isFullQuotaActive(this.deps.store.state.prefs,now)}
  private lang():'fr'|'en' {return this.deps.store.state.prefs.language==='en'?'en':'fr'}

  /** Reacts immediately when a Claude account's quota crosses the 90% (5h) / 95% (7d, Fable) reserve cap (or enters paid extra usage while fullQuota is on). */
  onAccountUsageUpdated(accountId:string):void {
    if(this.closing)return
    const account=this.deps.accounts.get(accountId)
    if(!account || providerOf(account)!=='claude')return
    const fullQuota=this.fullQuota()
    for(const r of this.runtimes.values()) {
      if(this.closing || r.manuallyInterrupted || r.reservePausing || r.autoInFlight || r.autoPending)continue
      const current=this.deps.catalog.summary(r.id)
      if(!current || !this.canAutoSwitch(r.id))continue
      const activeAccountId=r.proc?.alive?r.procAccountId:current.accountId
      if(activeAccountId!==accountId)continue
      const model=current.model ?? 'default'
      const state=accountReserveState(account,model)
      if(fullQuota) {
        // Included quota works up to 100 %; only crossing into paid extra usage forces an immediate stop or move.
        if(state.tier!=='overage')continue
      } else {
        // Paid extra usage (overage) and accounts still under reserve are never interrupted when fullQuota is off.
        if(state.tier!=='reserve' && state.tier!=='blocked')continue
      }
      if(r.backgroundTasks>0 || r.pending.size>0 || r.starting) {
        r.autoHandoverPending=true
        continue
      }
      if(r.status==='running' && r.proc?.usable) {
        const pool=providerReserveStatus(this.deps.accounts.list(),'claude',model,{preferredId:accountId,active:this.deps.activeAccounts?.(r.id),stayOnPreferred:true,fullQuota})
        if(this.deps.onReservePause || (pool.available && pool.available.account.id!==accountId)) {
          this.startMidTurnReserve(r,account,model,state)
        }
        continue
      }
      if(!this.isBusy(r) && !r.outstanding.length) {
        this.tryAutoHandover(r)
      }
    }
  }

  private startMidTurnReserve(r:Runtime,account:Account,model:string,state:AccountRouteCandidate):void {
    const epoch=r.autoEpoch
    const proc=r.proc
    if(!proc?.usable)return
    const valid=()=>!this.closing && !r.manuallyInterrupted && r.autoEpoch===epoch && this.canAutoSwitch(r.id) && !this.deps.store.session(r.id).deleted
    r.reservePausing=true
    const task=(async()=>{
      try {
        await proc.request('interrupt',{},10000).catch(()=>undefined)
        const deadline=Date.now()+8000
        while(valid() && r.proc===proc && proc.alive && r.status!=='idle' && Date.now()<deadline) {
          await new Promise(resolve=>setTimeout(resolve,50))
        }
        if(valid() && r.proc===proc && proc.alive && r.status!=='idle' && r.backgroundTasks===0 && !r.pending.size) {
          await proc.stop(1500).catch(()=>undefined)
        }
        if(!valid())return
        if(r.backgroundTasks>0 || r.pending.size>0 || this.isBusy(r)) {
          if(r.backgroundTasks>0)r.autoHandoverPending=true
          return
        }
        const latestAccount=this.deps.accounts.get(account.id) ?? account
        const latestFullQuota=this.fullQuota()
        const lang=this.lang()
        const latestState=accountReserveState(latestAccount,model)
        if(latestFullQuota) {
          if(latestState.tier!=='overage')return
        } else if(latestState.tier!=='reserve' && latestState.tier!=='blocked') {
          return
        }
        const pool=providerReserveStatus(this.deps.accounts.list(),'claude',model,{preferredId:latestAccount.id,active:this.deps.activeAccounts?.(r.id),stayOnPreferred:true,fullQuota:latestFullQuota})
        const rw=latestState.reserveWindow ?? state.reserveWindow ?? pool.reserveWindow
        const detail=reserveDetail(rw,lang)
        if(pool.available && pool.available.account.id!==latestAccount.id) {
          const switchMsg=latestFullQuota
            ? (lang==='en'
              ? `Included quota reached 100% on ${latestAccount.label}: automatic handover to ${pool.available.account.label} without paid extra usage.`
              : `Quota inclus atteint à 100 % sur ${latestAccount.label} : relais automatique sur ${pool.available.account.label} sans utiliser les crédits payants.`)
            : (lang==='en'
              ? `Reserve protected on ${latestAccount.label}${detail}. Automatic handover to ${pool.available.account.label}.`
              : `Marge préservée sur ${latestAccount.label}${detail}. Relais automatique sur ${pool.available.account.label}.`)
          this.notice(r.id,'info',switchMsg)
          const routing=this.deps.store.session(r.id).accountRouting
          await this.update(r.id,{accountId:pool.available.account.id,...(routing==='auto'?{accountRouting:'auto'}:{})},valid)
          if(!valid())return
          r.reservePausing=false
          await this.send(r.id,RESUME_INTERRUPTED_PROMPT,[],true,[],valid)
        } else if(this.deps.onReservePause) {
          if(latestFullQuota) {
            this.notice(r.id,'info',fullQuotaOverageNotice(latestAccount.label,lang))
            r.limit=null
            this.deps.onReservePause({id:r.id,provider:'claude',accountId:latestAccount.id,model,reason:'limit',...pauseWindow(rw),dueAt:pool.nextResetAtMs ?? latestState.earliestResetMs})
            this.notify(r.id,lang==='en'?'Included quota reached 100%: auto-resume scheduled':'Quota inclus atteint à 100 % : reprise automatique prévue','progress')
            return
          }
          const pauseMsg=lang==='en'
            ? `Reserve protected on ${latestAccount.label}${detail}. Paused waiting for credits: resumes automatically when an account reopens, or turn on Use full quota under Accounts.`
            : `Marge préservée sur ${latestAccount.label}${detail}. Pause en attente de crédits : reprise automatique dès qu’un compte se libère, ou active « Utiliser tout le quota » sous Comptes.`
          this.notice(r.id,'info',pauseMsg)
          r.limit=null
          this.deps.onReservePause({id:r.id,provider:'claude',accountId:latestAccount.id,model,reason:'reserve',...pauseWindow(rw),dueAt:pool.nextResetAtMs ?? latestState.earliestResetMs})
          this.notify(r.id,lang==='en'?`Reserve pause${detail}: auto-resume scheduled`:`Pause réserve${detail} : reprise automatique prévue`,'progress')
        }
      } finally {
        r.reservePausing=false
      }
    })().catch(error=>{if(valid())this.notice(r.id,'error',(error as Error).message)})
    r.autoInFlight=task
    void task.finally(()=>{if(r.autoInFlight===task)r.autoInFlight=undefined})
  }

  private tryAutoHandover(r:Runtime):void {
    if(this.closing || r.starting || r.reservePausing || r.autoPending || r.autoInFlight || this.isBusy(r) || r.outstanding.length || r.pending.size)return
    if(!this.canAutoSwitch(r.id))return
    const current=this.meta(r.id),currentAccount=this.deps.accounts.get(current.accountId)
    if(!currentAccount || providerOf(currentAccount)!=='claude')return
    const model=current.model ?? 'default'
    const routing=this.deps.store.session(r.id).accountRouting
    const plan=planSend(()=>this.deps.accounts.list(),currentAccount,model,routing,this.deps.store.state.prefs,{active:()=>this.deps.activeAccounts?.(r.id),stayOnPreferred:true})
    r.autoHandoverPending=false
    if(plan.action!=='switch')return
    void this.update(r.id,{accountId:plan.account.id,...(routing==='auto'?{accountRouting:'auto'}:{})},()=>!this.closing && !this.isBusy(r) && !r.outstanding.length && !r.pending.size && this.canAutoSwitch(r.id)).catch(()=>undefined)
  }

  private tryAutomaticResume(r:Runtime):void {
    const procAccount=this.deps.accounts.get(r.procAccountId)
    if(providerOf(procAccount)!=='claude' || isApiAccount(procAccount))return
    if(this.closing || !r.autoPending || r.autoInFlight || r.reservePausing || (!r.failedPrompt && !r.autoResumeInterrupted) || !this.canFailoverOnLimit(r.id) || r.manuallyInterrupted || this.isBusy(r) || r.outstanding.length || r.pending.size) return
    const failed=r.failedPrompt,resumeInterrupted=r.autoResumeInterrupted===true,accountId=r.procAccountId,epoch=r.autoEpoch
    if(!accountId) return
    r.autoPending=false
    r.autoResumeInterrupted=false
    const valid=()=>!this.closing && !r.manuallyInterrupted && r.autoEpoch===epoch && this.canFailoverOnLimit(r.id)
    const task=(async()=>{
      const model=this.meta(r.id).model ?? 'default'
      const next=this.deps.accounts.alternative(accountId,r.failedAccounts,model,this.deps.activeAccounts?.(r.id))
      if(next) {
        if(failed) await this.continueOn(r.id,next.id,true)
        else if(resumeInterrupted) {
          const routing=this.deps.store.session(r.id).accountRouting
          await this.update(r.id,{accountId:next.id,...(routing==='auto'?{accountRouting:'auto'}:{})},valid)
          if(valid()) await this.send(r.id,RESUME_INTERRUPTED_PROMPT,[],true,[],valid)
        }
        return
      }
      let switched=false
      if(failed && this.deps.onPoolExhausted) {
        switched=await this.deps.onPoolExhausted({id:r.id,accountId,failedAccounts:new Set(r.failedAccounts),prompt:{text:failed.text,images:failed.images,files:failed.files},valid})
        if(switched && r.failedPrompt===failed) r.failedPrompt=null
      }
      if(!switched && valid() && this.deps.onReservePause && (!failed || (!failed.images.length && !failed.files?.length))) {
        const pool=providerReserveStatus(this.deps.accounts.list(),'claude',model,{preferredId:accountId,active:this.deps.activeAccounts?.(r.id),stayOnPreferred:true,fullQuota:this.fullQuota()})
        const accReset=this.deps.accounts.get(accountId)?.usage?.resetsAt
        const accResetMs=accReset && accReset*1000>Date.now()?accReset*1000:null
        const dueAt=pool.nextResetAtMs && accResetMs?Math.min(pool.nextResetAtMs,accResetMs):pool.nextResetAtMs ?? accResetMs
        r.limit=null
        this.deps.onReservePause({id:r.id,provider:'claude',accountId,model,reason:'limit',...pauseWindow(pool.reserveWindow),pendingPrompt:failed?.text,failedAccounts:[...r.failedAccounts],dueAt})
      }
    })().catch(error=>{if(valid())this.notice(r.id,'error',(error as Error).message)})
    r.autoInFlight=task
    void task.finally(()=>{if(r.autoInFlight===task)r.autoInFlight=undefined;if(this.runtimes.get(r.id)===r && r.autoPending)queueMicrotask(()=>this.tryAutomaticResume(r))})
  }

  private onSystem(r: Runtime, m: Record<string, any>): void {
    // The CLI can change the mode by itself (leaving plan mode): follow it.
    if ((m.subtype === 'init' || m.subtype === 'status') && typeof m.permissionMode === 'string' && VALID_MODES.has(m.permissionMode)) {
      const current = this.deps.catalog.summary(r.id)?.permissionMode
      if (current !== m.permissionMode) {
        this.deps.store.patchSession(r.id, { permissionMode: m.permissionMode as PermissionMode })
        this.deps.catalogChanged()
      }
    }
    switch (m.subtype) {
      case 'init':
        if(typeof m.claude_code_version==='string')r.engineVersion=m.claude_code_version
        r.usageDetached=Array.isArray(m.capabilities) && m.capabilities.includes(DETACHED_USAGE)
        break
      case 'status':
        if (m.status === 'requesting') this.mainTurn(r)
        break
      case 'compact_boundary':
        this.items(r.id, normalizeEntry(m))
        break
      case 'api_retry':
        this.items(r.id, [
          {
            id: `retry-${r.id}-${r.turn}`,
            kind: 'notice',
            tone: 'warn',
            text: `Nouvel essai ${m.attempt ?? ''}/${m.max_retries ?? ''} (${m.error ?? 'erreur'}${m.error_status ? ' ' + m.error_status : ''})`
          }
        ])
        break
      case 'background_tasks_changed':
        r.backgroundTaskIds = new Set(Array.isArray(m.tasks) ? m.tasks.map((task: any, index: number) => typeof task === 'string' ? task : String(task.task_id ?? task.id ?? `legacy-${index}`)) : [])
        for(const id of r.backgroundTaskIds)r.blocking?.delete(id)
        this.tasksChanged(r, true)
        break
      case 'task_started':
      case 'task_progress':
        if (typeof m.task_id === 'string') {
          r.backgroundTaskIds.add(m.task_id)
          if(m.subtype==='task_started' && m.is_backgrounded===false && !m.parent_task_id) {
            (r.blocking ??=new Set()).add(m.task_id)
            this.letThrough(r)
          }
          if (m.subtype === 'task_started' && typeof m.description === 'string') (r.backgroundLabels ??= new Map()).set(m.task_id, m.description.replace(/\u2014/g, '-').slice(0, 240))
        }
        this.tasksChanged(r, false)
        break
      case 'task_notification':
        if (typeof m.task_id === 'string') {
          r.backgroundTaskIds.delete(m.task_id)
          r.backgroundLabels?.delete(m.task_id)
          r.blocking?.delete(m.task_id)
        }
        r.callsAt=Date.now() // The engine's queue takes this notice: look again once its record is written.
        this.tasksChanged(r, true)
        break
      default:
        break
    }
  }

  /**
   * Usage of an account, read by one of its running engines: one at rest if possible. Only an engine that announces
   * detached reads is asked: with an older one, an interrupt sent meanwhile waits for the usage server (checked on
   * Claude Code 2.1.355 against a server that takes 3 s: 3,006 ms, against 1 ms when detached).
   */
  runningUsage(accountId:string):Promise<Record<string,unknown>>|undefined {
    const able=this.usageReaders(accountId),chosen=able.find(r=>r.status==='idle') ?? able[0]
    return chosen?.proc!.request('get_usage',{skip_behaviors:true,detached:true},USAGE_WAIT_MS)
  }
  canReadUsage(accountId:string):boolean {return this.usageReaders(accountId).length>0}
  private usageReaders(accountId:string):Runtime[] {
    const signIn=this.deps.accounts.signIn(accountId)
    return [...this.runtimes.values()].filter(r=>r.proc?.usable && r.procAccountId===accountId && r.usageDetached && !r.starting && r.procSignIn===signIn)
  }

  /** The CLI reported its background tasks. Once some settle, automatic routing may act. */
  private tasksChanged(r: Runtime, settled: boolean): void {
    r.backgroundTasks = r.backgroundTaskIds.size
    r.backgroundUnconfirmed = false
    this.backgroundChanged(r)
    if (settled) {
      this.tryAutomaticResume(r)
      this.tryAutoHandover(r)
    }
  }

  private onLimit(r: Runtime, message: string | undefined, prompt: Prompt | null): void {
    const accountId = r.procAccountId
    if (!accountId) return
    const account = this.deps.accounts.get(accountId)
    r.failedAccounts.add(accountId)
    if(prompt) r.failedPrompt=prompt
    r.limit = {
      accountId, model:r.streamingModel ?? this.deps.store.session(r.id).model ?? r.procModel,
      message: message ?? 'Limite d’utilisation atteinte',
      resetsAt: account?.usage?.resetsAt,
      lastPrompt: prompt?.text
    }
    this.ev(r.id, { type: 'limit', limit: r.limit })
    void this.deps.accounts.refreshUsage(accountId).catch(() => undefined)
    if (providerOf(account)==='claude' && !isApiAccount(account) && this.canFailoverOnLimit(r.id)) {
      if (prompt) r.autoPending=true
      else if (this.deps.onReservePause) { r.autoResumeInterrupted=true; r.autoPending=true }
    }
  }

  private onExit(r: Runtime, proc: ClaudeProcess, info: { code: number | null; signal: string | null; stderr: string }): void {
    if (r.proc !== proc) return
    if(r.procAccountId && providerOf(this.deps.accounts.get(r.procAccountId))==='abliteration') {
      const streamed=this.currentStreamingUsage(r),prompt=r.outstanding[0],promptId=streamed?.promptId ?? prompt?.id
      if(promptId) {
        this.deps.store.recordTokenUsage(r.id,promptId,streamed?.usage ?? {...zeroTokens(),partial:true},{accountId:r.procAccountId,model:r.procModel,at:prompt?.startedAt})
        this.deps.accounts.billingRecorded(r.procAccountId)
      }
      r.streamingTotals?.clear();r.streamingUsage=undefined
    }
    r.proc = null
    r.finalCandidateIds=[]
    if(r.backgroundTasks){r.backgroundUnconfirmed=true;this.backgroundChanged(r)}
    for(const [id,item] of r.pendingVisible ?? []) {
      r.pendingVisible!.set(id,{...item,delivery:'unconfirmed'})
      this.items(r.id,[{id,delivery:'unconfirmed'}])
    }
    for (const id of r.pending.keys()) this.ev(r.id, { type: 'permission-cleared', requestId: id })
    r.pending.clear()
    r.outstanding = []
    r.turnActive=false
    this.nothingWaits(r)
    r.draft = null
    this.flushDraft(r)
    const wasBusy = r.status === 'running' || r.status === 'waiting'
    if (wasBusy && !proc.stopping) {
      const tail = info.stderr.trim().split('\n').slice(-4).join('\n')
      this.notice(r.id, 'error', `Le processus claude s’est arrêté (code ${info.code ?? info.signal ?? '?'})${tail ? ' : ' + tail : ''}`)
    }
    if (!r.starting) this.setStatus(r, 'idle')
    this.deps.catalogChanged()
  }

  // ---- what the user does ----

  /**
   * `foreground` (Stop/Escape) interrupts the current response only; background tasks such as a
   * dev server keep running, as before. `local` (Stop local work) also stops this conversation's
   * known background tasks and its owned engine query. A local request supersedes a foreground one.
   */
  interrupt(id: string, scope:InterruptScope='foreground'): Promise<void> {
    return this.interruptions.run(id,scope,()=>this.interruptRuntime(id,scope))
  }

  private async interruptRuntime(id: string, scope:InterruptScope): Promise<void> {
    this.deps.onCancelLimitPause?.(id)
    const r = this.runtimes.get(id)
    if (!r) return
    r.sendCancelEpoch=(r.sendCancelEpoch ?? 0)+1
    r.manuallyInterrupted=true
    this.deps.catalogChanged()
    r.autoPending=false;r.autoResumeInterrupted=false;r.autoEpoch++
    if (r.starting) {
      r.cancelStart = true
      return
    }
    const proc = r.proc
    if (!proc?.alive) return
    const turn = r.turn
    if(scope==='local') {
      const requested=new Set<string>()
      const stopTasks=async()=>{
        const ids=[...r.backgroundTaskIds].filter(taskId=>!requested.has(taskId)).slice(0,64)
        await Promise.all(ids.map(async taskId=>{requested.add(taskId);try{await proc.request('stop_task',{task_id:taskId},2500)}catch{/* Closing this owned query below is the fallback, not evidence of task completion. */}}))
      }
      if(proc.usable)await Promise.all([proc.request('interrupt',{},2500).catch(()=>undefined),stopTasks()])
      if(r.proc===proc && proc.usable)await stopTasks()
      let timer:ReturnType<typeof setTimeout>|undefined
      try{await Promise.race([proc.stop(1500),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('Arrêt local non confirmé. Réessaie avant de changer de compte.')),6000)})])}
      finally{clearTimeout(timer)}
      if(proc.alive)throw Error('Arrêt local non confirmé. Réessaie avant de changer de compte.')
      // Only terminal native events remove task IDs. A disconnected task stays explicitly unconfirmed.
      if(r.backgroundTasks)this.notice(id,'warn',`Le moteur local est arrêté, mais la fin de ${r.backgroundTasks} tâche(s) n’a pas été confirmée.`)
      return
    }
    if (!proc.usable) return
    try {
      await proc.request('interrupt', {}, 10000)
    } catch {
      proc.kill()
    }
    setTimeout(() => {
      if (r.proc === proc && r.turn === turn && r.status === 'running' && !r.pending.size) {
        r.outstanding = []
        r.turnActive=false
        this.setStatus(r, 'idle')
      }
    }, 8000)
  }

  /** Read only: the pending request object while its process can still answer. */
  pendingRequest(id: string, requestId: string): PermissionRequest | undefined {
    const r = this.runtimes.get(id)
    return r?.proc?.usable ? r.pending.get(requestId) : undefined
  }
  hasPendingRequests(id:string):boolean {return (this.runtimes.get(id)?.pending.size ?? 0)>0}
  pendingRequests(id: string): PermissionRequest[] {
    const r = this.runtimes.get(id)
    return r?.proc?.usable ? [...r.pending.values()] : []
  }

  /** A live process of this conversation was started without the connector guard rules. */
  unguarded(id: string): boolean {
    const proc = this.runtimes.get(id)?.proc
    if (!proc?.usable) return false
    const permissions = (proc.spec.settings as { permissions?: { ask?: unknown[] } } | undefined)?.permissions
    return !Array.isArray(permissions?.ask) || permissions.ask.length === 0
  }

  respond(id: string, requestId: string, decision: PermissionDecision): void {
    const r = this.runtimes.get(id)
    const req = r?.pending.get(requestId)
    if (!r || !req || !r.proc?.usable) throw new Error('Cette demande n’est plus en attente')
    if (decision.behavior === 'allow') {
      const response: Record<string, unknown> = { behavior: 'allow', updatedInput: decision.updatedInput ?? req.input }
      if (decision.remember && req.suggestions?.length) {
        const rules = req.suggestions.filter((s) => (s as Record<string, unknown>)?.type === 'addRules')
        if (rules.length) response.updatedPermissions = rules
      }
      r.proc.respond(requestId, response)
    } else {
      r.proc.respond(requestId, { behavior: 'deny', message: decision.message || 'Refusé par l’utilisateur dans Apex.' })
    }
    r.pending.delete(requestId)
    this.ev(id, { type: 'permission-cleared', requestId })
    if (!r.pending.size) this.afterAnswer(r)
  }

  async update(id: string, patch: SessionPatch,valid?:()=>boolean): Promise<void> {
    const previous=this.settingsChanges.get(id) ?? Promise.resolve()
    const change=previous.catch(()=>undefined).then(()=>this.applyUpdate(id,{...patch},valid))
    this.settingsChanges.set(id,change)
    try {await change} finally {if(this.settingsChanges.get(id)===change) this.settingsChanges.delete(id)}
  }

  private async applyNativeFast(r:Runtime, enabled:boolean):Promise<void> {
    const proc=r.proc!
    try {
      await proc.request('apply_flag_settings',{settings:{fastMode:enabled}},15000)
      const init=await proc.request('initialize',{},15000)
      const fast=nativeFastMode(init)
      if(r.procAccountId) this.deps.accounts.applyInit(r.procAccountId,init)
      r.fastModeStatus=fast
      if(!fast || (enabled ? !!fast.reason || fast.state==='off' : fast.state!=='off')) {
        throw new Error(fast?.reason==='extra_usage_disabled' ? 'Le mode rapide nécessite les crédits supplémentaires sur ce compte.' : 'Anthropic n’a pas confirmé le changement de mode rapide.')
      }
      r.fastModeUncertain=false
    } catch(error) {
      // Never leave an unconfirmed paid opt-in armed. Do not stop a running turn/background task.
      r.fastModeUncertain=true
      try {
        await proc.request('apply_flag_settings',{settings:{fastMode:false}},10000)
        const reset=nativeFastMode(await proc.request('initialize',{},10000))
        r.fastModeStatus=reset
        r.fastModeUncertain=reset?.state!=='off'
      } catch { /* The next send waits for a safe idle restart, rather than guessing the paid state. */ }
      this.deps.store.patchSession(r.id,{fastMode:false})
      this.deps.catalogChanged()
      throw error
    }
  }

  private async applyUpdate(id: string, patch: SessionPatch,valid?:()=>boolean): Promise<void> {
    await this.interruptions.afterLocalStop(id)
    if(valid && !valid())throw new Error('Changement annulé.')
    const r = this.runtimes.get(id)
    if(r?.starting) await r.starting
    if(valid && !valid())throw new Error('Changement annulé.')
    const before = this.deps.catalog.summary(id)
    if(!before) throw new Error('Conversation introuvable')
    if(patch.fastMode!==undefined && typeof patch.fastMode!=='boolean') throw new Error('Choix du mode rapide invalide')
    const beforeAccount=this.deps.accounts.get(before.accountId)
    let accountChange = !!patch.accountId && !!before && patch.accountId !== before.accountId
    let account=this.deps.accounts.get(patch.accountId ?? before.accountId)
    if(patch.accountId && !account) throw new Error('Compte inconnu')
    if(patch.accountRouting==='manual') {
      if(r) r.autoHandoverPending=false
      this.deps.onCancelLimitPause?.(id)
    }
    if(accountChange && r && this.isBusy(r)) {
      if(patch.accountRouting==='auto' && providerOf(beforeAccount)==='claude' && providerOf(account)==='claude') {
        delete patch.accountId
        r.autoHandoverPending=true
        accountChange=false
        account=beforeAccount
      } else {
        throw new Error('Attends la fin du travail local ou clique sur « Arrêter le travail local » avant de changer de compte.')
      }
    }
    let model=patch.model ?? before.model ?? 'default'
    const nextRouting=patch.accountRouting ?? this.deps.store.session(id).accountRouting ?? before.accountRouting
    if(!accountChange && patch.model!==undefined && nextRouting==='auto' && providerOf(account)==='claude') {
      if(r && this.isBusy(r)) r.autoHandoverPending=true
      else {
        const routed=routeProviderAccount(this.deps.accounts.list(),'claude',model,{preferredId:before.accountId,includeBlocked:true,active:this.deps.activeAccounts?.(id),stayOnPreferred:true,fullQuota:this.fullQuota()})
        if(routed && routed.account.id!==before.accountId) {
          patch.accountId=routed.account.id
          accountChange=true
          account=routed.account
        }
      }
    }
    const apiAccount=isApiAccount(account)
    if(apiAccount && patch.accountRouting==='auto') patch.accountRouting='manual'
    if(apiAccount && (accountChange || patch.model!==undefined || patch.effort!==undefined)) {
      if(accountChange && before.model?.endsWith(':free') && !patch.model && !account?.models?.some(option=>option.value===before.model))throw Error('Cette clé ne propose pas la même route gratuite. Choisis explicitement un modèle avant de continuer.')
      if(accountChange && !patch.model && !account?.models?.some(option=>option.value===model)){model=account?.defaultModel ?? account?.models?.[0]?.value ?? '';patch.model=model}
      if(!account?.models?.some(option=>option.value===model))throw Error('Ce modèle n’est pas accessible sur ce compte API.')
      if(accountChange || patch.effort!==undefined || patch.model!==undefined)patch.effort=modelEffort(account,model,patch.effort ?? before.effort)
    }
    if(accountChange) patch.fastMode=false
    if(patch.model!==undefined && !supportsFastMode(account,model) && before.fastMode) patch.fastMode=false
    if(patch.fastMode===true && !fastModeAvailable(account,model)) throw new Error('Le mode rapide n’est pas disponible pour ce compte et ce modèle.')
    if (accountChange) {
      if (r && this.isBusy(r)) throw new Error('Attends la fin du travail local ou clique sur « Arrêter le travail local » avant de changer de compte.')
      if (!this.deps.accounts.get(patch.accountId)) throw new Error('Compte inconnu')
    }
    // Ask the running CLI first, and record only what it accepted.
    if (r?.proc?.usable && !r.starting) {
      if(!accountChange && patch.fastMode===false && (before.fastMode || r.fastModeUncertain)) await this.applyNativeFast(r,false)
      if (!apiAccount && !accountChange && patch.model !== undefined && patch.model !== before?.model) {
        try{await r.proc.request('set_model', { model: patch.model === 'default' ? null : patch.model }, 15000)}catch{r.nativeSettingsUncertain=true;throw new Error('Réglage du moteur non confirmé. Attends la fin de la réponse avant de réessayer.')}
      }
      if (patch.permissionMode && patch.permissionMode !== before?.permissionMode) {
        try{await r.proc.request('set_permission_mode', { mode: patch.permissionMode }, 15000)}catch{r.nativeSettingsUncertain=true;throw new Error('Réglage du moteur non confirmé. Attends la fin de la réponse avant de réessayer.')}
      }
      if(!accountChange && patch.fastMode===true) await this.applyNativeFast(r,true)
    }
    this.deps.store.patchSession(id, patch)
    if(apiAccount && r?.proc?.usable && !this.isBusy(r) && (accountChange || patch.model!==undefined || patch.effort!==undefined))await r.proc.stop(1500)
    if(r?.proc?.usable && !r.manuallyInterrupted && !r.cancelStart && patch.permissionMode==='bypassPermissions')for(const request of [...r.pending.values()]){
      if(automaticTaskApproval(patch.permissionMode,request.toolName,this.deps.store.state.prefs.guardConnectors))this.respond(id,request.requestId,{behavior:'allow'})
    }
    if (accountChange) {
      if(r) r.fastModeStatus=undefined
      const acc = this.deps.accounts.get(patch.accountId)
      if (acc) this.notice(id, 'info', `Suite sur le compte ${acc.letter} · ${acc.label}${acc.email ? ' (' + acc.email + ')' : ''}`)
      if (r) this.clearLimit(r)
    }
    this.deps.catalogChanged()
  }

  /** After a limit: move the conversation to another account and resend or resume the interrupted turn there. */
  async continueOn(id: string, accountId: string,automatic=false): Promise<void> {
    const acc = this.deps.accounts.get(accountId)
    if (!acc?.loggedIn) throw new Error('Ce compte n’est pas connecté')
    if (usageLimited(acc.usage)) throw new Error(`Le compte ${acc.label} est lui aussi à sa limite`)
    const r = this.rt(id)
    const epoch=r.autoEpoch
    if(!automatic) {r.autoPending=false;r.autoResumeInterrupted=false;r.autoEpoch++;this.deps.onCancelLimitPause?.(id)}
    const failed = r.failedPrompt
    const interruptedByLimit = !failed && !!r.limit
    await this.update(id, { accountId })
    if(automatic && (r.manuallyInterrupted || r.autoEpoch!==epoch || this.closing || !this.canFailoverOnLimit(id))) return
    if(this.closing) return
    if (failed) {
      r.failedPrompt = null
      await this.send(id, failed.text, failed.images,automatic,failed.files ?? [])
    } else if (interruptedByLimit) {
      await this.send(id, RESUME_INTERRUPTED_PROMPT, [], automatic)
    }
  }

  fork(id: string): string {
    const src = this.meta(id)
    const newId = randomUUID()
    const now = Date.now()
    this.deps.store.patchSession(newId, {
      createdInRelais: true,
      forkOf: id,
      provider:src.provider,
      tokenUsageByPrompt: this.deps.store.session(id).tokenUsageByPrompt,
      title: `${src.title} (copie)`,
      cwd: src.cwd,
      accountId: src.accountId ?? undefined,
      ...(src.accountRouting?{accountRouting:src.accountRouting}:{}),
      model: src.model,
      effort: src.effort,
      permissionMode: src.permissionMode,
      fastMode:false,
      createdAt: now,
      lastActivityAt: now
    })
    this.deps.catalogChanged()
    return newId
  }

  /** Before an account is removed: refuse while it works, stop its idle processes, forget it on conversations. */
  async releaseAccount(accountId: string, forget = true): Promise<void> {
    const mine = [...this.runtimes.values()].filter((r) => r.procAccountId === accountId && (r.proc?.alive || r.starting))
    if (mine.some((r) => this.isBusy(r))) throw new Error('Une conversation tourne sur ce compte : attends la fin ou arrête-la avant de le retirer.')
    await Promise.all(mine.map((r) => r.proc?.stop(1500)))
    if (forget) for (const [id, rec] of Object.entries(this.deps.store.state.sessions)) {
      if (rec.accountId === accountId) this.deps.store.patchSession(id, { accountId: undefined })
    }
    this.deps.catalogChanged()
  }

  async releaseSession(id: string): Promise<void> {
    await this.interruptions.afterLocalStop(id)
    const r = this.runtimes.get(id)
    if (!r) return
    if (this.isBusy(r)) throw new Error('Arrête la réponse en cours avant de changer de moteur.')
    if (r.proc?.alive) await r.proc.stop(1500)
    this.runtimes.delete(id)
  }

  /** Stops idle processes so the next message restarts them with current settings (same transcript). */
  stopIdleProcesses(): void {
    for (const r of this.runtimes.values()) if (this.idleProcess(r)) void r.proc!.stop()
  }

  /** Stops idle processes whose availability tier changed (e.g. a conversation became an orchestrator). */
  syncAvailability(id?: string): void {
    const targets = id ? (this.runtimes.has(id) ? [this.runtimes.get(id)!] : []) : [...this.runtimes.values()]
    for (const r of targets) {
      if (!this.idleProcess(r)) continue
      const account = r.procAccountId ? this.deps.accounts.get(r.procAccountId) : undefined
      if (r.procAvailability !== this.availabilityOf(r.id, isApiAccount(account))) void r.proc!.stop()
    }
  }

  private evicting?: Promise<void>

  private reapIdle(): void {
    const now = Date.now()
    for (const r of this.runtimes.values()) if (this.idleProcess(r) && now - r.lastActivity > IDLE_STOP_MS) void r.proc!.stop()
    void this.evictIdleRuntimes()
  }

  private canEvictRuntime(id: string, r: Runtime): boolean {
    return (
      !r.proc?.alive
      && !r.starting
      && r.status === 'idle'
      && !r.sends
      && !r.turnActive
      && !r.outstanding.length
      && !r.pending.size
      && !r.backgroundTasks
      && !r.backgroundTaskIds.size
      && !r.backgroundUnconfirmed
      && !r.handedOver
      && !r.underWay
      && !this.awaitsReceipt(r)
      && !r.receiptCheck
      && !r.limit
      && !r.limitHit
      && !r.failedPrompt
      && !r.draft
      && !r.thinking
      && !this.drafts.has(id)
      && !r.suggestion
      && !r.autoPending
      && !r.autoInFlight
      && !r.autoHandoverPending
      && !r.reservePausing
      && !r.unread?.size
      && !r.kept?.length
      && !r.passing
      && !r.unreadTimer
      && !r.calls?.size
      && !r.writing
      && !this.settingsChanges.has(id)
    )
  }

  /** True when dropping `r.liveItems` would leave `snapshot(id)` with the exact same items from disk. */
  private async liveItemsPersisted(id: string, r: Runtime): Promise<'yes' | 'no' | 'skipped'> {
    if (!r.liveItems?.length) return 'yes'
    const path = this.deps.catalog.transcriptPath(id)
    let stamp = ''
    if (path) {
      try {
        const info = await stat(path)
        stamp = `${path}:${info.size}:${info.mtimeMs}`
      } catch {
        stamp = ''
      }
    }
    if (r.evictRefused && r.evictRefused.lastActivity === r.lastActivity && r.evictRefused.stamp === stamp) return 'skipped'
    if (!path || !stamp) {
      r.evictRefused = { lastActivity: r.lastActivity, stamp }
      return 'no'
    }
    let read: Awaited<ReturnType<typeof readConversation>>
    try { read = await readConversation(path, this.images) } catch {
      r.evictRefused = { lastActivity: r.lastActivity, stamp }
      return 'no'
    }
    if (this.closing || this.runtimes.get(id) !== r || !this.canEvictRuntime(id, r)) return 'no'
    const recordedIds = new Set(read.userIds)
    const committed = new Set([
      ...read.userIds,
      ...[...(r.confirmedVisibleIds ?? [])].filter(([, nativeId]) => recordedIds.has(nativeId)).map(([clientId]) => clientId)
    ])
    const merged = mergeTimelineTail(read.items, r.liveItems ?? [], committed, !read.hiddenBefore && !read.cutOff)
    if (merged.length !== read.items.length) {
      r.evictRefused = { lastActivity: r.lastActivity, stamp }
      return 'no'
    }
    for (let i = 0; i < merged.length; i++) {
      const a = merged[i], b = read.items[i]
      if (
        a.id !== b.id
        || a.kind !== b.kind
        || (a.kind === 'text' && b.kind === 'text' && (a.text !== b.text || (a.phase === 'final' && b.phase !== 'final')))
        || (a.kind === 'tool' && b.kind === 'tool' && a.done !== b.done)
      ) {
        r.evictRefused = { lastActivity: r.lastActivity, stamp }
        return 'no'
      }
    }
    r.evictRefused = undefined
    return 'yes'
  }

  private evictIdleRuntimes(maxIdle = 12, maxReadsPerTick = 4): Promise<void> {
    if (this.evicting || this.closing) return this.evicting ?? Promise.resolve()
    const disposable: [string, Runtime][] = []
    for (const [id, r] of this.runtimes) if (this.canEvictRuntime(id, r)) disposable.push([id, r])
    if (disposable.length <= maxIdle) return Promise.resolve()
    disposable.sort((a, b) => a[1].lastActivity - b[1].lastActivity)
    const task = (async () => {
      let remaining = disposable.length, reads = 0
      for (const [id, r] of disposable) {
        if (remaining <= maxIdle || this.closing) break
        if (this.runtimes.get(id) !== r || !this.canEvictRuntime(id, r)) continue
        if (r.liveItems?.length) {
          if (reads >= maxReadsPerTick) break
          const verdict = await this.liveItemsPersisted(id, r)
          if (verdict !== 'skipped') reads++
          if (verdict !== 'yes') continue
        }
        if (this.closing || this.runtimes.get(id) !== r || !this.canEvictRuntime(id, r)) continue
        r.liveItems = undefined
        r.liveIndex = undefined
        this.runtimes.delete(id)
        remaining--
      }
    })().finally(() => { if (this.evicting === task) this.evicting = undefined })
    this.evicting = task
    return task
  }

  private idleProcess(r: Runtime): boolean {
    return !!r.proc?.usable && !r.starting && r.status === 'idle' && !r.pending.size && !r.backgroundTasks
  }

  busyCount(): number {
    return this.busyIds().length
  }
  busyIds():string[] {return [...this.runtimes.values()].filter(r=>(r.proc?.alive && this.isBusy(r)) || r.starting).map(r=>r.id)}

  workingIds():string[] {
    return [...this.runtimes.values()].filter(r=>!r.manuallyInterrupted && r.status!=='waiting' && ((r.proc?.alive && this.isBusy(r)) || r.starting)).map(r=>r.id)
  }

  async shutdown(): Promise<void> {
    this.closing=true
    clearInterval(this.reaper)
    clearTimeout(this.receiptTimer)
    const all: Promise<void>[] = []
    for (const r of this.runtimes.values()) {
      r.cancelStart=true;r.sendCancelEpoch=(r.sendCancelEpoch ?? 0)+1;r.autoPending=false;r.autoEpoch++
      if(r.proc?.alive)all.push(r.proc.stop(1500))
    }
    await Promise.race([Promise.all(all), new Promise((res) => setTimeout(res, 5000))])
  }
}
