// Routes a stable Apex conversation to the selected account's engine. On an engine/account handover, preserve the
// visible timeline in Relais and start a new native segment with a bounded context handover.

import type { Antigravity } from './antigravity'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { handoffWithFiles } from '../shared/handoff'
import { DEFAULT_EFFORT,isApiAccount, providerOf, PROVIDER_LABELS, type Account, type AccountRouting, type LimitInfo, type Provider,type InterruptScope,type ConversationSnapshot, type ImageAttachment, type NewSessionInput, type PermissionDecision, type PermissionRequest, type RelaisEvent, type SessionPatch, type SessionSummary,type ItemPatch } from '../shared/types'
import {buildIndex,applyPatches} from '../shared/transcript'
import {mergeTimelineTail} from '../shared/timeline'
import {accountModel,accountMode,capPermissionMode,defaultAccountMode,modelEffort} from '../shared/accountModels'
import {accountReserveState,isFullQuotaActive,providerReserveStatus,routeProviderAccount,supportsAutoRouting,type AccountRouteCandidate,type ProviderReserveStatus} from '../shared/quota'
import type { Accounts } from './accounts'
import type { Catalog } from './catalog'
import type { CodexSessions } from './codexSessions'
import type { ConversationJournal } from './journal'
import type { ReservePauseInput } from './limitManager'
import type { SessionManager,ClaudeExhaustion } from './sessions'
import type { Store } from './store'
import type {RecoveryContext} from '../shared/recovery'
import {claudePoolExhausted,codexFallbackAccount} from '../shared/failover'
import {validateMessageFiles,type MessageFile,type LocalMessageFile} from '../shared/fileAttachments'
import {historyLimit,MAX_HISTORY_ITEMS,type ConversationOpenOptions} from '../shared/history'
import type { ConversationMailbox } from './conversationMailbox'
import {automaticTitle} from '../shared/titles'
import {fullQuotaOverageNotice,Interruptions,newConversationId,pauseWindow,reserveAttachmentsError,reservePauseNotice} from './engineRuntime'

interface Deps {
  store: Store
  accounts: Accounts
  claude: SessionManager
  codex: CodexSessions
  antigravity?: Antigravity
  catalog: Catalog
  mailbox?: ConversationMailbox
  journal: ConversationJournal
  changed: () => void
  emit: (event: RelaisEvent) => void
  settleSelfRoute?:(id:string)=>Promise<void>
  interrupted?:(id:string)=>void
  limitInfo?:(id:string)=>LimitInfo|undefined
  onReservePause?:(input:ReservePauseInput)=>void
  onCancelLimitPause?:(id:string)=>void
  fileContext?:(files:MessageFile[])=>Promise<LocalMessageFile[]>
  coordination?:(summaries:readonly SessionSummary[])=>ReadonlyMap<string,string>
  /** Live active-conversation counts by account for load-aware routing. Absent or undefined: legacy routing. */
  activeAccounts?:(excludeId?:string)=>ReadonlyMap<string,number>|undefined
  /**
   * Reuse one computed list until anything changes: a store write, an engine-level transition, an explicit
   * invalidateSummaries() (every event and catalog change in the app) or the end of the current synchronous run.
   */
  memoizeSummaries?:boolean
}

/** Structural equality of JSON-like summary values. */
function sameSummaryValue(a:unknown,b:unknown):boolean {
  if(a===b)return true
  if(typeof a!=='object' || typeof b!=='object' || a===null || b===null || Array.isArray(a)!==Array.isArray(b))return false
  if(Array.isArray(a)) {
    const other=b as unknown[]
    return a.length===other.length && a.every((value,index)=>sameSummaryValue(value,other[index]))
  }
  const left=a as Record<string,unknown>,right=b as Record<string,unknown>
  const keys=Object.keys(left)
  if(keys.length!==Object.keys(right).length)return false
  for(const key of keys)if(!Object.hasOwn(right,key) || !sameSummaryValue(left[key],right[key]))return false
  return true
}

export class Engines {
  private switches = new Map<string, Promise<void>>()
  private interruptions = new Interruptions()
  private preparedSends=new Map<string,Promise<unknown>>()
  private automaticFallbacks=new Map<string,{cancelled:boolean;task:Promise<boolean>}>()
  private memo?:{list:SessionSummary[];byId:Map<string,SessionSummary>;revision:unknown}
  /** Last summary handed out per conversation: kept while its content is unchanged, so consumers can compare by identity. */
  private shared=new Map<string,SessionSummary>()
  constructor(private deps: Deps) {}

  /** Something that summaries derive from changed outside the store: the next summaries() call recomputes. */
  invalidateSummaries():void {this.memo=undefined}

  private provider(id: string): Provider {
    return this.deps.store.session(id).provider ?? (this.deps.codex.owns(id) ? 'codex' : 'claude')
  }
  private engine(id: string): SessionManager | CodexSessions | Antigravity {
    const provider = this.provider(id)
    if (provider === 'antigravity') {
      if (!this.deps.antigravity) throw new Error('Moteur Antigravity indisponible.')
      return this.deps.antigravity
    }
    return provider === 'codex' ? this.deps.codex : this.deps.claude
  }
  private decorate(summary:SessionSummary,links?:ReadonlyMap<string,string>):SessionSummary {
    const switching=this.switches.has(summary.id) || (this.automaticFallbacks.has(summary.id) && !this.automaticFallbacks.get(summary.id)!.cancelled)
    const coordinatorId=links?.get(summary.id)
    const records=this.deps.store.session(summary.id).conversationConfigs
    const scheduledAccountId=records && Object.values(records).find(r=>r.targetId===summary.id && r.state==='scheduled')?.scheduled?.accountId
    const coordinatesPRs=!!this.deps.store.session(summary.id).coordinatedPullRequests?.length
    const launchRelaunch=!!this.deps.store.session(summary.id).launchRelaunch
    const pauseLimit=!summary.limit?this.deps.limitInfo?.(summary.id):undefined
    const limit=pauseLimit?{accountId:pauseLimit.accountId,resetsAt:pauseLimit.resetsAt,model:pauseLimit.model,reserve:pauseLimit.reserve,autoResume:pauseLimit.autoResume,resumeAt:pauseLimit.resumeAt}:undefined
    return switching || coordinatorId || scheduledAccountId || coordinatesPRs || launchRelaunch || limit?{...summary,...(coordinatesPRs?{coordinatesPRs:true}:{}),...(launchRelaunch?{launchRelaunch:true}:{}),...(scheduledAccountId?{scheduledAccountId}:{}),...(switching?{transition:'switching' as const}:{}),...(coordinatorId?{coordinatorId}:{}),...(limit?{limit}:{})}:summary
  }
  summary(id: string): SessionSummary | undefined {const provider=this.provider(id),summary=provider==='antigravity'?this.deps.antigravity?.summary(id):provider==='codex'?this.deps.codex.summary(id):this.deps.catalog.summary(id);return summary?this.decorate(summary):undefined}
  nativeTitle(id: string): string | undefined { return this.provider(id)==='antigravity'?undefined:this.provider(id)==='codex'?this.deps.codex.nativeTitle?.(id):this.deps.catalog.nativeTitle?.(id) }
  /** Organizer placement is a property of the whole list, so it is resolved here rather than per summary. */
  summaries(): SessionSummary[] {
    return this.deps.memoizeSummaries?this.current().list.slice():this.computeSummaries()
  }
  /** The listed summary of one conversation, group link included: what summaries().find(item=>item.id===id) returns. */
  listed(id:string):SessionSummary|undefined {
    return this.deps.memoizeSummaries?this.current().byId.get(id):this.computeSummaries().find(item=>item.id===id)
  }
  private current():{list:SessionSummary[];byId:Map<string,SessionSummary>} {
    const revision=this.deps.store.revision
    if(this.memo && this.memo.revision===revision)return this.memo
    const next=new Map<string,SessionSummary>(),byId=new Map<string,SessionSummary>()
    const list=this.computeSummaries().map(summary=>{
      const previous=this.shared.get(summary.id),kept=previous && sameSummaryValue(previous,summary)?previous:summary
      next.set(summary.id,kept)
      if(!byId.has(summary.id))byId.set(summary.id,kept)
      return kept
    })
    this.shared=next
    const memo={list,byId,revision}
    this.memo=memo
    // Never beyond the current synchronous run: state that changes without any signal is read fresh next time.
    queueMicrotask(()=>{if(this.memo===memo)this.memo=undefined})
    return memo
  }
  private computeSummaries(): SessionSummary[] {
    const list=[...this.deps.catalog.summaries(), ...this.deps.codex.summaries(), ...(this.deps.antigravity?.summaries() ?? [])]
    const links=this.deps.coordination?.(list)
    return list.map(summary=>this.decorate(summary,links)).sort((a, b) => b.lastActivityAt - a.lastActivityAt)
  }

  /** The engine's own id for the current native segment of the conversation. */
  private nativeId(id:string):string|undefined {
    const provider=this.provider(id),rec=this.deps.store.session(id)
    return provider==='antigravity'?rec.antigravitySessionId:provider==='codex'?this.deps.codex.nativeThreadId(id):rec.claudeSessionId ?? id
  }
  recoveryContext(id:string):RecoveryContext | undefined {
    const summary=this.summary(id)
    if(!summary) return undefined
    const provider=this.provider(id)
    return {id,title:summary.title,accountId:summary.accountId,provider,nativeId:this.nativeId(id),...(provider==='antigravity' && summary.status==='starting'?{preparing:true}:{})}
  }
  workingConversations():RecoveryContext[] {
    const automatic=[...this.automaticFallbacks].filter(([,state])=>!state.cancelled).map(([id])=>id)
    return [...new Set([...this.deps.claude.workingIds(),...this.deps.codex.workingIds(),...(this.deps.antigravity?.workingIds() ?? []),...automatic])].flatMap(id=>{const context=this.recoveryContext(id);return context?[context]:[]})
  }
  /** Conversations currently answering, counted by account id. */
  activeByAccount(excludeId?:string):Map<string,number> {
    const counts=new Map<string,number>()
    for(const item of this.workingConversations()) {
      if(item.id===excludeId || !item.accountId)continue
      if(this.summary(item.id)?.status==='waiting')continue
      counts.set(item.accountId,(counts.get(item.accountId) ?? 0)+1)
    }
    return counts
  }
  busyCount():number {return new Set([...this.deps.claude.busyIds(),...this.deps.codex.busyIds(),...(this.deps.antigravity?.busyIds() ?? []),...this.switches.keys(),...[...this.automaticFallbacks].filter(([,state])=>!state.cancelled).map(([id])=>id)]).size}

  async snapshot(id: string,options:ConversationOpenOptions={},internal=false,attempt=0): Promise<ConversationSnapshot> {
    const view=await this.nativeSnapshot(id,options,internal,attempt)
    return this.deps.mailbox?.snapshot(view,historyLimit(options.limit)) ?? view
  }

  private async nativeSnapshot(id:string,options:ConversationOpenOptions,internal:boolean,attempt:number):Promise<ConversationSnapshot> {
    if(!internal)await this.switches.get(id)
    if (this.deps.store.session(id).deleted) throw new Error('Cette conversation a été supprimée d’Apex.')
    const generation=()=>{const rec=this.deps.store.session(id);return JSON.stringify([rec.provider,rec.accountId,rec.threadId,rec.claudeSessionId,rec.antigravitySessionId])}
    const before=generation(),snapshot = await this.engine(id).snapshot(id,options)
    const mission = this.deps.store.session(id).preparedMission
    const pauseLimit = !snapshot.limit ? this.deps.limitInfo?.(id) : undefined
    const s = mission || pauseLimit ? { ...snapshot, ...(mission ? { preparedMission:mission } : {}), ...(pauseLimit ? { limit: pauseLimit } : {}) } : snapshot
    if(!internal && this.switches.has(id))await this.switches.get(id)
    if(this.deps.store.session(id).deleted)throw new Error('Cette conversation a été supprimée d’Apex.')
    if(!internal && before!==generation()){
      if(attempt>=2)throw new Error('Le moteur a changé pendant la lecture. Réessaie.')
      return this.nativeSnapshot(id,options,false,attempt+1)
    }
    if (this.provider(id) === 'antigravity') return s
    if (this.deps.journal.has(id)) {
      const journal=await this.deps.journal.readAsync(id),nativeIds=new Set(s.items.map(item=>item.id)),overlap=journal.findIndex(item=>nativeIds.has(item.id))
      const prefix=overlap>=0?journal.slice(0,overlap):s.items.length?journal:[]
      const tail=mergeTimelineTail(s.items,overlap>=0?journal.slice(overlap):journal,new Set(s.committedUserIds ?? []),!s.hiddenBefore && !s.history?.limited)
      const items=prefix.slice(),index=buildIndex(items);applyPatches(items,index,tail as unknown as ItemPatch[])
      const limit=historyLimit(options.limit),hiddenBefore=Math.max(0,items.length-limit)
      return { ...s, items: items.slice(-limit), hiddenBefore,history:{...s.history,limit,hasMore:(hiddenBefore>0 && limit<MAX_HISTORY_ITEMS) || !!s.history?.hasMore,limited:!!s.history?.limited || (hiddenBefore>0 && limit>=MAX_HISTORY_ITEMS)} }
    }
    return s
  }

  start(input: NewSessionInput, text: string, images: ImageAttachment[],files:MessageFile[]=[],valid?:()=>boolean,organizerAccountId?:string,messageId?:string): Promise<string> {
    if(valid && !valid())throw new Error('Création de conversation annulée.')
    if(input.coordinatorId!==undefined) {
      const parent=typeof input.coordinatorId==='string'?this.summary(input.coordinatorId):undefined
      if(!parent || parent.archived || (parent.accountId!==(organizerAccountId ?? input.accountId)))throw new Error('Organisateur indisponible pour cette création.')
    }
    if(input.autoTitle!==undefined)input={...input,autoTitle:automaticTitle(input.autoTitle)}
    files=validateMessageFiles(files,images.length)
    if(input.projectId!==undefined && (typeof input.projectId!=='string' || !this.deps.store.state.projects?.some(project=>project.id===input.projectId)))throw new Error('Projet introuvable.')
    let a = this.deps.accounts.get(input.accountId)
    if (!a) throw new Error('Choisis un compte')
    if (input.accountRouting === 'auto') {
      const p = providerOf(a)
      if (supportsAutoRouting(p)) {
        const active = this.deps.activeAccounts?.()
        const fullQuota = this.fullQuota()
        const pool = providerReserveStatus(this.deps.accounts.list(), p, input.model, { preferredId: a.id, active, fullQuota })
        const routed = pool.available ?? routeProviderAccount(this.deps.accounts.list(), p, input.model, { preferredId: a.id, includeBlocked: true, active, fullQuota })
        if (routed) {
          a = routed.account
          input = { ...input, accountId: a.id, accountRouting: 'auto' }
        }
      } else {
        input = { ...input, accountRouting: 'manual' }
      }
    }
    if (providerOf(a) === 'antigravity') {
      if (!this.deps.antigravity) throw new Error('Moteur Antigravity indisponible.')
      const canAuto = input.accountRouting === 'auto' || (input.accountRouting !== 'manual' && this.deps.store.state.prefs.autoSwitch)
      const fullQuota = this.fullQuota()
      const reserve = canAuto && this.deps.onReservePause ? this.googleReserve(a, input.model, input.accountRouting) : undefined
      if (reserve?.pool.allConstrained && (fullQuota || reserve.state.tier !== 'overage')) {
        if (!isAbsolute(input.cwd) || !statSync(input.cwd, { throwIfNoEntry: false })?.isDirectory()) {
          throw new Error('Choisis un dossier de travail existant.')
        }
        if (images.length || files.length) throw new Error(reserveAttachmentsError('Google', fullQuota, this.lang()))
        const id = newConversationId(input.id, id => !!this.deps.store.state.sessions[id])
        const now = Date.now()
        this.deps.store.patchSession(id, {
          provider: 'antigravity', createdInRelais: true, accountId: a.id,
          ...(input.accountRouting ? { accountRouting: input.accountRouting } : {}),
          cwd: input.cwd, model: input.model, effort: input.effort,
          permissionMode: accountMode(a, input.permissionMode ?? defaultAccountMode(a, this.deps.store.state.prefs)),
          createdAt: now, lastActivityAt: now,
          categoryOverride: input.categoryOverride, projectId: input.projectId, autoTitle: input.autoTitle,
          coordinatorId: input.coordinatorId, firstPrompt: text.slice(0, 500)
        })
        this.deps.store.rememberCwd(input.cwd)
        this.pauseGoogleSend(id, a, input.model, text, reserve, fullQuota)
        return Promise.resolve(id)
      }
      return this.deps.antigravity.startSession(input,text,images,files,valid,messageId)
    }
    return (providerOf(a) === 'codex' ? this.deps.codex : this.deps.claude).startSession(input, text, images,files,valid,messageId)
  }

  async send(id: string, text: string, images: ImageAttachment[],files:MessageFile[]=[],valid?:()=>boolean,preserveUnread=false,interactive: boolean | 'phone' = false,messageId?:string): Promise<void> {
    await this.interruptions.afterLocalStop(id)
    if(valid && !valid())throw new Error('Envoi annulé.')
    files=validateMessageFiles(files,images.length)
    if (this.deps.store.session(id).deleted) throw new Error('Cette conversation a été supprimée d’Apex.')
    const automatic=this.automaticFallbacks.get(id)
    if(automatic) {automatic.cancelled=true;this.invalidateSummaries();await automatic.task.catch(()=>false)}
    if(interactive)await this.deps.settleSelfRoute?.(id)
    await this.switches.get(id)
    if(valid && !valid())throw new Error('Envoi annulé.')
    const provider = this.provider(id)
    const pendingMission=this.preparedSends.get(id)
    if(pendingMission){await pendingMission.catch(()=>undefined);return this.send(id,text,images,files,valid,preserveUnread,interactive,messageId)}
    const mission = this.deps.store.session(id).preparedMission
    if (mission && interactive !== true) {
      if (isApiAccount(this.deps.accounts.get(this.deps.store.session(id).accountId ?? undefined)))
        throw new Error('Cette mission attend ton premier envoi dans le composeur sur le Mac.')
      text = `${mission}\n\n${text}`
    }
    // Native conversations can exist in the catalog before they have any local override record.
    // Staging an outgoing message needs that record, without falsely marking the conversation read.
    if(preserveUnread && !this.deps.store.state.sessions[id]) {
      if(!this.summary(id))throw new Error('Conversation introuvable.')
      this.deps.store.patchSession(id,{})
    }
    if(!preserveUnread && this.deps.store.setUnread(id,false)) {this.deps.emit({type:'unread',sessionId:id,unread:false});this.deps.changed()}
    // A tracked recovery resume must stay on its original native Google session; auto-handover here would clear
    // antigravitySessionId and immediately trip the recovery guard ("Envoi Antigravity annulé.").
    const isRecoveryResume = !!messageId && this.deps.store.state.recovery?.[id]?.receiptId === messageId
    if (provider === 'antigravity' && this.deps.antigravity && !this.deps.antigravity.busyIds().includes(id) && !isRecoveryResume) {
      const routing = this.deps.store.session(id).accountRouting
      const canAuto = routing === 'auto' || (routing !== 'manual' && this.deps.store.state.prefs.autoSwitch)
      const current = canAuto ? this.summary(id) : undefined
      const currentAccount = current?.accountId ? this.deps.accounts.get(current.accountId) : undefined
      if (current && currentAccount) {
        const model = current.model ?? ''
        const fullQuota = this.fullQuota()
        const reserve = this.googleReserve(currentAccount, model, routing, id)
        if (reserve?.pool.available) {
          if (reserve.pool.available.account.id !== current.accountId) {
            await this.update(id, { accountId: reserve.pool.available.account.id, ...(routing === 'auto' ? { accountRouting: 'auto' } : {}) }, true, valid, true)
          }
        } else if (reserve?.pool.allConstrained && (fullQuota || reserve.state.tier !== 'overage') && this.deps.onReservePause) {
          if (images.length || files.length) throw new Error(reserveAttachmentsError('Google', fullQuota, this.lang()))
          this.pauseGoogleSend(id, currentAccount, model, text, reserve, fullQuota)
          return
        }
      }
    }
    if (provider !== 'claude') this.deps.onCancelLimitPause?.(id)
    const dispatch=async()=>{
      const outcome=provider==='codex'?await this.deps.codex.send(id,text,images,valid,files,messageId)
        :provider==='antigravity' && this.deps.antigravity?await this.deps.antigravity.send(id,text,images,files,valid,messageId)
        :await this.deps.claude.send(id,text,images,false,files,valid,messageId,interactive!==false)
      if(mission && this.deps.store.session(id).preparedMission===mission)this.deps.store.patchSession(id,{preparedMission:undefined})
      if(preserveUnread && outcome==='unconfirmed')throw Error('Le moteur n’a pas confirmé cet envoi. Vérifie le fil avant toute nouvelle tentative.')
    }
    const task=dispatch()
    if(mission)this.preparedSends.set(id,task)
    try{await task}finally{if(mission)this.preparedSends.delete(id)}
  }
  interrupt(id: string, scope:InterruptScope='foreground'): Promise<void> {
    const covering=this.interruptions.covering(id,scope)
    if(covering)return covering
    this.deps.onCancelLimitPause?.(id)
    this.deps.interrupted?.(id)
    const automatic=this.automaticFallbacks.get(id);if(automatic){automatic.cancelled=true;this.invalidateSummaries()}
    return this.interruptions.run(id,scope,()=>this.provider(id)==='antigravity' && this.deps.antigravity?this.deps.antigravity.interrupt(id,scope):this.provider(id)==='codex'?this.deps.codex.interrupt(id):this.deps.claude.interrupt(id,scope))
  }

  private fullQuota():boolean {return isFullQuotaActive(this.deps.store.state.prefs)}
  private lang():'fr'|'en' {return this.deps.store.state.prefs.language==='en'?'en':'fr'}

  /** When a Google account routes automatically or reached its reserve: the pool its conversation may move to. */
  private googleReserve(account:Account,model:string,routing:AccountRouting|undefined,excludeId?:string):{state:AccountRouteCandidate;pool:ProviderReserveStatus}|undefined {
    const fullQuota=this.fullQuota()
    const state=accountReserveState(account,model)
    if(routing!=='auto' && state.tier!=='reserve' && state.tier!=='blocked' && !(fullQuota && state.tier==='overage'))return undefined
    return {state,pool:providerReserveStatus(this.deps.accounts.list(),'antigravity',model,{preferredId:account.id,active:this.deps.activeAccounts?.(excludeId),stayOnPreferred:!!excludeId,fullQuota})}
  }

  /** A send now would only be parked until the quota reserve reopens. Same rule as the two sends that park (here and in sessions.ts). */
  reserved(id:string):boolean {
    const summary=this.summary(id),account=this.deps.accounts.get(summary?.accountId ?? undefined),provider=providerOf(account)
    if(!summary || !account || !supportsAutoRouting(provider))return false
    const routing=this.deps.store.session(id).accountRouting,model=summary.model ?? ''
    if(routing==='manual' || (routing!=='auto' && !this.deps.store.state.prefs.autoSwitch))return false
    const fullQuota=isFullQuotaActive(this.deps.store.state.prefs)
    const {tier}=accountReserveState(account,model)
    if((!fullQuota && tier==='overage') || (routing!=='auto' && tier!=='reserve' && tier!=='blocked' && !(fullQuota && tier==='overage')))return false
    const pool=providerReserveStatus(this.deps.accounts.list(),provider,model,{preferredId:account.id,active:this.deps.activeAccounts?.(id),stayOnPreferred:true,fullQuota})
    return !pool.available && pool.allConstrained
  }

  /** Every Google account is in its reserve (or reached 100 % of included quota): the send waits, and resumes by itself once credits reopen. */
  private pauseGoogleSend(id:string,account:Account,model:string,text:string,{state,pool}:{state:AccountRouteCandidate;pool:ProviderReserveStatus},fullQuota=false):void {
    const window=pool.reserveWindow ?? state.reserveWindow
    const lang=this.lang()
    const noticeText=fullQuota?fullQuotaOverageNotice(account.label,lang):reservePauseNotice(window,lang)
    const notice:ItemPatch={id:`n-${randomUUID()}`,kind:'notice',tone:'info',text:noticeText}
    this.deps.journal.append(id,[notice])
    this.deps.emit({type:'session',sessionId:id,event:{type:'items',patches:[notice]}})
    this.deps.onReservePause!({id,provider:'antigravity',accountId:account.id,model,reason:fullQuota?'limit':'reserve',...pauseWindow(window),pendingPrompt:text,dueAt:pool.nextResetAtMs ?? state.earliestResetMs})
  }
  respond(id: string, requestId: string, decision: PermissionDecision): void { return this.engine(id).respond(id, requestId, decision) }
  /** The engine's own pending request object (read only; the iPhone checks it has not been replaced). */
  pendingRequest(id: string, requestId: string): PermissionRequest | undefined { return this.engine(id).pendingRequest(id, requestId) }
  hasPendingRequests(id:string):boolean {return this.engine(id).hasPendingRequests(id)}
  /** Everything a conversation is waiting for, whether or not a window has it open (read only). */
  pendingRequests(id: string): PermissionRequest[] { return this.engine(id).pendingRequests(id) }
  isSwitching(id: string): boolean { return this.switches.has(id) }

  async update(id: string, patch: SessionPatch,automatic=false,valid?:()=>boolean,localAccountChange: boolean | 'organizer' | 'phone' = false): Promise<void> {
    await this.interruptions.afterLocalStop(id)
    if(valid && !valid())throw new Error('Changement annulé.')
    if(!automatic) {const pending=this.automaticFallbacks.get(id);if(pending){pending.cancelled=true;this.invalidateSummaries();await pending.task.catch(()=>false)}}
    if(valid && !valid())throw new Error('Changement annulé.')
    if (this.switches.has(id)) throw new Error('Le changement de moteur est en cours.')
    const current = this.summary(id)
    if (!current) throw new Error('Conversation introuvable')
    if (patch.accountRouting === 'manual' || (!automatic && patch.accountId && patch.accountId !== current.accountId)) {
      this.deps.onCancelLimitPause?.(id)
    }
    const a = patch.accountId ? this.deps.accounts.get(patch.accountId) : undefined
    if (patch.accountId && !a) throw new Error('Compte introuvable')
    if(!localAccountChange && a && providerOf(a)!==this.provider(id) && (providerOf(a)==='antigravity' || this.provider(id)==='antigravity'))
      throw new Error('Choisis le compte dans le composeur Apex sur le Mac.')
    if (a && providerOf(a) === 'antigravity' && this.provider(id) === 'antigravity' && a.id !== current.accountId && patch.accountRouting === 'auto' && ['running', 'starting', 'waiting'].includes(current.status)) {
      const { accountId: _deferred, ...rest } = patch
      return this.engine(id).update(id, { ...rest, accountRouting: 'auto' }, valid)
    }
    const handover = a && (providerOf(a) !== this.provider(id) || ((providerOf(a) === 'codex' || providerOf(a) === 'antigravity') && a.id !== current.accountId))
    if (!handover) return this.engine(id).update(id, patch,valid)
    // Agent-initiated (configure_conversation, including on itself) and automatic handovers never loosen guardrails:
    // the conversation keeps the stricter of its current mode and the new account's default. Only the user's own
    // composer or iPhone switch may adopt a looser account default.
    const p = this.handover(id, patch,valid,localAccountChange === true,localAccountChange === 'organizer' || automatic)
    this.switches.set(id, p)
    this.invalidateSummaries()
    this.deps.changed()
    try { await p } finally { if (this.switches.get(id) === p) this.switches.delete(id);this.invalidateSummaries();this.deps.changed() }
  }

  private async handover(id: string, patch: SessionPatch,valid?:()=>boolean,stopForGoogle=false,keepStricter=false): Promise<void> {
    const check=()=>{if(valid && !valid())throw new Error('Changement annulé.')}
    check()
    const from = this.summary(id)!
    let account = this.deps.accounts.get(patch.accountId)!
    if (!account.loggedIn) throw new Error('Connecte ce compte avant de lui transmettre la conversation.')
    if (from.status !== 'idle' && from.status !== 'error') {
      if (!stopForGoogle || (from.provider!=='antigravity' && providerOf(account)!=='antigravity') || from.heldElsewhere || from.background?.count || from.pendingMessages?.queued)
        throw new Error('Arrête la réponse en cours avant de changer de moteur.')
      if (providerOf(account)!=='claude' && (!account.models?.length || (patch.model && !account.models.some(model=>model.value===patch.model)))) throw new Error('Modèle indisponible sur le compte choisi.')
      await this.interrupt(id, 'foreground')
      const deadline = Date.now() + 10000
      while (true) {
        check()
        const current = this.summary(id)
        if (!current || current.accountId !== from.accountId) throw new Error('La conversation a changé pendant l’arrêt.')
        if (current.status === 'idle' || current.status === 'error') break
        if (Date.now() >= deadline) throw new Error('La réponse se termine encore. Réessaie le changement de compte dans ce fil.')
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    }
    const snapshot = await this.snapshot(id,{limit:MAX_HISTORY_ITEMS},true)
    check()
    account=this.deps.accounts.get(patch.accountId)!
    if(!account?.loggedIn)throw new Error('Connecte ce compte avant de lui transmettre la conversation.')
    if(isApiAccount(account) && from.model?.endsWith(':free') && !patch.model && !account.models?.some(model=>model.value===from.model))throw new Error('Cette clé ne propose pas la même route gratuite. Choisis explicitement un modèle avant de continuer.')
    const requested=patch.model ?? (account.models?.some(option=>option.value===from.model)?from.model:undefined)
    if(requested && providerOf(account)!=='claude' && !account.models?.some(option=>option.value===requested))throw new Error('Ce modèle n’est pas accessible sur ce compte.')
    const model=requested ?? accountModel(account, from.provider === 'antigravity' ? this.deps.store.state.prefs.defaultModel : undefined)
    if(!model)throw new Error('Aucun modèle disponible pour ce compte. Clique sur Vérifier dans Comptes.')
    const context = await handoffWithFiles(snapshot.items, from.cwd, PROVIDER_LABELS[from.provider ?? 'claude'], this.deps.fileContext)
    check()
    const verifyTarget=()=>{const current=this.deps.accounts.get(account.id);if(!current?.loggedIn || current.configDir!==account.configDir || (providerOf(current)!=='claude' && !current.models?.some(option=>option.value===model)))throw new Error('Le compte ou ses modèles ont changé pendant le transfert. Réessaie.')}
    verifyTarget()
    const rec = this.deps.store.session(id)
    const oldProvider = this.provider(id)
    const nativeId = this.nativeId(id)
    await this.engine(id).releaseSession(id)
    // Parsed off the main thread's critical path; the check and the append below stay one synchronous step.
    await this.deps.journal.readAsync(id)
    check()
    verifyTarget()
    if (!this.deps.journal.read(id).length) this.deps.journal.append(id, snapshot.items)
    const provider = providerOf(account)
    const prefs = this.deps.store.state.prefs
    const mode = provider === 'antigravity' || oldProvider === 'antigravity'
      ? defaultAccountMode(account, prefs) : from.permissionMode ?? prefs.defaultMode
    const previousMode = from.permissionMode ?? defaultAccountMode(this.deps.accounts.get(from.accountId), prefs)
    const nextMode = accountMode(account, patch.permissionMode ?? mode)
    const effort = modelEffort(account,model,patch.effort ?? account.defaultEffort ?? DEFAULT_EFFORT)
    this.deps.store.patchSession(id, {
      ...patch, provider, accountId: account.id,
      accountRouting: supportsAutoRouting(provider) ? (patch.accountRouting ?? 'manual') : undefined,
      createdInRelais: true, fastMode:false,
      title: rec.title ?? (!rec.createdInRelais ? from.title : undefined),
      autoTitle: rec.autoTitle ?? (from.title !== 'Nouvelle conversation' ? from.title : undefined),
      // A label derived from the first prompt is carried over, but the agent may still name the conversation.
      ...(rec.title || rec.autoTitle || !rec.createdInRelais ? {} : { autoTitlePending: true }),
      cwd: from.cwd, model, effort, pinned: from.pinned, archived: from.archived,
      createdAt: from.createdAt, permissionMode: keepStricter ? accountMode(account, capPermissionMode(previousMode, nextMode)) : nextMode,
      threadId: undefined, antigravitySessionId: undefined, claudeSessionId: provider !== 'codex' && provider !== 'antigravity' ? randomUUID() : undefined,
      outgoingMessages: undefined,
      nativeSegments: [...(rec.nativeSegments ?? []), ...(nativeId && from.accountId ? [{ provider: oldProvider, accountId: from.accountId, nativeId }] : [])],
      handoffContext: context,
      lastActivityAt: Date.now()
    })
    const notice: ItemPatch = { id: randomUUID(), kind: 'notice', tone: 'info', text: `Suite avec ${PROVIDER_LABELS[provider]} · ${account.label}. Le contexte utile du fil sera transmis au prochain message.` }
    if (provider === 'antigravity') this.deps.journal.append(id, [notice])
    this.deps.emit({ type: 'session', sessionId: id, event: { type: 'items', patches: [notice] } })
    this.deps.emit({ type: 'session', sessionId: id, event: { type: 'limit', limit: null } })
    this.deps.changed()
  }

  async continueOn(id: string, accountId: string): Promise<void> {
    if (this.provider(id) !== 'codex' && this.provider(id) !== 'antigravity' && providerOf(this.deps.accounts.get(accountId)) === this.provider(id)) return this.deps.claude.continueOn(id, accountId)
    await this.update(id, { accountId })
  }

  afterClaudeExhaustion(failure:ClaudeExhaustion):Promise<boolean> {
    const existing=this.automaticFallbacks.get(failure.id)
    if(existing) return existing.task
    const state={cancelled:false,task:Promise.resolve(false)}
    this.automaticFallbacks.set(failure.id,state)
    this.invalidateSummaries()
    this.deps.changed()
    state.task=this.fallbackToCodex(failure,state).finally(()=>{if(this.automaticFallbacks.get(failure.id)===state)this.automaticFallbacks.delete(failure.id);this.invalidateSummaries();this.deps.changed()})
    return state.task
  }
  private async fallbackToCodex(failure:ClaudeExhaustion,state:{cancelled:boolean}):Promise<boolean> {
    const {store,accounts}=this.deps
    const permitted=()=>!state.cancelled && failure.valid() && store.state.prefs.autoSwitch && store.state.prefs.fallbackToChatGPT===true && !store.session(failure.id).deleted
    const from=this.summary(failure.id)
    if(!permitted() || !from || providerOf(from)!=='claude' || from.accountId!==failure.accountId || !claudePoolExhausted(accounts.list(),failure.failedAccounts)) return false
    let target=codexFallbackAccount(accounts.list(),store.state.prefs.defaultAccountId)
    if(!target && accounts.codex) {
      for(const account of accounts.list().filter(account=>providerOf(account)==='codex' && account.loggedIn && !account.models?.length)) await accounts.codex.refresh(account.id).catch(()=>undefined)
      target=codexFallbackAccount(accounts.list(),store.state.prefs.defaultAccountId)
    }
    if(!target || !permitted() || !claudePoolExhausted(accounts.list(),failure.failedAccounts)) return false
    const preferred = accountModel(target)
    const model=target.models!.find(option=>option.value===preferred) ?? target.models![0]
    const candidates=[from.effort,target.defaultEffort,model.defaultEffort,...(model.efforts ?? [])]
    const effort=candidates.find(value=>value && (!model.efforts?.length || model.efforts.includes(value))) ?? DEFAULT_EFFORT
    await this.update(failure.id,{accountId:target.id,model:model.value,effort},true)
    if(!permitted() || this.summary(failure.id)?.accountId!==target.id || !accounts.get(target.id)?.loggedIn) return false
    // Internal continuation: do not mark the conversation read or cancel its own fallback intent.
    try {await this.deps.codex.send(failure.id,failure.prompt.text,failure.prompt.images,permitted,failure.prompt.files ?? [])}
    catch(error) {if(!permitted())return false;throw error}
    return true
  }

  async fork(id: string): Promise<string> {
    const copy = await this.engine(id).fork(id)
    this.deps.store.patchSession(copy,{projectId:this.deps.store.session(id).projectId,projectMemory:undefined})
    this.deps.changed()
    if (this.deps.journal.has(id)) await this.deps.journal.readAsync(id)
    if (this.deps.journal.has(id)) this.deps.journal.seed(copy, this.deps.journal.read(id))
    return copy
  }

  async remove(id: string, valid?:()=>boolean): Promise<void> {
    if(valid && !valid())throw Error('Suppression annulée.')
    const automatic=this.automaticFallbacks.get(id);if(automatic){automatic.cancelled=true;this.invalidateSummaries();await automatic.task.catch(()=>false)}
    if (this.switches.has(id)) throw new Error('Attends la fin du changement de moteur.')
    if (!this.summary(id)) throw new Error('Conversation introuvable')
    if(valid && !valid())throw Error('Suppression annulée.')
    await this.engine(id).releaseSession(id)
    if(valid && !valid())throw Error('Suppression annulée.')
    this.deps.onCancelLimitPause?.(id)
    this.deps.mailbox?.remove(id)
    this.deps.journal.remove(id)
    this.deps.store.patchSession(id, { deleted: true, handoffContext: undefined, firstPrompt: undefined,outgoingMessages:undefined })
    this.deps.store.flush()
    this.deps.changed()
    this.deps.emit({ type: 'session-removed', sessionId: id })
  }
}
