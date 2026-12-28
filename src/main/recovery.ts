import type {Store} from './store'
import {randomUUID} from 'node:crypto'
import {isApiAccount} from '../shared/types'
import {
  RECOVERY_AFTER_UPDATE_MS,
  RECOVERY_EXPIRE_MS,
  RECOVERY_REASON_LABELS,
  RECOVERY_STALE_MS,
  RESUME_INTERRUPTED_PROMPT,
  type GoogleResumeReceipt,
  type InterruptedConversation,
  type RecoveryBatchProgress,
  type RecoveryContext,
  type RecoveryDismissScope,
  type RecoveryReasonCode,
  type RecoveryRecord,
  type RecoveryResult,
  type RecoveryStatus,
  type RecoveryView
} from '../shared/recovery'

export type RecoveryUnavailable = string | {code:RecoveryReasonCode; detail?:string} | undefined

interface Deps {
  store:Store
  active:()=>RecoveryContext[]
  context:(id:string)=>RecoveryContext | undefined
  unavailable:(id:string)=>RecoveryUnavailable
  /** `byUser`: the user asked to resume this batch, as opposed to Apex after an update. */
  send:(id:string,prompt:string,valid:()=>boolean,interactive:boolean,messageId?:string,byUser?:boolean)=>Promise<void|'parked'|'unconfirmed'>
  changed:(view:RecoveryView)=>void
  isArchived?:(id:string)=>boolean
  now?:()=>number
}

function inferReasonCode(detail:string):RecoveryReasonCode | undefined {
  const lower=detail.toLowerCase()
  if(/reconnect|sign(?:ed)? out|non connecté|déconnecté/.test(lower)) return 'account_signed_out'
  if(/limit|limite/.test(lower)) return 'account_limited'
  if(/another app|autre app|held/.test(lower)) return 'held_elsewhere'
  if(/archiv/.test(lower)) return 'archived'
  if(/already active|déjà active/.test(lower)) return 'already_active'
  if(/not found|introuvable|supprim/.test(lower)) return 'missing_session'
  return undefined
}

function normalizeUnavailable(value:RecoveryUnavailable):{code?:RecoveryReasonCode; detail?:string} | undefined {
  if(!value) return undefined
  if(typeof value==='string') return {code:inferReasonCode(value),detail:value}
  return value
}

function reasonFallbackText(code?:RecoveryReasonCode,detail?:string):string | undefined {
  if(detail) return detail
  return code?RECOVERY_REASON_LABELS[code][1]:undefined
}

/** Moves a record to `phase`, with `reasonCode` as its only explanation. */
function setPhase(entry:RecoveryRecord,phase:RecoveryRecord['phase'],reasonCode?:RecoveryReasonCode):void {
  entry.phase=phase
  if(reasonCode) entry.reasonCode=reasonCode
  else delete entry.reasonCode
  delete entry.error
}

function markInterrupted(entry:RecoveryRecord):void {
  if(entry.phase==='working' && !entry.preparing) setPhase(entry,'pending')
  else setPhase(entry,'uncertain',entry.preparing?'closed_preparing':'unconfirmed_before_quit')
}

/** Durable unfinished-work markers. No startup dispatch and no original-prompt replay. */
export class InterruptedWork {
  private closing=false
  private batch:Promise<RecoveryResult> | null=null
  private batchTarget?:string
  private batchByUser=false
  private batchCancelled=false
  /** Cancels so far: automatic resumes waiting for a batch the user cancels give up as well. */
  private cancels=0
  private batchProgress?:RecoveryBatchProgress
  private dispatching=new Set<string>()
  private resuming=false
  private lastViewJson=''
  private now:()=>number

  constructor(private deps:Deps) {
    this.now=deps.now ?? Date.now
    let changed=false
    for(const entry of Object.values(this.records)) {
      if(entry.phase==='working' || entry.phase==='resuming' || entry.phase==='submitted') {
        markInterrupted(entry)
        changed=true
      }
    }
    if(this.pruneStaleAndRemoved()) changed=true
    if(changed) deps.store.save()
    this.lastViewJson=JSON.stringify(this.view())
  }

  private get records():Record<string,RecoveryRecord> {return this.deps.store.state.recovery ??= {}}

  /** Records a conversation as working now, or forgets it when it no longer works. */
  private markWorking(id:string,active=this.deps.active().find(context=>context.id===id)):void {
    if(active) this.records[id]={...active,title:active.title.slice(0,300),phase:'working',at:this.now()}
    else delete this.records[id]
  }

  private isArchived(id:string,current?:RecoveryContext):boolean {
    return current?.archived===true || this.deps.isArchived?.(id)===true
  }

  private pruneStaleAndRemoved():boolean {
    if(this.closing) return false
    const now=this.now()
    let pruned=false
    for(const entry of Object.values(this.records)) {
      if(entry.phase==='working' || entry.phase==='resuming' || entry.phase==='submitted' || this.dispatching.has(entry.id)) continue
      const current=this.deps.context(entry.id)
      const archived=this.isArchived(entry.id,current)
      const expired=now-entry.at>RECOVERY_EXPIRE_MS
      if(!current || archived || expired) {
        delete this.records[entry.id]
        pruned=true
      }
    }
    return pruned
  }

  private blockingReason(entry:RecoveryRecord,current?:RecoveryContext):{code?:RecoveryReasonCode; detail?:string} | undefined {
    if(!current) return {code:'missing_session'}
    if(this.isArchived(entry.id,current)) return {code:'archived'}
    if(entry.provider==='antigravity' && (!entry.nativeId || !current.nativeId)) return {code:'missing_google_session'}
    if(current.accountId!==entry.accountId || current.provider!==entry.provider || (entry.nativeId && entry.nativeId!==current.nativeId)) return {code:'route_changed'}
    return normalizeUnavailable(this.deps.unavailable(entry.id))
  }

  private projectEntry(entry:RecoveryRecord,now:number):InterruptedConversation {
    const current=this.deps.context(entry.id)
    const stale=now-entry.at>RECOVERY_STALE_MS
    let status:RecoveryStatus='pending'
    let reasonCode:RecoveryReasonCode | undefined=entry.reasonCode
    let errorDetail:string | undefined=entry.error

    if(entry.phase==='resuming') {
      status='resuming'
      reasonCode=undefined
      errorDetail=undefined
    } else if(entry.phase==='submitted') {
      status='confirming'
      reasonCode=undefined
      errorDetail=undefined
    } else if(entry.phase==='uncertain') {
      status='uncertain'
    } else {
      const blocked=this.blockingReason(entry,current)
      if(blocked) {
        status='blocked'
        reasonCode=blocked.code
        errorDetail=blocked.detail
      }
    }

    const error=reasonFallbackText(reasonCode,errorDetail)
    return {
      id:entry.id,
      title:current?.title ?? entry.title,
      provider:entry.provider,
      accountId:entry.accountId,
      at:entry.at,
      status,
      stale,
      ...(reasonCode?{reasonCode}:{}),
      ...(errorDetail?{errorDetail}:{}),
      uncertain:status==='uncertain',
      ...(status==='confirming'?{confirming:true}:{}),
      ...(error?{error}:{})
    }
  }

  view():RecoveryView {
    const now=this.now()
    const conversations=Object.values(this.records)
      .filter(entry=>entry.phase!=='working')
      .map(entry=>this.projectEntry(entry,now))
    return {
      conversations,
      resuming:this.resuming,
      ...(this.batchProgress?{batchProgress:{...this.batchProgress,activeIds:[...this.batchProgress.activeIds]}}:{})
    }
  }

  private emitView():void {
    const view=this.view()
    const json=JSON.stringify(view)
    if(json===this.lastViewJson) return
    this.lastViewJson=json
    this.deps.changed(view)
  }

  private changed(flush=false):void {
    if(flush) this.deps.store.flush();else this.deps.store.save()
    this.emitView()
  }

  /** Proactively removes deleted, archived, or >7-day-old records and refreshes dynamic blocked statuses. */
  reconcile():boolean {
    if(this.closing) return false
    const pruned=this.pruneStaleAndRemoved()
    if(pruned) this.changed()
    else this.emitView()
    return pruned
  }

  googleReceipt(id:string,messageId:string,state:GoogleResumeReceipt):void {
    const entry=this.records[id]
    if(entry?.provider!=='antigravity' || !entry.receiptId || this.closing) return
    if(entry.receiptId!==messageId) {
      // A separate, deliberate message can supersede a reviewed, ambiguous continuation.
      if(state==='submitted' && entry.phase==='uncertain') {delete this.records[id];this.sync()}
      return
    }
    if(state==='started') this.markWorking(id)
    else if(state==='submitted') setPhase(entry,'submitted')
    else setPhase(entry,'uncertain','google_unconfirmed')
    this.changed()
  }

  googleConnectionLost(id:string,lastPromptConfirmed:boolean):void {
    const entry=this.records[id]
    if(this.closing || entry?.provider!=='antigravity' || entry.phase!=='working') return
    setPhase(entry,lastPromptConfirmed?'pending':'uncertain',lastPromptConfirmed?'google_disconnected':'google_unconfirmed')
    this.changed(true)
  }

  sync():void {
    if(this.closing) return
    const active=this.deps.active(), ids=new Set(active.map(context=>context.id))
    let changed=false
    let flush=false
    if(this.pruneStaleAndRemoved()) changed=true
    for(const entry of Object.values(this.records)) if(entry.phase==='working' && !ids.has(entry.id)) {delete this.records[entry.id];changed=true}
    for(const context of active) {
      if(this.dispatching.has(context.id)) continue
      const previous=this.records[context.id]
      if(previous?.phase==='submitted' || (previous?.phase==='uncertain' && previous.receiptId)) continue
      if(previous?.phase==='working' && previous.accountId===context.accountId && previous.provider===context.provider && previous.nativeId===context.nativeId && previous.preparing===context.preparing && previous.title===context.title) continue
      this.markWorking(context.id,context)
      if(context.provider==='antigravity' && (previous?.phase!=='working' || previous.preparing!==context.preparing)) flush=true
      changed=true
    }
    if(changed) this.changed(flush)
    else this.emitView()
  }

  /**
   * Called only after quit confirmation, before native processes can lose their activity state.
   * For an update, the conversations it cleanly interrupts are remembered to resume on the new version.
   */
  prepareQuit(updateVersion?:string):void {
    this.sync();this.closing=true
    const now=this.now(),interrupted:string[]=[]
    for(const entry of Object.values(this.records)) {
      if(entry.phase==='working' || entry.phase==='resuming' || entry.phase==='submitted') {
        markInterrupted(entry);entry.at=now
        if(this.records[entry.id]?.phase==='pending') interrupted.push(entry.id)
      }
    }
    if(updateVersion && interrupted.length) this.deps.store.state.recoveryAfterUpdate={version:updateVersion,ids:interrupted,at:now}
    this.changed(true)
  }

  /**
   * One shot per update: resumes the conversations an update interrupted, if Apex restarts within the window
   * (on the new version, or on the old one when the install failed). Without a marker (the update came from a
   * version that did not write one), `updateQuitAt` (the old process's "updating" heartbeat) identifies them.
   * The marker is cleared before dispatch, once no other batch runs; uncertain or already handled conversations are never
   * sent again.
   */
  resumeAfterUpdate(allowed:(id:string)=>boolean=()=>true,updateQuitAt?:number):Promise<RecoveryResult> | undefined {
    if(this.closing) return undefined
    if(this.batch) {
      const cancels=this.cancels
      return this.batch.then(()=>undefined,()=>undefined).then(()=>this.resumeAfterUpdate(this.cancels===cancels?allowed:()=>false,updateQuitAt)) as Promise<RecoveryResult>
    }
    const marker=this.deps.store.state.recoveryAfterUpdate
    if(marker) {
      delete this.deps.store.state.recoveryAfterUpdate
      try {this.deps.store.flush()} catch {/* Resume still dedupes: each entry is persisted as resuming before its send. */}
    }
    const quitAt=marker?.at ?? updateQuitAt
    if(quitAt===undefined || this.now()-quitAt>RECOVERY_AFTER_UPDATE_MS) return undefined
    const candidates=marker?marker.ids:Object.values(this.records).filter(entry=>entry.at>=quitAt-2000 && entry.at<=quitAt+60_000).map(entry=>entry.id)
    const ids=candidates.filter(id=>this.records[id]?.phase==='pending' && allowed(id))
    return ids.length?this.resume(ids):undefined
  }

  /** Clears pending or uncertain markers when a conversation finishes a turn cleanly (runtime or shutdown). */
  completed(id:string):void {
    if(this.dispatching.has(id) || this.deps.active().some(context=>context.id===id)) return
    const phase=this.records[id]?.phase
    if(phase==='pending' || phase==='uncertain') {delete this.records[id];this.changed()}
  }

  /** Called when the user deliberately sends a manual prompt in a conversation, superseding any stale marker. */
  markManualContinuation(id:string):void {
    if(this.closing || this.dispatching.has(id)) return
    const phase=this.records[id]?.phase
    if(phase==='pending' || phase==='uncertain') {
      delete this.records[id]
      this.sync()
      this.changed()
    }
  }

  /** Unfinished work recorded before Apex closed and still waiting for a continuation. */
  isPending(id:string):boolean {return !this.closing && this.records[id]?.phase==='pending'}
  /** Current interrupted-work phase of a conversation, if Recovery tracks it. */
  phase(id:string):RecoveryRecord['phase'] | undefined {return this.records[id]?.phase}
  /** True while a resume batch is running. */
  get busy():boolean {return !!this.batch}

  forget(id:string):void {
    const entry=this.records[id]
    if(!entry || this.dispatching.has(id) || entry.phase==='resuming' || entry.phase==='submitted') return
    delete this.records[id]
    this.changed()
  }

  dismiss(scope:RecoveryDismissScope='all'):void {
    if(this.resuming) throw new Error('Resume is already in progress.')
    const now=this.now()
    let changed=false
    for(const entry of Object.values(this.records)) {
      if(entry.phase==='working' || entry.phase==='submitted' || entry.phase==='resuming') continue
      if(scope==='all' || (scope==='stale' && now-entry.at>RECOVERY_STALE_MS) || (scope==='blocked' && this.projectEntry(entry,now).status==='blocked')) {
        delete this.records[entry.id]
        changed=true
      }
    }
    if(changed) this.changed()
  }

  /** Aborts remaining unstarted items in an active batch without interrupting already-dispatched turns. */
  cancel():void {
    if(!this.resuming) return
    this.batchCancelled=true
    this.cancels++
    this.emitView()
  }

  /**
   * For whatever resumes by itself (update, launch relaunch, routines, Agent Chat): waits for the running batch instead of
   * being refused. What that batch already did with these conversations counts as this call's own result.
   */
  async resumeNext(ids:readonly string[]):Promise<RecoveryResult> {
    const waiting=ids.filter(id=>this.records[id]?.phase==='pending' || this.dispatching.has(id)),cancels=this.cancels
    while(this.batch) {
      await this.batch.catch(()=>undefined)
      if(this.cancels!==cancels) return {started:0,failed:0,uncertain:0,cancelled:waiting.length}
    }
    const left=waiting.filter(id=>this.records[id]?.phase==='pending'),result={...await this.resume(left)}
    for(const id of waiting) {
      if(left.includes(id)) continue
      const phase=this.records[id]?.phase
      if(phase==='uncertain') result.uncertain++
      else if(phase==='submitted' || phase==='resuming') result.awaiting=(result.awaiting ?? 0)+1
      else result.started++
    }
    return result
  }

  resume(target?:string | string[],options:boolean | {allowMissing?:boolean;byUser?:boolean}=false):Promise<RecoveryResult> {
    const allowMissing=typeof options==='boolean'?options:options.allowMissing===true
    const normalizedIds=Array.isArray(target)?[...new Set(target.filter(id=>typeof id==='string' && id.length>0))]:undefined
    const targetKey=target===undefined?'*':Array.isArray(target)?normalizedIds!.slice().sort().join(','):target
    if(this.batch) return this.batchTarget===targetKey ? this.batch : Promise.reject(new Error('Another resume batch is already running.'))
    this.batchTarget=targetKey
    this.batchByUser=typeof options!=='boolean' && options.byUser===true
    this.batchCancelled=false
    const batch=this.run(typeof target==='string'?target:undefined,normalizedIds,allowMissing).finally(()=>{
      this.batch=null
      this.batchTarget=undefined
      this.batchCancelled=false
      this.batchProgress=undefined
      this.resuming=false
      this.emitView()
    })
    this.batch=batch
    return batch
  }

  /** A Claude conversation keeps its session on another account: the send itself moves it to one with quota left. */
  private movedItself(entry:RecoveryRecord,live:RecoveryContext):boolean {
    const {store}=this.deps,routing=store.session(entry.id).accountRouting
    return entry.provider==='claude' && !!entry.nativeId && (routing==='auto' || (routing!=='manual' && store.state.prefs.autoSwitch)) && !isApiAccount(store.account(live.accountId))
  }

  private async run(singleId:string | undefined,selectedIds:string[] | undefined,allowMissing:boolean):Promise<RecoveryResult> {
    if(this.closing) throw new Error('Apex is closing.')
    if(singleId!==undefined) {
      const context=this.deps.context(singleId)
      if(!context || (context.provider==='antigravity' && !context.nativeId)) throw new Error('This conversation has no session to resume.')
      const problem=normalizeUnavailable(this.deps.unavailable(singleId))
      if(problem) throw new Error(reasonFallbackText(problem.code,problem.detail) ?? 'Conversation unavailable.')
      if(!this.records[singleId] && allowMissing && context.provider==='antigravity') this.records[singleId]={...context,phase:'pending',at:this.now()}
      if(this.records[singleId]?.phase!=='pending') throw new Error('Check the latest resume in this conversation.')
    }
    const selectedSet=selectedIds?new Set(selectedIds):undefined
    const pending=Object.values(this.records).filter(entry=>entry.phase==='pending' && (singleId!==undefined?entry.id===singleId:selectedSet?selectedSet.has(entry.id):true))
    const result:RecoveryResult={started:0,failed:0,uncertain:0}
    if(!pending.length) return result

    this.resuming=true
    this.batchProgress={total:pending.length,done:0,activeIds:[]}
    this.emitView()

    let cursor=0
    const worker=async()=>{
      while(cursor<pending.length && !this.closing && !this.batchCancelled) {
        const entry=pending[cursor++]
        if(this.records[entry.id]!==entry) {
          if(this.batchProgress) this.batchProgress.done++
          continue
        }
        const current=this.deps.context(entry.id)
        const blocked=this.blockingReason(entry,current)
        if(blocked) {
          entry.reasonCode=blocked.code
          if(blocked.detail) entry.error=blocked.detail
          else delete entry.error
          result.failed++
          if(this.batchProgress) this.batchProgress.done++
          this.changed()
          continue
        }
        setPhase(entry,'resuming')
        this.dispatching.add(entry.id)
        if(this.batchProgress && !this.batchProgress.activeIds.includes(entry.id)) this.batchProgress.activeIds.push(entry.id)
        const receiptId=entry.provider==='antigravity'?randomUUID():undefined
        entry.receiptId=receiptId
        // Persist before dispatch so a lost response/crash cannot cause an automatic duplicate.
        let dispatched=false
        try {
          this.changed(true)
          dispatched=true
          const sameSession=()=>{
            const live=this.deps.context(entry.id)
            return !this.closing && !!live && live.provider===entry.provider && (live.accountId===entry.accountId || this.movedItself(entry,live)) && (!entry.nativeId || live.nativeId===entry.nativeId)
          }
          const outcome=await (receiptId?this.deps.send(entry.id,RESUME_INTERRUPTED_PROMPT,sameSession,true,receiptId,...(this.batchByUser?[true]:[]))
            :this.batchByUser?this.deps.send(entry.id,RESUME_INTERRUPTED_PROMPT,sameSession,false,undefined,true):this.deps.send(entry.id,RESUME_INTERRUPTED_PROMPT,sameSession,false))
          if(outcome==='parked') {
            // The quota manager owns this continuation from here: it resumes by itself, once.
            if(this.records[entry.id]===entry)delete this.records[entry.id]
            result.started++
            continue
          }
          if(outcome==='unconfirmed' && !receiptId) {
            if(this.records[entry.id]===entry) setPhase(entry,'uncertain','send_unconfirmed')
            result.uncertain++
            continue
          }
          if(receiptId) {
            const phase=this.records[entry.id]?.phase
            if(phase==='uncertain') result.uncertain++
            else if(phase==='submitted') result.awaiting=(result.awaiting ?? 0)+1
            else if(phase==='resuming') {this.googleReceipt(entry.id,receiptId,'uncertain');result.uncertain++}
            else result.started++
            continue
          }
          result.started++
          if(!this.closing) this.markWorking(entry.id)
        } catch(error) {
          if(this.records[entry.id]!==entry) {
            // The provider already acknowledged the continuation before local cleanup failed.
            result.started++
          } else if(dispatched && (!receiptId || this.records[entry.id].phase!=='resuming')) {
            setPhase(entry,'uncertain','send_unconfirmed')
            result.uncertain++
          } else {
            entry.phase='pending'
            delete entry.receiptId
            if(dispatched && error instanceof Error) {
              delete entry.reasonCode
              entry.error=error.message.slice(0,300)
            } else {
              entry.reasonCode='save_failed'
              delete entry.error
            }
            result.failed++
          }
        } finally {
          this.dispatching.delete(entry.id)
          if(this.batchProgress) {
            this.batchProgress.activeIds=this.batchProgress.activeIds.filter(id=>id!==entry.id)
            this.batchProgress.done++
          }
          this.changed()
        }
      }
    }
    await Promise.all([worker(),worker()])
    if(this.batchCancelled && cursor<pending.length) result.cancelled=pending.length-cursor
    return result
  }
}
