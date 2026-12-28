// Codex threads share the Relais conversation UI, but remain on their own account-scoped engine.
// A stable Relais id maps to the official thread id. No transcript or credential is copied.

import { randomUUID } from 'node:crypto'
import { attentionText, doneText, errorText, type ConversationNotificationKind } from './notificationText'
import { existsSync } from 'node:fs'
import {isAbsolute, relative, resolve} from 'node:path'
import {homedir} from 'node:os'
import {itemReferenceTexts} from '../shared/pullRequests'
import {planSteps} from '../shared/progress'
import { codexItem, codexPermissions } from '../shared/codex'
import { isConversationFolder } from '../shared/categories'
import {promptWithProjectContext} from '../shared/projects'
import { applyPatches,buildIndex, titleFromPrompt } from '../shared/transcript'
import {insertPendingUsers,mergeTimelineTail} from '../shared/timeline'
import {MAX_PENDING_SENDS} from '../shared/pendingMessages'
import {accountMode,accountModel} from '../shared/accountModels'
import {automaticTaskApproval} from '../shared/taskApprovals'
import type {PermissionMode} from '../shared/types'
import { DEFAULT_MODE, providerOf, type Account, type ConversationSnapshot, type ImageAttachment, type Item, type ItemPatch, type LimitInfo, type NewSessionInput, type PermissionDecision, type PermissionRequest, type RelaisEvent, type SessionEvent, type SessionPatch, type SessionStatus, type SessionSummary } from '../shared/types'
import type { CodexAccounts } from './codexAccounts'
import { CodexNotSent, CodexRejected, type CodexRpc } from './codexRpc'
import { BROWSER_GUIDANCE } from './claudeProcess'
import {DraftThrottle} from './draftThrottle'
import type { Store } from './store'
import { sharedInstructions } from './instructions'
import { ImageStore } from './images'
import {codexTokens, tokenDelta, tokenWithModel,type TokenUsage} from '../shared/tokenUsage'
import {promptWithFiles,type MessageFile,type LocalMessageFile} from '../shared/fileAttachments'
import {historyLimit,MAX_HISTORY_ITEMS,type ConversationOpenOptions} from '../shared/history'
import {boundedAdd,boundedSet,newConversationId,sentUserItem} from './engineRuntime'

/** A history page cursor Codex returned, when it is usable for the next page. */
const nextCursor=(result:any):string|null=>typeof result?.nextCursor==='string' && result.nextCursor.length>0 && result.nextCursor.length<=2048?result.nextCursor:null

interface Runtime {
  /** The turn/start in flight, so a message sent meanwhile can join the turn once it is active. */
  sendTask?:Promise<void|'unconfirmed'>
  idleWaiters?:Set<()=>void>
  finalCandidateIds?:string[]
  /** The turn's last answer (not commentary), for the notification that it ended. */
  lastReply?:string
  draftItemId?:string
  stopRequests?:Map<string,Promise<void>>
  activeSettings?:{model?:string;effort?:string;mode?:PermissionMode}
  completedTurnIds?:Set<string>
  lastSignalAt?:number
  historyCursor?:string|null
  historyLoadedAt?:number
  historyLoading?:Promise<void>
  historyTruncated?:boolean
  itemRevision?:number
  itemVersions?:Map<string,number>
  manuallyInterrupted?:boolean
  latestTokenUsage?: TokenUsage
  promptId?: string
  tokenTurns?: Map<string, {promptId: string; baseline?: TokenUsage;model?:string}>
  requestedTokenModel?:string
  accountId: string
  status: SessionStatus
  loadedOn: CodexRpc | null
  turnId?: string
  lastCompletedTurnId?: string
  cancelStart: boolean
  sending: boolean
  draft: string | null
  thinking: boolean
  items: Item[]
  index: Map<string, number>
  hydrated: boolean
  visiblePrompts: Map<string, string>
  confirmedOutgoingIds?: Set<string>
  pending: Map<string, { request: any; card: PermissionRequest; server: CodexRpc }>
  limit: LimitInfo | null
}

export interface CodexSessionDeps {
  store: Store
  accounts: CodexAccounts
  changed: () => void
  emit: (event: RelaisEvent) => void
  notify: (id: string, title: string, body: string, kind: ConversationNotificationKind) => void
  projectContext?:(id:string)=>string|undefined
  fileContext?:(files:MessageFile[])=>Promise<LocalMessageFile[]>
  eventSequence?:(id:string)=>number
}

/** Thread listings: a complete one at least this often, and this margin (thread times are in seconds) under the last. */
export const CODEX_FULL_LISTING_MS = 10 * 60_000
const CODEX_LISTING_SLACK_S = 60

export class CodexSessions {
  private images: ImageStore
  private threads = new Map<string, { accountId: string; thread: any; archived: boolean }>()
  /** Moves with the thread listing: what summaries read besides the store and the runtimes. */
  version = 0
  /** Per account: when its last listing started and when its last complete one did. */
  private listings = new Map<string, { startedAt: number; fullAt: number }>()
  private runtimes = new Map<string, Runtime>()
  private threadIndex = new Map<string, string>()
  private threadById = new Map<string, string>()
  private threadIndexRev = -1
  /** Token deltas coalesced like Claude's; any other event of the conversation sends the pending draft first. */
  private drafts = new DraftThrottle((id, draft) => this.deps.emit({ type: 'session', sessionId: id, event: draft }))
  private scanning: Promise<boolean> | null = null
  private closing = false

  constructor(private deps: CodexSessionDeps) {
    this.images = new ImageStore(deps.store.dir)
    deps.accounts.onNotification = (id, method, params) => this.onNotification(id, method, params)
    deps.accounts.onRequest = (id, server, request) => this.onRequest(id, server, request)
    deps.accounts.onExit = (id, server) => {
      for (const [sid, r] of this.runtimes) if (r.accountId === id && r.loadedOn === server) {
        const busy = r.status !== 'idle'
        r.loadedOn = null
        r.turnId = undefined
        r.latestTokenUsage = undefined
        r.draft=null;r.thinking=false;r.draftItemId=undefined;r.finalCandidateIds=[]
        this.ev(sid,{type:'draft',text:null,thinking:false})
        const uncertain=new Set((this.deps.store.session(sid).outgoingMessages ?? []).map(item=>item.id))
        this.items(sid,r.items.filter(item=>item.kind==='user' && uncertain.has(item.id) && item.delivery!=='sent').map(item=>({id:item.id,delivery:'unconfirmed'})))
        this.clearPermissions(sid, r)
        this.status(sid, 'idle')
        if (busy && !this.closing) this.items(sid, [{ id: randomUUID(), kind: 'notice', tone: 'error', text: 'Le moteur Codex s’est arrêté. L’historique reste disponible.' }])
      }
      this.pruneIdleRuntimes()
    }
    for(const [id,record] of Object.entries(deps.store.state.sessions))if(!record.deleted && record.provider==='codex' && record.accountId && deps.store.account(record.accountId) && record.outgoingMessages?.length)this.rt(id)
  }

  private account(id: string): Account {
    const a = this.deps.store.account(id)
    if (!a || providerOf(a) !== 'codex') throw new Error('Compte ChatGPT introuvable')
    return a
  }

  owns(id: string): boolean { return this.deps.store.session(id).provider === 'codex' || this.threads.has(id) }
  private syncThreadIndex(): void {
    const rev = this.deps.store.revision
    if (rev === this.threadIndexRev) return
    this.threadIndex.clear()
    this.threadById.clear()
    for (const [id, rec] of Object.entries(this.deps.store.state.sessions)) {
      if (rec.provider === 'codex' && rec.threadId) {
        if (!this.threadById.has(rec.threadId)) this.threadById.set(rec.threadId, id)
        if (rec.accountId) {
          const key = `${rec.accountId}\0${rec.threadId}`
          if (!this.threadIndex.has(key)) this.threadIndex.set(key, id)
        }
      }
    }
    this.threadIndexRev = rev
  }

  /** The conversation shown for a thread, whatever its account. */
  conversationOf(threadId: string): string | undefined {
    this.syncThreadIndex()
    return this.threadById.get(threadId)
  }
  nativeThreadId(id: string): string | undefined { return this.metadata(id).threadId }

  private metadata(id: string): { accountId: string; threadId?: string } {
    const rec = this.deps.store.session(id)
    const external = this.threads.get(id)
    const accountId = rec.accountId ?? external?.accountId
    if (!accountId) throw new Error('Conversation Codex introuvable')
    return { accountId, threadId: rec.threadId ?? external?.thread.id }
  }

  private rt(id: string): Runtime {
    let r = this.runtimes.get(id)
    if (!r) {
      r = { accountId: this.metadata(id).accountId, status: 'idle', loadedOn: null, cancelStart: false, sending: false, draft: null, thinking: false, items: [], index: new Map(), hydrated: false, visiblePrompts: new Map(), pending: new Map(), limit: null }
      this.runtimes.set(id, r)
      const recovered=this.deps.store.session(id).outgoingMessages ?? []
      if(recovered.length){r.items=recovered.map(item=>({...item,delivery:'unconfirmed'}));r.index=buildIndex(r.items)}
    } else {
      // Refresh LRU position on active access.
      this.runtimes.delete(id)
      this.runtimes.set(id, r)
    }
    return r
  }

  private canEvictRuntime(id: string, r: Runtime): boolean {
    if (
      r.status !== 'idle'
      || r.sending
      || r.turnId
      || r.pending.size
      || r.draft
      || r.thinking
      || this.drafts.has(id)
      || r.limit
      || r.historyLoading
      || r.idleWaiters?.size
    ) return false
    const rec = this.deps.store.session(id)
    if (rec.outgoingMessages?.length) return false
    if (r.items.some(item => item.kind === 'user' && (item.delivery === 'unconfirmed' || item.delivery === 'queued'))) return false
    if (r.items.length > 0 && !(rec.threadId ?? this.threads.get(id)?.thread?.id)) return false
    return true
  }

  /** Drops finished idle runtimes beyond `maxIdle` (oldest first); reopening re-reads native history. */
  private pruneIdleRuntimes(maxIdle = 12): void {
    const idle: [string, Runtime][] = []
    for (const [id, r] of this.runtimes) if (this.canEvictRuntime(id, r)) idle.push([id, r])
    const excess = idle.length - maxIdle
    for (let i = 0; i < excess; i++) {
      const [id, r] = idle[i]
      r.items = []
      r.index.clear()
      r.hydrated = false
      r.visiblePrompts.clear()
      r.itemVersions?.clear()
      this.runtimes.delete(id)
    }
  }

  private ev(id: string, event: SessionEvent): void { this.drafts.flush(id);this.deps.emit({ type: 'session', sessionId: id, event }) }
  private status(id: string, status: SessionStatus): void {
    const r = this.rt(id)
    r.status = status
    this.ev(id, { type: 'status', status })
    if(status==='idle' && r.idleWaiters?.size){const waiters=[...r.idleWaiters];r.idleWaiters.clear();for(const resolve of waiters)resolve()}
  }
  private untilIdle(r:Runtime,ms:number):Promise<boolean> {
    if(r.status==='idle')return Promise.resolve(true)
    return new Promise(resolve=>{
      const done=()=>{clearTimeout(timer);resolve(true)}
      const timer=setTimeout(()=>{r.idleWaiters?.delete(done);resolve(false)},ms)
      ;(r.idleWaiters ??=new Set()).add(done)
    })
  }
  private items(id: string, patches: ItemPatch[],clearDraft=false): void {
    if (!patches.length) return
    const r = this.rt(id)
    applyPatches(r.items, r.index, patches)
    r.itemRevision=(r.itemRevision ?? 0)+1;r.itemVersions ??=new Map()
    for(const patch of patches)r.itemVersions.set(patch.id,r.itemRevision)
    if(r.items.length>MAX_HISTORY_ITEMS+600){r.items=r.items.slice(-MAX_HISTORY_ITEMS);r.index=buildIndex(r.items);r.historyTruncated=true;for(const key of r.itemVersions.keys())if(!r.index.has(key))r.itemVersions.delete(key)}
    this.ev(id, { type: 'items', patches,...(clearDraft?{clearDraft:true}:{}) })
  }

  private idFor(accountId: string, threadId: string): string | undefined {
    this.syncThreadIndex()
    const mapped = this.threadIndex.get(`${accountId}\0${threadId}`)
    if (mapped) return mapped
    const id = `cx:${accountId}:${threadId}`
    return this.threads.has(id) ? id : undefined
  }

  /** Resolves true when a thread was added, changed or removed. */
  scan(): Promise<boolean> {
    if (!this.scanning) this.scanning = this.doScan().finally(() => { this.scanning = null })
    return this.scanning
  }

  private async doScan(): Promise<boolean> {
    let changed = false
    for (const a of this.deps.store.state.accounts.filter((x) => providerOf(x) === 'codex' && x.loggedIn)) {
      try {
        const server = await this.deps.accounts.server(a.id)
        // Pages come newest first: after a listing, the next one stops at the first page older than it. A complete
        // listing at first, after an error and every 10 min catches threads deleted or archived elsewhere.
        const startedAt = Date.now(), last = this.listings.get(a.id), full = !last || startedAt - last.fullAt >= CODEX_FULL_LISTING_MS
        const cutoff = last ? last.startedAt / 1000 - CODEX_LISTING_SLACK_S : 0
        const entries = new Map<string, { accountId: string; thread: any; archived: boolean }>()
        for (const archived of [false, true]) {
          let cursor: string | null = null
          for (let page = 0; page < 20; page++) {
            const result: any = await server.call('thread/list', { limit: 100, sortKey: 'updated_at', archived, cursor })
            for (const thread of result.data ?? []) entries.set(`cx:${a.id}:${thread.id}`, { accountId: a.id, thread, archived })
            cursor = result.nextCursor
            if (!cursor || (!full && (result.data ?? []).some((thread: any) => typeof thread?.updatedAt === 'number' && thread.updatedAt < cutoff))) break
          }
        }
        if (full) for (const [id, t] of this.threads) if (t.accountId === a.id && !entries.has(id)) { this.threads.delete(id); changed = true }
        for (const [id, t] of entries) {
          const known = this.threads.get(id)
          if (known && known.archived === t.archived && JSON.stringify(known.thread) === JSON.stringify(t.thread)) continue
          this.threads.set(id, t); changed = true
        }
        this.listings.set(a.id, { startedAt, fullAt: full ? startedAt : last.fullAt })
      } catch { this.listings.delete(a.id) /* account's error remains in Accounts, retain its previous catalog */ }
    }
    for (const [id, t] of this.threads) if (!this.deps.store.account(t.accountId)) { this.threads.delete(id); changed = true }
    if (changed) this.version++
    return changed
  }

  summary(id: string): SessionSummary | undefined {
    const rec = this.deps.store.session(id)
    if (rec.deleted) return undefined
    if (rec.provider && rec.provider !== 'codex') return undefined
    const external = this.threads.get(id)
    if (!external && rec.provider !== 'codex') return undefined
    const accountId = rec.accountId ?? external?.accountId
    if (!accountId || !this.deps.store.account(accountId)) return undefined
    const account = this.account(accountId)
    const native = external?.thread ?? this.threads.get(`cx:${accountId}:${rec.threadId}`)?.thread
    const model=rec.model ?? native?.model ?? accountModel(account),effort=rec.effort ?? native?.reasoningEffort ?? account.defaultEffort ?? 'xhigh',mode=accountMode(account,rec.permissionMode ?? this.deps.store.state.prefs.defaultMode)
    const runtime=this.runtimes.get(id),active=runtime?.activeSettings
    return {
      id, provider: 'codex', accountId, title: rec.title ?? native?.name ?? rec.autoTitle ?? (rec.autoTitlePending ? 'Nouvelle conversation' : rec.firstPrompt ? titleFromPrompt(rec.firstPrompt) : titleFromPrompt(native?.preview ?? 'Conversation Codex')),
      ...(runtime?.limit?{limit:{accountId,resetsAt:runtime.limit.resetsAt,model:runtime.limit.model}}:{}),
      cwd: rec.cwd ?? native?.cwd ?? '', model,effort,permissionMode:mode,
      pinned: rec.pinned ?? false, ...(rec.pinnedInFolder ? { pinnedInFolder: true } : {}), archived: rec.archived ?? external?.archived ?? false,
      categoryOverride: isConversationFolder(rec.categoryOverride,this.deps.store.state.prefs.customFolders) ? rec.categoryOverride : undefined,
      createdAt: rec.createdAt ?? (native?.createdAt ? native.createdAt * 1000 : undefined),
      lastActivityAt: Math.max(rec.lastActivityAt ?? 0, (native?.updatedAt ?? 0) * 1000),
      source: rec.createdInRelais ? 'relais' : 'cli', hasTranscript: !!rec.threadId || !!external,
      unread:rec.unread===true,
      lastSignalAt:runtime?.lastSignalAt,
      pendingMessages:{queued:0,unconfirmed:(runtime?.items ?? []).filter(item=>item.kind==='user' && item.delivery==='unconfirmed').length},
      pendingConfiguration:!!active && runtime?.status!=='idle' && (active.model!==model || active.effort!==effort || active.mode!==mode),
      projectId:rec.projectId,
      status: runtime?.status ?? 'idle', heldElsewhere: false
    }
  }

  nativeTitle(id: string): string | undefined {
    const rec = this.deps.store.session(id)
    return this.threads.get(id)?.thread.name ?? this.threads.get(`cx:${rec.accountId}:${rec.threadId}`)?.thread.name
  }

  /** Metadata and already-loaded items only: sidebar checks must not hydrate/start a Codex thread. */
  searchItems(id:string):Item[] {return (this.runtimes.get(id)?.items ?? []).filter(item=>item.kind==='user' || item.kind==='text')}
  referenceSource(id: string): {paths: string[]; texts: string[]} {
    const {accountId,threadId}=this.metadata(id)
    const native=this.threads.get(id)?.thread ?? this.threads.get(`cx:${accountId}:${threadId}`)?.thread
    const home=resolve(this.account(accountId).configDir ?? resolve(homedir(),'.codex'))
    const path=typeof native?.path==='string' && isAbsolute(native.path) ? native.path : undefined
    const rel=path ? relative(home,path) : ''
    const safe=path && !rel.startsWith('../') && !isAbsolute(rel) && /^(?:sessions|archived_sessions)\/.+\.jsonl$/.test(rel)
    return {paths:safe?[path]:[],texts:[...(typeof native?.preview==='string'?[native.preview]:[]),...itemReferenceTexts(this.runtimes.get(id)?.items ?? [])]}
  }

  /** Conversations with a runtime: their summary can change without the store or the thread listing. */
  liveIds(): Iterable<string> { return this.runtimes.keys() }
  summaries(): SessionSummary[] {
    const ids = new Set(this.threads.keys())
    for (const rec of Object.values(this.deps.store.state.sessions)) {
      for (const segment of rec.nativeSegments ?? []) if (segment.provider === 'codex') ids.delete(`cx:${segment.accountId}:${segment.nativeId}`)
    }
    for (const [id, r] of Object.entries(this.deps.store.state.sessions)) if (r.provider === 'codex') {
      ids.add(id)
      if (r.threadId && `cx:${r.accountId}:${r.threadId}` !== id) ids.delete(`cx:${r.accountId}:${r.threadId}`)
    }
    return [...ids].flatMap((id) => { const s = this.summary(id); return s ? [s] : [] })
  }

  private rememberConfirmedOutgoing(r:Runtime,clientId:string):void {
    boundedAdd(r.confirmedOutgoingIds ??= new Set(),clientId,512)
  }

  private async reconcileOlderOutgoing(id:string,r:Runtime,server:CodexRpc,threadId:string,startCursor:string,received:Set<string>):Promise<boolean> {
    let cursor:string|null=startCursor
    const seen=new Set<string>()
    for(let page=0;page<25 && cursor && !seen.has(cursor) && !this.closing;page++){
      if(!this.deps.store.session(id).outgoingMessages?.length)return true
      seen.add(cursor)
      try {
        const result=await server.call('thread/turns/list',{threadId,limit:20,sortDirection:'desc',itemsView:'full',cursor})
        if(!Array.isArray(result?.data))return false
        const ids=new Set<string>()
        for(const turn of result.data){
          for(const item of turn.items ?? []){
            if(item?.type!=='userMessage')continue
            const clientId=item.clientId ?? item.id
            if(typeof clientId==='string' && clientId){ids.add(clientId);received.add(clientId);this.rememberConfirmedOutgoing(r,clientId)}
          }
        }
        if(ids.size)this.deps.store.confirmOutgoingMessages(id,ids)
        cursor=nextCursor(result)
      }catch{return false}
    }
    return !this.deps.store.session(id).outgoingMessages?.length || !cursor
  }

  private readHistory(id:string,r:Runtime,accountId:string,threadId:string,cursor?:string):Promise<void> {
    if(r.historyLoading)return r.historyLoading
    const task=(async()=>{
      const revision=r.itemRevision ?? 0,server=await this.deps.accounts.server(accountId)
      const result=await server.call('thread/turns/list',{threadId,limit:20,sortDirection:'desc',itemsView:'full',...(cursor?{cursor}:{})})
      if(!Array.isArray(result?.data))throw new Error('Historique Codex non confirmé. Réessaie la lecture.')
      const historical:Item[]=[],index=new Map<string,number>()
      for(const turn of [...(result.data ?? [])].reverse())for(const item of turn.items ?? [])applyPatches(historical,index,this.images.enrich(codexItem(item,true,this.images.native,typeof turn.model==='string'?turn.model:undefined)))
      const received=new Set(historical.filter(item=>item.kind==='user').map(item=>item.id))
      for(const clientId of received)this.rememberConfirmedOutgoing(r,clientId)
      const hadOutgoing=this.deps.store.session(id).outgoingMessages?.length ?? 0
      const beforeUnconfirmed=r.items.filter(item=>item.kind==='user' && item.delivery==='unconfirmed').length
      this.deps.store.confirmOutgoingMessages(id,received)
      const next=nextCursor(result)
      const reconciled=!cursor && next && this.deps.store.session(id).outgoingMessages?.length
        ? await this.reconcileOlderOutgoing(id,r,server,threadId,next,received)
        : !cursor && !next
      const firstOverlap=r.items.findIndex(item=>index.has(item.id))
      // Refresh the newest native page without discarding older pages the reader already loaded.
      const prefix=!cursor && firstOverlap>0?r.items.slice(0,firstOverlap):[]
      const merged:Item[]=[...prefix],mergedIndex=buildIndex(merged)
      applyPatches(merged,mergedIndex,historical as unknown as ItemPatch[])
      const retained=cursor?r.items:mergeTimelineTail(merged,r.items,received,!r.historyTruncated)
      if(cursor)applyPatches(merged,mergedIndex,retained as unknown as ItemPatch[])
      else {merged.splice(0,merged.length,...retained);applyPatches(merged,buildIndex(merged),r.items.filter(item=>(r.itemVersions?.get(item.id) ?? 0)>revision) as unknown as ItemPatch[])}
      if(!cursor && reconciled){
        const pending=(this.deps.store.session(id).outgoingMessages ?? []).filter(item=>!received.has(item.id) && !r.confirmedOutgoingIds?.has(item.id))
        if(pending.length)merged.splice(0,merged.length,...insertPendingUsers(merged,pending,received))
      }
      for(const item of merged)if(item.kind==='user' && (received.has(item.id) || r.confirmedOutgoingIds?.has(item.id)))item.delivery='sent'
      r.items=merged;r.index=buildIndex(merged);r.hydrated=true;r.historyLoadedAt=Date.now()
      if(r.items.length>MAX_HISTORY_ITEMS){r.items=r.items.slice(-MAX_HISTORY_ITEMS);r.index=buildIndex(r.items);r.historyTruncated=true}
      for(const key of r.itemVersions?.keys() ?? [])if(!r.index.has(key))r.itemVersions!.delete(key)
      if(cursor && next===cursor){r.historyCursor=null;r.historyTruncated=true}
      else if(!prefix.length)r.historyCursor=next
      const afterUnconfirmed=r.items.filter(item=>item.kind==='user' && item.delivery==='unconfirmed').length
      if(beforeUnconfirmed!==afterUnconfirmed || (hadOutgoing>0 && (this.deps.store.session(id).outgoingMessages?.length ?? 0)!==hadOutgoing))this.deps.changed()
    })().finally(()=>{if(r.historyLoading===task)r.historyLoading=undefined})
    r.historyLoading=task;return task
  }

  async snapshot(id: string,options:ConversationOpenOptions={}): Promise<ConversationSnapshot> {
    const limit=historyLimit(options.limit)
    const r = this.rt(id)
    const { accountId, threadId } = this.metadata(id)
    const stale=r.status==='idle' && (this.summary(id)?.lastActivityAt ?? 0)>(r.historyLoadedAt ?? 0)+1000
    const hasPending=r.status==='idle' && !!(this.deps.store.session(id).outgoingMessages?.length || r.items.some(item=>item.kind==='user' && (item.delivery==='unconfirmed' || item.delivery==='queued')))
    if(threadId && (!r.hydrated || stale || hasPending))await this.readHistory(id,r,accountId,threadId)
    if(threadId && options.olderCursor && options.olderCursor===r.historyCursor && r.items.length<MAX_HISTORY_ITEMS)await this.readHistory(id,r,accountId,threadId,options.olderCursor)
    const usageByPrompt = this.deps.store.session(id).tokenUsageByPrompt
    for (const item of r.items) if (item.kind === 'user' && usageByPrompt?.[item.id]) item.tokenUsage = usageByPrompt[item.id]
    const recorded=this.deps.store.session(id).plansByPrompt
    const plans=new Map<string,Extract<Item,{kind:'plan'}>>(r.items.flatMap(item=>{
      const steps=item.kind==='user'?planSteps(recorded?.[item.id]):undefined
      return steps?[[`plan:${item.id}`,{id:`plan:${item.id}`,kind:'plan' as const,steps}] as const]:[]
    }))
    const items=r.items.filter(item=>item.kind!=='plan' || !plans.has(item.id)).flatMap((item):Item[]=>{
      const plan=item.kind==='user'?plans.get(`plan:${item.id}`):undefined
      return plan?[item,plan]:[item]
    })
    const hiddenBefore=Math.max(0,items.length-limit)
    const snap: ConversationSnapshot = { id, items: items.slice(-limit), hiddenBefore,status:r.status,draft:r.draft,thinking:r.thinking,eventSequence:this.deps.eventSequence?.(id),history:{limit,hasMore:(hiddenBefore>0 && limit<MAX_HISTORY_ITEMS) || (!!r.historyCursor && r.items.length<MAX_HISTORY_ITEMS),cursor:r.historyCursor ?? undefined,limited:!!r.historyTruncated || (items.length>=MAX_HISTORY_ITEMS && limit>=MAX_HISTORY_ITEMS)}, pending: [...r.pending.values()].map((p) => p.card), limit: r.limit }
    this.pruneIdleRuntimes()
    return snap
  }

  async startSession(input: NewSessionInput, text: string, images: ImageAttachment[],files:MessageFile[]=[],valid?:()=>boolean,messageId?:string): Promise<string> {
    if(this.closing)throw new Error('Apex est en cours de fermeture.')
    if(valid && !valid())throw new Error('Création de conversation annulée.')
    if(input.fastMode===true) throw new Error('Le mode rapide Anthropic est réservé aux conversations Claude.')
    const account = this.account(input.accountId)
    input={...input,permissionMode:accountMode(account,input.permissionMode)}
    this.validateChoices(account, input)
    const id = newConversationId(input.id, id => !!this.deps.store.state.sessions[id])
    this.deps.store.patchSession(id, { provider: 'codex', coordinatorId:input.coordinatorId,autoTitle:input.autoTitle,projectId:input.projectId,categoryOverride: input.categoryOverride, createdInRelais: true, autoTitlePending: !input.autoTitle, accountId: account.id, cwd: input.cwd, model: input.model, effort: input.effort, permissionMode: input.permissionMode, createdAt: Date.now(), lastActivityAt: Date.now(), firstPrompt: text.slice(0, 500) })
    this.deps.store.rememberCwd(input.cwd)
    this.deps.changed()
    try{await this.send(id, text, images,valid,files,messageId)}catch(error){if(!this.deps.store.session(id).threadId && !this.deps.store.session(id).outgoingMessages?.length){this.runtimes.delete(id);this.deps.store.patchSession(id,{deleted:true,firstPrompt:undefined});this.deps.changed()}throw error}
    return id
  }

  private validateChoices(account: Account, input: { model?: string; effort?: string }): void {
    if (!account.loggedIn) throw new Error('Connecte ce compte avec ChatGPT dans Comptes.')
    const m = account.models?.find((x) => x.value === input.model)
    if (!m) throw new Error('Choisis un des modèles OpenAI disponibles pour ce compte.')
    if (input.effort && m.efforts?.length && !m.efforts.includes(input.effort as any)) throw new Error('Ce modèle ne propose pas ce niveau d’effort.')
  }

  async send(id: string, text: string, images: ImageAttachment[] = [],valid?:()=>boolean,files:MessageFile[]=[],messageId?:string): Promise<void|'unconfirmed'> {
    if(this.closing)throw new Error('Apex est en cours de fermeture.')
    if(valid && !valid()) throw new Error('Reprise automatique annulée.')
    if (!text.trim() && !images.length && !files.length) return
    if(files.length && !this.deps.fileContext)throw new Error('Pièces jointes indisponibles dans ce moteur.')
    const r = this.rt(id)
    const outboxFull=()=>(this.deps.store.session(id).outgoingMessages?.length ?? 0)>=MAX_PENDING_SENDS
    if(outboxFull()){
      const {accountId,threadId}=this.metadata(id)
      // A cached or partial page can leave durable receipts unread, even while the turn is active.
      if(r.historyLoading)await r.historyLoading.catch(()=>undefined)
      if(threadId && outboxFull())await this.readHistory(id,r,accountId,threadId)
      if(outboxFull())throw new Error('Vérifie les envois non confirmés avant d’en ajouter d’autres.')
      if(this.closing || (valid && !valid()))throw new Error('Envoi annulé.')
    }
    // A message written while the first request is still being sent joins that turn once it starts.
    if(r.sending)await r.sendTask?.catch(()=>undefined)
    // After Stop, give Codex a moment to end the interrupted turn, then start a new one.
    if(r.manuallyInterrupted && r.status!=='idle')await this.untilIdle(r,20000)
    if((r.status==='running' || r.status==='waiting') && r.turnId && !r.manuallyInterrupted && !r.cancelStart)return this.steer(id,r,text,images,valid,files,messageId)
    if (r.sending || r.status === 'starting' || r.status === 'running' || r.status === 'waiting') throw new Error('Attends la fin de la réponse Codex, ou arrête-la avant d’envoyer un nouveau message.')
    r.sending = true
    const task=this.startTurn(id,r,text,images,valid,files,messageId).finally(()=>{r.sending=false;this.pruneIdleRuntimes()})
    r.sendTask=task
    return task
  }

  /**
   * Adds a message to the active turn with the official `turn/steer`, as the ChatGPT app does.
   * Codex echoes it with the same client id, which confirms it. A refusal means nothing was
   * delivered; a lost reply keeps the message visible as unconfirmed and is never resent.
   */
  private async steer(id:string,r:Runtime,text:string,images:ImageAttachment[],valid:(()=>boolean)|undefined,files:MessageFile[],messageId?:string):Promise<void|'unconfirmed'> {
    const turnId=r.turnId!,server=r.loadedOn,{threadId}=this.metadata(id)
    if(!this.account(r.accountId).loggedIn)throw new Error('Connecte ce compte avec ChatGPT dans Comptes.')
    if(!threadId || !server?.alive)throw new Error('Attends la fin de la réponse Codex, ou arrête-la avant d’envoyer un nouveau message.')
    const localFiles=files.length?await this.deps.fileContext!(files):[]
    if(this.closing || (valid && !valid()))throw new Error('Envoi annulé.')
    if(r.turnId!==turnId || r.loadedOn!==server || r.manuallyInterrupted)return this.send(id,text,images,valid,files,messageId)
    if((this.deps.store.session(id).outgoingMessages?.length ?? 0)>=MAX_PENDING_SENDS)throw new Error('Vérifie les envois non confirmés avant d’en ajouter d’autres.')
    const clientUserMessageId=messageId ?? randomUUID()
    const input=this.wireInput(id,text,images,localFiles)
    boundedSet(r.visiblePrompts,clientUserMessageId,text,512)
    const record=(delivery:'queued'|'unconfirmed'):boolean=>{
      const visible=sentUserItem(clientUserMessageId,text,images.length,this.images.forMessage(clientUserMessageId,images),localFiles,delivery)
      // Codex may already have echoed the message before its reply arrived.
      const echoed=r.items[r.index.get(clientUserMessageId) ?? -1]
      const confirmed=(echoed?.kind==='user' && echoed.delivery==='sent') || !!r.confirmedOutgoingIds?.has(clientUserMessageId)
      if(!confirmed)this.deps.store.stageOutgoingMessage(id,visible)
      this.items(id,[confirmed?{...visible,delivery:'sent'}:visible])
      this.deps.store.patchSession(id,{lastActivityAt:Date.now(),handoffContext:undefined})
      this.deps.changed()
      return confirmed
    }
    try {await server.call('turn/steer',{threadId,expectedTurnId:turnId,input,clientUserMessageId})}
    catch(error) {
      if(!(error instanceof CodexRejected) && !(error instanceof CodexNotSent)){return record('unconfirmed')?undefined:'unconfirmed'}
      r.visiblePrompts.delete(clientUserMessageId)
      // Refused because the turn just ended: nothing was delivered, so start a normal turn with it.
      if(r.turnId!==turnId || r.status==='idle' || await this.untilIdle(r,5000))return this.send(id,text,images,valid,files,messageId)
      throw new Error('Codex n’a pas accepté ce message pendant la réponse. Réessaie dans un instant.')
    }
    record('queued')
  }

  /** The turn input Codex receives: images, then the text with its project context and attached files. */
  private wireInput(id:string,text:string,images:ImageAttachment[],localFiles:LocalMessageFile[]):unknown[] {
    const wireText=promptWithFiles(promptWithProjectContext(text,this.deps.projectContext?.(id),this.deps.store.session(id).handoffContext),localFiles)
    return [
      ...images.map((i) => ({ type: 'image', url: `data:${i.mediaType};base64,${i.base64}` })),
      ...(wireText.trim() ? [{ type: 'text', text: wireText, text_elements: [] }] : [])
    ]
  }

  private async startTurn(id:string,r:Runtime,text:string,images:ImageAttachment[],valid:(()=>boolean)|undefined,files:MessageFile[],messageId?:string):Promise<void|'unconfirmed'> {
    r.manuallyInterrupted=false
    r.cancelStart = false
    r.activeSettings=undefined
    this.status(id, 'starting')
    let dispatchedId:string|undefined
    try {
      const meta = this.summary(id)!
      if (!meta.cwd || !existsSync(meta.cwd)) throw new Error('Choisis un dossier de travail qui existe.')
      const account = this.account(r.accountId)
      this.validateChoices(account, meta)
      const server = await this.deps.accounts.verifyIdentity(account.id)
      const localFiles=files.length?await this.deps.fileContext!(files):[]
      if(this.closing || r.cancelStart)throw new Error('Envoi annulé.')
      let { threadId } = this.metadata(id)
      const policy = codexPermissions(meta.permissionMode ?? DEFAULT_MODE, meta.cwd)
      const developerInstructions = `This session runs in Apex using the official Codex engine. Use only capabilities actually exposed. Integrated browser tools, when configured, are on the relais_browser MCP server: always pass conversation_id=${JSON.stringify(id)}. For app previews, start the project's dev server with a shell command, then open its localhost URL using browser_navigate. ${BROWSER_GUIDANCE} Do not assume that ChatGPT desktop computer-use or app-specific tools are available merely because earlier context mentions them.${sharedInstructions(true)}`
      if (!threadId) {
        const result = await server.call('thread/start', { cwd: meta.cwd, model: meta.model, approvalPolicy: policy.approvalPolicy, sandbox: policy.sandbox, config: { model_reasoning_effort: meta.effort }, ephemeral: false, developerInstructions })
        threadId = result.thread.id
        this.deps.store.patchSession(id, { threadId, provider: 'codex', accountId: account.id })
        r.loadedOn = server
        r.hydrated = true
        r.historyLoadedAt=Date.now()
      } else if (r.loadedOn !== server) {
        await server.call('thread/resume', { threadId, model: meta.model, cwd: meta.cwd, approvalPolicy: policy.approvalPolicy, sandbox: policy.sandbox, excludeTurns: true, developerInstructions })
        r.loadedOn = server
      }
      if (this.closing || r.cancelStart || (valid && !valid())) throw new Error('Envoi annulé')
      const clientUserMessageId = messageId ?? randomUUID()
      r.promptId = clientUserMessageId
      if(this.closing || r.cancelStart || (valid && !valid()))throw new Error('Envoi annulé.')
      const input = this.wireInput(id, text, images, localFiles)
      boundedSet(r.visiblePrompts, clientUserMessageId, text, 512)
      r.limit = null
      this.ev(id, { type: 'limit', limit: null })
      const currentServer=await this.deps.accounts.verifyIdentity(account.id)
      if(currentServer!==server || this.closing || r.cancelStart || (valid && !valid()))throw new Error('Envoi annulé.')
      const selected=this.summary(id)!,turnPolicy=codexPermissions(selected.permissionMode ?? DEFAULT_MODE,selected.cwd)
      this.validateChoices(this.account(r.accountId),selected)
      // Register mapping before turn/start: notifications can arrive before the RPC result.
      const visible=sentUserItem(clientUserMessageId,text,images.length,this.images.forMessage(clientUserMessageId,images),localFiles)
      this.deps.store.stageOutgoingMessage(id,visible)
      this.items(id, [visible]);dispatchedId=clientUserMessageId
      r.requestedTokenModel=selected.model;r.activeSettings={model:selected.model,effort:selected.effort,mode:selected.permissionMode}
      const result = await server.call('turn/start', { threadId, clientUserMessageId, input, model: selected.model, effort: selected.effort, approvalPolicy: turnPolicy.approvalPolicy, sandboxPolicy: turnPolicy.sandboxPolicy })
      if (typeof result?.turn?.id === 'string' && !r.tokenTurns?.has(result.turn.id)) {
        boundedSet(r.tokenTurns ??= new Map(), result.turn.id, { promptId: clientUserMessageId, baseline: r.latestTokenUsage, model: typeof result.turn.model === 'string' ? result.turn.model : selected.model }, 64)
      }
      if (r.lastCompletedTurnId !== result.turn.id && result.turn.status === 'inProgress') {
        r.turnId = result.turn.id
        this.status(id, 'running')
        if(r.cancelStart)await this.stopTurn(r,server,threadId!,result.turn.id)
      }
      this.deps.store.patchSession(id, { lastActivityAt: Date.now(), handoffContext: undefined })
      this.deps.changed()
    } catch (e) {
      const received=dispatchedId && (r.items.some(item=>item.id===dispatchedId && item.kind==='user' && item.delivery==='sent') || [...(r.tokenTurns?.values() ?? [])].some(turn=>turn.promptId===dispatchedId))
      if(received){this.deps.store.patchSession(id,{lastActivityAt:Date.now(),handoffContext:undefined});this.deps.changed();return}
      if(dispatchedId)this.items(id,[{id:dispatchedId,delivery:'unconfirmed'}])
      if(!r.turnId)this.status(id, 'idle')
      this.deps.changed()
      // The app accepted a durable message, even when the provider receipt is unknown. Keep its
      // thread and uncertainty visible instead of returning the reader to a resendable draft.
      if(dispatchedId)return 'unconfirmed'
      throw e
    }
  }

  private onNotification(accountId: string, method: string, p: any): void {
    if (!p?.threadId) return
    const id = this.idFor(accountId, p.threadId)
    if (!id || !this.runtimes.has(id)) return
    const r = this.rt(id)
    const turnId=typeof p.turnId==='string'?p.turnId:typeof p.turn?.id==='string'?p.turn.id:undefined
    if(turnId && r.completedTurnIds?.has(turnId) && !['thread/tokenUsage/updated','item/completed','serverRequest/resolved'].includes(method))return
    if(method==='turn/started' && turnId && (turnId===r.lastCompletedTurnId || r.tokenTurns?.has(turnId))){
      const existing=r.tokenTurns?.get(turnId)
      if(existing && typeof p.turn?.model==='string')existing.model=p.turn.model
      return
    }
    if(turnId && method!=='thread/tokenUsage/updated' && method!=='turn/started'){
      if(r.turnId && turnId!==r.turnId)return
      if(!r.turnId && turnId===r.lastCompletedTurnId && !['item/completed','serverRequest/resolved'].includes(method))return
    }
    r.lastSignalAt=Date.now()
    if (method === 'turn/started') {
      r.turnId = p.turn.id
      if (r.promptId) boundedSet(r.tokenTurns ??= new Map(), p.turn.id, {promptId: r.promptId, baseline: r.latestTokenUsage,model:typeof p.turn.model==='string'?p.turn.model:r.requestedTokenModel}, 64)
      this.status(id, 'running')
      if(r.cancelStart)void this.deps.accounts.server(accountId).then(server=>this.stopTurn(r,server,p.threadId,p.turn.id)).catch(()=>this.items(id,[{id:randomUUID(),kind:'notice',tone:'warn',text:'Arrêt Codex non confirmé. Vérifie le fil.'}]))
    } else if(method==='turn/plan/updated') {
      const steps=planSteps(p.plan),promptId=r.tokenTurns?.get(p.turnId)?.promptId
      if(steps && promptId) {
        this.deps.store.recordPlan(id,promptId,steps)
        if(promptId===r.promptId) this.items(id,[{id:`plan:${promptId}`,kind:'plan',steps}])
      }
    } else if (method === 'thread/tokenUsage/updated') {
      const total = codexTokens(p.tokenUsage?.total), last = codexTokens(p.tokenUsage?.last)
      const turn = r.tokenTurns?.get(p.turnId ?? r.turnId ?? r.lastCompletedTurnId)
      const model = typeof p.tokenUsage?.model === 'string' ? p.tokenUsage.model : typeof p.model === 'string' ? p.model : turn?.model
      if (total) {
        let counted: TokenUsage | undefined
        if (turn) {
          if (!turn.baseline && last) turn.baseline = tokenDelta(total, last)
          counted = turn.baseline ? tokenDelta(total, turn.baseline) : last
          if (!counted && turn.baseline) {
            // Thread cumulative counter reset (e.g. compaction or server reconnect): re-anchor to the new stream.
            turn.baseline = last ? tokenDelta(total, last) : undefined
            r.latestTokenUsage = total
            counted = last ? { ...last, partial: true } : undefined
          }
        }
        if(!r.latestTokenUsage || (total.total>=r.latestTokenUsage.total && total.output>=r.latestTokenUsage.output))r.latestTokenUsage=total
        if (turn && counted) {
          const usage = tokenWithModel(counted, model)
          if (usage.total > 0) {
            this.deps.store.recordTokenUsage(id, turn.promptId, usage)
            this.items(id, [{id: turn.promptId, tokenUsage: usage}, {id: `usage:turn:${turn.promptId}`, kind: 'usage', wholeTurn: true, usage}])
          }
        }
      } else if (last && turn) {
        const usage = tokenWithModel({ ...last, partial: true }, model)
        if (usage.total > 0) {
          this.deps.store.recordTokenUsage(id, turn.promptId, usage)
          this.items(id, [{id: turn.promptId, tokenUsage: usage}, {id: `usage:turn:${turn.promptId}`, kind: 'usage', wholeTurn: true, usage}])
        }
      }
    } else if (method === 'item/agentMessage/delta') {
      const known=r.items[r.index.get(p.itemId) ?? -1]
      if(known?.kind==='text' && known.phase==='final')return
      r.thinking=false
      if(r.draftItemId!==p.itemId){r.draft=null;r.draftItemId=p.itemId}
      r.draft = (r.draft ?? '') + String(p.delta ?? '')
      this.drafts.schedule(id, { type: 'draft', text: r.draft, thinking: false })
    } else if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      r.thinking = true
      this.drafts.schedule(id, { type: 'draft', text: r.draft, thinking: true })
    } else if (method === 'item/started' || method === 'item/completed') {
      const done = method === 'item/completed'
      if (p.item.type === 'agentMessage' && done) {
        r.draft = null
        r.thinking=false
        r.draftItemId=undefined
      }
      // Empty started user items are completed later, ids stay stable.
      const turnModel=r.tokenTurns?.get(p.turnId ?? r.turnId ?? r.lastCompletedTurnId)?.model
      const patches = this.images.enrich(codexItem(p.item, done, this.images.native,turnModel))
      if(p.item.type==='agentMessage' && done && p.item.phase!=='commentary' && typeof p.item.text==='string')r.lastReply=p.item.text
      if(p.item.type==='agentMessage' && done)r.finalCandidateIds=patches.filter(patch=>patch.kind==='text' && patch.phase!=='progress').map(patch=>patch.id)
      const clientId=p.item.clientId ?? p.item.id
      const confirmedUser=p.item.type === 'userMessage' && done && typeof clientId === 'string' && clientId.length > 0
      if (p.item.type === 'userMessage') {
        for (const patch of patches) {
          if (r.visiblePrompts.has(clientId)) patch.text = r.visiblePrompts.get(clientId)
          if (done) patch.delivery = 'sent'
        }
      }
      const hadUnconfirmed=confirmedUser && r.items.some(item=>item.id===clientId && item.kind==='user' && item.delivery==='unconfirmed')
      if (confirmedUser) {
        this.rememberConfirmedOutgoing(r,clientId)
        this.deps.store.confirmOutgoingMessages(id,new Set([clientId]))
      }
      this.items(id, patches,p.item.type==='agentMessage' && done)
      if (hadUnconfirmed) this.deps.changed()
      if(p.item.type==='agentMessage' && done)this.ev(id,{type:'draft',text:null,thinking:false})
    } else if (method === 'turn/completed') {
      if(r.completedTurnIds?.has(p.turn.id))return
      boundedAdd(r.completedTurnIds ??=new Set(),p.turn.id,64)
      if(!p.turn.error && p.turn.status==='completed' && r.finalCandidateIds?.length)this.items(id,r.finalCandidateIds.map(id=>({id,phase:'final'})))
      r.finalCandidateIds=[];r.draftItemId=undefined
      r.historyLoadedAt=Date.now()
      r.lastCompletedTurnId = p.turn.id
      r.turnId = undefined
      r.draft = null
      r.thinking = false
      this.clearPermissions(id, r)
      this.ev(id, { type: 'draft', text: null, thinking: false })
      this.status(id, 'idle')
      // A message added during the turn normally echoes with its client id. If the turn ended
      // without that echo (for example after Stop), confirm from history or show it as unconfirmed.
      const steered=r.items.filter(item=>item.kind==='user' && item.delivery==='queued').map(item=>item.id)
      if(steered.length || this.deps.store.session(id).outgoingMessages?.length){
        void this.readHistory(id,r,accountId,p.threadId).catch(()=>undefined).then(()=>{
          if(!steered.length)return
          const updates=steered.map(key=>{const item=r.items[r.index.get(key) ?? -1];return {id:key,delivery:item?.kind==='user' && item.delivery==='sent'?'sent' as const:'unconfirmed' as const}})
          this.items(id,updates)
          if(updates.some(u=>u.delivery==='unconfirmed'))this.deps.changed()
        })
      }
      const error = p.turn.error
      if (error) {
        this.items(id, [{ id: randomUUID(), kind: 'notice', tone: 'error', text: String(error.message ?? 'Erreur Codex') }])
        if (['usageLimitExceeded', 'rateLimitExceeded'].includes(error.codexErrorInfo)) {
          r.limit = { accountId, model:r.requestedTokenModel, message: String(error.message), resetsAt: this.account(accountId).usage?.resetsAt }
          this.ev(id, { type: 'limit', limit: r.limit })
          void this.deps.accounts.refresh(accountId).catch(() => undefined)
        }
      }
      if (p.turn.status === 'interrupted') this.items(id, [{ id: randomUUID(), kind: 'notice', tone: 'info', text: 'Réponse Codex interrompue' }])
      this.ev(id, { type: 'turn-done', isError: p.turn.status === 'failed' })
      this.deps.store.patchSession(id, { lastActivityAt: Date.now() })
      this.deps.changed()
      const reply = r.lastReply
      r.lastReply = undefined
      if (p.turn.status !== 'interrupted') {
        const body = p.turn.status === 'failed' || error
          ? errorText(['usageLimitExceeded', 'rateLimitExceeded'].includes(error?.codexErrorInfo) ? 'limite d’usage atteinte' : error?.message ? String(error.message) : undefined)
          : doneText(reply)
        this.deps.notify(id, this.summary(id)?.title ?? 'Codex', body, 'result')
      }
      this.pruneIdleRuntimes()
    } else if (method === 'serverRequest/resolved') {
      const key = String(p.requestId)
      if (r.pending.delete(key)) this.ev(id, { type: 'permission-cleared', requestId: key })
    } else if (method === 'thread/name/updated' && p.threadName) {
      // Do not overwrite a title the person explicitly set in Relais.
      const external = this.threads.get(`cx:${accountId}:${p.threadId}`)
      if (external) { external.thread.name = p.threadName; this.version++ }
      this.deps.changed()
    }
  }

  private onRequest(accountId: string, server: CodexRpc, request: any): void {
    const p = request.params ?? {}
    const id = p.threadId ? this.idFor(accountId, p.threadId) : undefined
    if (!id || !this.runtimes.has(id)) { server.reject(request.id, 'Conversation Codex non active dans Relais'); return }
    const r = this.rt(id)
    const key = String(request.id)
    let card: PermissionRequest
    if (request.method === 'item/commandExecution/requestApproval') card = { requestId: key, provider: 'codex', toolName: 'Bash', input: { command: p.command, cwd: p.cwd }, description: p.reason }
    else if (request.method === 'item/fileChange/requestApproval') card = { requestId: key, provider: 'codex', toolName: 'CodexPatch', input: { path: p.grantRoot }, description: p.reason ?? 'Codex souhaite modifier des fichiers' }
    else if (request.method === 'item/tool/requestUserInput') card = { requestId: key, provider: 'codex', toolName: 'AskUserQuestion', input: { questions: (p.questions ?? []).map((q: any) => ({ question: q.question, header: q.header, options: q.options ?? [], multiSelect: false })) } }
    else if (request.method === 'mcpServer/elicitation/request') { server.respond(request.id, { action: 'decline', content: null, _meta: null }); return }
    else if (request.method === 'item/permissions/requestApproval') { server.respond(request.id, { permissions: {}, scope: 'turn' }); return }
    else { server.reject(request.id, `Demande Codex non prise en charge : ${request.method}`); return }
    if(automaticTaskApproval(this.summary(id)?.permissionMode,card.toolName,this.deps.store.state.prefs.guardConnectors)){
      if(this.closing || r.manuallyInterrupted || r.cancelStart || !this.deps.store.account(accountId)?.loggedIn){server.respond(request.id,{decision:'decline'});return}
      server.respond(request.id,{decision:'accept'});return
    }
    r.pending.set(key, { request, card, server })
    this.status(id, 'waiting')
    this.ev(id, { type: 'permission', request: card })
    this.deps.notify(id, this.summary(id)?.title ?? 'Codex', attentionText(card.toolName, card.input), 'attention')
  }

  /** Read only: the card object the `permission` event carried, without creating a runtime. */
  pendingRequest(id: string, requestId: string): PermissionRequest | undefined {
    return this.runtimes.get(id)?.pending.get(requestId)?.card
  }
  hasPendingRequests(id:string):boolean {return (this.runtimes.get(id)?.pending.size ?? 0)>0}
  pendingRequests(id: string): PermissionRequest[] { return [...this.runtimes.get(id)?.pending.values() ?? []].map(entry => entry.card) }

  respond(id: string, requestId: string, decision: PermissionDecision): void {
    const r = this.rt(id)
    const entry = r.pending.get(requestId)
    if (!entry) throw new Error('Cette demande Codex n’est plus en attente')
    const allow = decision.behavior === 'allow'
    if (entry.request.method === 'item/tool/requestUserInput') {
      const answers: Record<string, { answers: string[] }> = {}
      const input = allow ? decision.updatedInput?.answers as Record<string, unknown> : undefined
      for (const q of entry.request.params.questions ?? []) {
        const v = input?.[q.question]
        answers[q.id] = { answers: v == null ? [] : Array.isArray(v) ? v.map(String) : [String(v)] }
      }
      entry.server.respond(entry.request.id, { answers })
    } else entry.server.respond(entry.request.id, { decision: allow ? 'accept' : 'decline' })
    r.pending.delete(requestId)
    this.ev(id, { type: 'permission-cleared', requestId })
    if (!r.pending.size) this.status(id, 'running')
  }

  private clearPermissions(id: string, r: Runtime): void {
    for (const key of r.pending.keys()) this.ev(id, { type: 'permission-cleared', requestId: key })
    r.pending.clear()
  }

  async interrupt(id: string): Promise<void> {
    const r = this.rt(id)
    r.manuallyInterrupted=true
    r.cancelStart=true
    this.deps.changed()
    const { accountId, threadId } = this.metadata(id)
    if (!threadId || !r.turnId) return
    const server = await this.deps.accounts.server(accountId)
    await this.stopTurn(r,server,threadId,r.turnId)
  }
  private stopTurn(r:Runtime,server:CodexRpc,threadId:string,turnId:string):Promise<void> {
    r.stopRequests ??=new Map()
    const previous=r.stopRequests.get(turnId);if(previous)return previous
    const task=server.call('turn/interrupt',{threadId,turnId}).then(()=>undefined)
    boundedSet(r.stopRequests,turnId,task,64)
    return task
  }

  async update(id: string, patch: SessionPatch,valid?:()=>boolean): Promise<void> {
    if(valid && !valid())throw new Error('Changement annulé.')
    if(patch.fastMode===true) throw new Error('Le mode rapide Anthropic est réservé aux conversations Claude.')
    const { accountId } = this.metadata(id)
    if(patch.permissionMode)patch={...patch,permissionMode:accountMode(this.account(accountId),patch.permissionMode)}
    if (patch.accountId && patch.accountId !== accountId) throw new Error('Une conversation Codex reste liée à son compte ChatGPT. Pour un autre compte, démarre une nouvelle conversation.')
    if (patch.model || patch.effort) this.validateChoices(this.account(accountId), { ...this.summary(id), ...patch })
    const { accountRouting: _routing, ...codexPatch } = patch
    this.deps.store.patchSession(id, { provider: 'codex', accountId, threadId: this.metadata(id).threadId, ...codexPatch })
    const runtime=this.runtimes.get(id)
    if(runtime && !runtime.manuallyInterrupted && !runtime.cancelStart && patch.permissionMode==='bypassPermissions')for(const [requestId,entry] of [...runtime.pending]){
      if(automaticTaskApproval(patch.permissionMode,entry.card.toolName,this.deps.store.state.prefs.guardConnectors))this.respond(id,requestId,{behavior:'allow'})
    }
    this.deps.changed()
  }

  async fork(id: string): Promise<string> {
    const meta = this.summary(id)!
    const { accountId, threadId } = this.metadata(id)
    const server = await this.deps.accounts.verifyIdentity(accountId)
    const result = await server.call('thread/fork', { threadId })
    const copy = randomUUID()
    this.deps.store.patchSession(copy, { provider: 'codex', threadId: result.thread.id, accountId, cwd: meta.cwd, model: meta.model, effort: meta.effort, permissionMode: meta.permissionMode, title: `${meta.title} (copie)`, tokenUsageByPrompt: this.deps.store.session(id).tokenUsageByPrompt, createdInRelais: true, createdAt: Date.now(), lastActivityAt: Date.now() })
    this.deps.changed()
    return copy
  }

  /** Clear idle native bindings synchronously before stopping an obsolete account server. A new turn
   *  can then resume on the replacement without the old server's exit resetting its starting state. */
  releaseIdleAccount(accountId:string):boolean {
    const runtimes=[...this.runtimes.values()].filter(runtime=>runtime.accountId===accountId)
    if(runtimes.some(runtime=>runtime.status!=='idle' || runtime.sending || runtime.historyLoading))return false
    for(const runtime of runtimes){runtime.loadedOn=null;runtime.latestTokenUsage=undefined}
    return true
  }

  busyCount(): number { return this.busyIds().length }
  busyIds():string[] {return [...this.runtimes].filter(([,r])=>r.status!=='idle' || r.sending).map(([id])=>id)}
  workingIds():string[] {return [...this.runtimes].filter(([,r])=>!r.manuallyInterrupted && r.status!=='waiting' && (r.sending || r.status==='starting' || r.status==='running')).map(([id])=>id)}

  async releaseAccount(accountId: string): Promise<void> {
    if ([...this.runtimes.values()].some((r) => r.accountId === accountId && (r.status !== 'idle' || r.sending))) throw new Error('Une conversation Codex tourne sur ce compte : attends la fin ou arrête-la.')
    await this.deps.accounts.close(accountId)
  }

  async releaseSession(id: string): Promise<void> {
    const r = this.runtimes.get(id)
    if (!r) return
    if (r.sending || r.status !== 'idle') throw new Error('Arrête la réponse en cours avant de changer de moteur.')
    const threadId = this.metadata(id).threadId
    if (threadId && r.loadedOn?.alive) await r.loadedOn.call('thread/unsubscribe', { threadId })
    this.runtimes.delete(id)
  }

  async shutdown(): Promise<void> { this.closing = true;for(const runtime of this.runtimes.values())runtime.cancelStart=true;await this.deps.accounts.shutdown() }
}
