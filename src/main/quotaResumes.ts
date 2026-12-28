import {createHash} from 'node:crypto'
import {conversationQuota} from '../shared/quota'
import {conversationLink} from '../shared/conversationLinks'
import {conversationBusy,REQUEST_ID} from '../shared/orchestration'
import {RESUME_INTERRUPTED_PROMPT} from '../shared/recovery'
import {isApiAccount,providerOf,type Account,type SessionSummary} from '../shared/types'
import {QuotaHeldError,type LimitPause} from './limitManager'
import type {Store} from './store'

type State='scheduled'|'dispatching'|'submitted'|'cancelled'|'skipped'|'unconfirmed'
export interface QuotaResume {
  sourceId:string;targetId:string;accountId:string;model:string;identity:string;sourceIdentity:string
  state:State;dueAt:number;checkAt:number;attempts:number;createdAt:number;activityAt:number|null;userId:string|null;note?:string
}
type Input={action?:unknown;target_id?:unknown;request_id?:unknown}
interface Deps {
  store:Store
  summary:(id:string)=>SessionSummary|undefined
  lastUser:(id:string)=>Promise<string|null>
  pending:(id:string)=>boolean
  refresh:(id:string)=>Promise<void>
  send:(id:string,text:string,valid:()=>boolean)=>Promise<unknown>
  /** permissionRank and steering-lock rule between two conversations; absent means refused across conversations. */
  maySteer?:(sourceId:string,targetId:string)=>boolean
  /** The resume Apex already plans by itself for a conversation waiting for quota. It is the only one. */
  automatic?:(id:string)=>Pick<LimitPause,'accountId'|'model'|'dueAt'|'nextCheckAt'>|undefined
}
const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
const accountIdentity=(a:Account)=>digest([a.id,a.provider,a.configDir,a.accountUuid,a.orgId,a.email])
const route=(s:SessionSummary,a:Account)=>digest([s.cwd,s.model,s.effort,s.permissionMode,s.fastMode===true,s.projectId,accountIdentity(a)])
const ALREADY_PLANNED='Apex already resumes this conversation by itself when the quota reopens. Nothing was sent twice.'
const states:State[]=['scheduled','dispatching','submitted','cancelled','skipped','unconfirmed']

export function savedQuotaResumes(input:unknown):Record<string,QuotaResume>{
  const rows:Record<string,QuotaResume>={}
  if(!input || typeof input!=='object')return rows
  for(const [key,r] of Object.entries(input)){
    if(!/^[a-f0-9]{64}$/.test(key) || !r || !states.includes(r.state) || ![r.sourceId,r.targetId,r.accountId,r.model].every(s=>typeof s==='string' && s.length>0 && s.length<=256)
      || ![r.identity,r.sourceIdentity].every(s=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s))
      || ![r.createdAt,r.dueAt,r.checkAt].every(t=>Number.isFinite(t) && t>0 && t<8.64e15) || !Number.isInteger(r.attempts) || r.attempts<0
      || !(r.activityAt===null || Number.isFinite(r.activityAt)) || !(r.userId===null || typeof r.userId==='string'))continue
    rows[key]={sourceId:r.sourceId,targetId:r.targetId,accountId:r.accountId,model:r.model,identity:r.identity,sourceIdentity:r.sourceIdentity,
      state:r.state==='dispatching'?'unconfirmed':r.state,dueAt:r.dueAt,checkAt:r.checkAt,attempts:r.attempts,createdAt:r.createdAt,activityAt:r.activityAt,userId:r.userId,
      ...(r.state==='dispatching'?{note:'Apex closed during dispatch. Inspect the target conversation.'}:typeof r.note==='string'?{note:r.note.slice(0,300)}:{})}
  }
  return rows
}

interface ResumeView {sourceId:string;targetId:string;accountId:string;model:string;state:'in_progress'|Exclude<State,'dispatching'>;resetAt:string|null;nextCheckAt:string|null;note:string|null}
function view(r:QuotaResume):ResumeView{
  return {sourceId:r.sourceId,targetId:r.targetId,accountId:r.accountId,model:r.model,state:r.state==='dispatching'?'in_progress':r.state,
    resetAt:new Date(r.dueAt).toISOString(),nextCheckAt:r.state==='scheduled'?new Date(r.checkAt).toISOString():null,note:r.note ?? null}
}

/** One durable intent per target. Only an explicit request arms a timer. */
export class QuotaResumes {
  private timer?:NodeJS.Timeout
  private running=false
  private stopped=true
  constructor(private deps:Deps){}
  private get records(){return this.deps.store.state.quotaResumes ??= {}}
  start(){if(this.stopped){this.stopped=false;this.arm()}}
  dispose(){this.stopped=true;clearTimeout(this.timer)}
  forTarget(id:string){return Object.values(this.records).filter(r=>r.targetId===id && (r.state==='scheduled' || r.state==='dispatching')).map(view)}
  private arm(){
    clearTimeout(this.timer)
    if(this.stopped || this.running)return
    const next=Math.min(...Object.values(this.records).filter(r=>r.state==='scheduled').map(r=>r.checkAt))
    if(Number.isFinite(next))this.timer=setTimeout(()=>{void this.runDue().catch(()=>undefined)},Math.min(2147483647,Math.max(0,next-Date.now()))).unref()
  }
  private save(key:string,row:QuotaResume){
    const old=this.records[key]
    this.records[key]=row
    try{this.deps.store.flush()}catch(err){if(old)this.records[key]=old;else delete this.records[key];throw err}
  }
  private automatic(sourceId:string,targetId:string):ResumeView|undefined {
    const row=this.deps.automatic?.(targetId)
    return row && {sourceId,targetId,accountId:row.accountId,model:row.model,state:'scheduled',resetAt:row.dueAt===null?null:new Date(row.dueAt).toISOString(),nextCheckAt:new Date(row.nextCheckAt).toISOString(),
      note:'Apex already resumes this conversation by itself when the quota reopens, with any prompt waiting in it. No other resume was created, and this one is not yours to cancel.'}
  }
  async request(sourceId:string,input:Input,valid:()=>boolean):Promise<ResumeView>{
    const source=this.deps.summary(sourceId),sourceAccount=this.deps.store.account(source?.accountId)
    if(!valid() || this.stopped || !source || source.archived || !sourceAccount?.loggedIn || sourceAccount.loginPending)throw Error('Conversation source indisponible.')
    const {target_id:targetId,request_id:requestId,action='schedule'}=input
    if(typeof targetId!=='string' || !targetId || targetId.length>256 || typeof requestId!=='string' || !REQUEST_ID.test(requestId) || !['schedule','status','cancel'].includes(String(action)))throw Error('Cible, action ou request_id invalide.')
    const key=digest([sourceId,requestId]),old=this.records[key]
    if(old){
      if(old.targetId!==targetId || old.sourceIdentity!==accountIdentity(sourceAccount))throw Error('Ce reçu appartient à une autre cible ou identité.')
      if(action==='cancel' && old.state==='scheduled'){this.save(key,{...old,state:'cancelled'});this.arm()}
      return view(this.records[key])
    }
    // A scheduled continuation steers the target: same rank and lock rule as a cross-conversation message.
    const maySteer=targetId===sourceId || !!this.deps.maySteer?.(sourceId,targetId),planned=maySteer?this.automatic(sourceId,targetId):undefined
    if(planned)return planned
    if(action!=='schedule')throw Error('Aucune reprise avec ce request_id.')
    if(!maySteer)throw Error('Une conversation restreinte ne peut pas programmer la reprise d’une conversation verrouillée ou avec moins de garde-fous.')
    const s=this.deps.summary(targetId),a=this.deps.store.account(s?.accountId)
    if(!s || !a?.loggedIn || a.loginPending || !s.model || s.archived || s.heldElsewhere || s.transition || s.scheduledAccountId || this.deps.store.session(targetId).preparedMission)throw Error('Conversation de destination indisponible.')
    const quota=conversationQuota(a,s.model,s.limit)
    if(quota.status!=='blocked' || !quota.blockedUntil)throw Error('Aucune limite bloquante avec une heure de reset connue pour ce fil.')
    const dueAt=Date.parse(quota.blockedUntil),identity=route(s,a)
    const userId=await this.deps.lastUser(targetId)
    const current=this.deps.summary(targetId),currentAccount=this.deps.store.account(current?.accountId)
    const liveSource=this.deps.store.account(this.deps.summary(sourceId)?.accountId)
    if(!valid() || this.stopped || !current || !currentAccount?.loggedIn || !liveSource?.loggedIn || accountIdentity(liveSource)!==accountIdentity(sourceAccount) || route(current,currentAccount)!==identity || current.archived || current.heldElsewhere || current.transition || current.scheduledAccountId || current.lastActivityAt!==s.lastActivityAt)throw Error('Le fil a changé pendant la demande.')
    if(this.records[key] || this.automatic(sourceId,targetId))return this.request(sourceId,input,valid)
    if(this.forTarget(targetId).length)throw Error('Une reprise est déjà prévue pour ce fil.')
    if(Object.keys(this.records).length>=4096)throw Error('La liste des reçus de reprise est pleine.')
    if(conversationBusy(s) && !userId)throw Error('Impossible d’identifier le tour à reprendre.')
    const row:QuotaResume={sourceId,targetId,accountId:a.id,model:s.model,identity,sourceIdentity:accountIdentity(sourceAccount),
      state:'scheduled',dueAt,checkAt:dueAt,createdAt:Date.now(),attempts:0,activityAt:conversationBusy(s)?null:s.lastActivityAt,userId}
    this.save(key,row);this.arm();return view(row)
  }
  private sameRoute(row:QuotaResume){
    const src=this.deps.summary(row.sourceId),dst=this.deps.summary(row.targetId)
    const a=this.deps.store.account(src?.accountId),b=this.deps.store.account(dst?.accountId)
    return !this.stopped && !!src && !src.archived && !!a?.loggedIn && accountIdentity(a)===row.sourceIdentity &&
      !!dst && !dst.archived && !dst.heldElsewhere && !dst.transition && !dst.scheduledAccountId && !!b?.loggedIn && !b.loginPending && route(dst,b)===row.identity && !this.deps.store.session(row.targetId).preparedMission
      && (row.sourceId===row.targetId || !!this.deps.maySteer?.(row.sourceId,row.targetId))
  }
  private retry(key:string,row:QuotaResume){
    const delay=Math.min(60,5*2**Math.min(row.attempts,4))*60000
    this.save(key,{...row,attempts:row.attempts+1,checkAt:Date.now()+delay,note:'Awaiting a fresh provider quota reading.'})
  }
  private async check(key:string,row:QuotaResume){
    const pending=()=>!this.stopped && this.records[key]===row && row.state==='scheduled'
    const skip=(note:string)=>this.save(key,{...row,state:'skipped',note})
    if(!pending())return
    if(!this.sameRoute(row)){skip('The conversation or account changed or is unavailable.');return}
    if(this.deps.automatic?.(row.targetId)){skip(ALREADY_PLANNED);return}
    // Refresh at the deadline even with the Mac app in the background. Never infer headroom from the clock.
    try{await this.deps.refresh(row.accountId)}catch{if(pending())this.retry(key,row);return}
    if(!pending())return
    if(!this.sameRoute(row)){skip('The conversation or account changed or is unavailable.');return}
    const dst=this.deps.summary(row.targetId)!,account=this.deps.store.account(row.accountId)!
    const quota=conversationQuota(account,row.model,dst.limit)
    const observedAt=isApiAccount(account)?account.apiKeyLimits?.updatedAt ?? account.apiBalance?.updatedAt:providerOf(account)==='codex'?account.usage?.ordinaryObservedAt:account.usage?.updatedAt
    if(!observedAt || observedAt<row.dueAt || Date.now()-observedAt>60000 || quota.status==='unknown'){this.retry(key,row);return}
    if(quota.status==='blocked'){
      if(!quota.blockedUntil){this.retry(key,row);return}
      const next=Date.parse(quota.blockedUntil)
      this.save(key,{...row,dueAt:next,checkAt:next,attempts:0,note:'The provider extended the limit.'});return
    }
    if(conversationBusy(dst) || this.deps.pending(dst.id) || !!dst.pendingMessages?.unconfirmed || (row.activityAt!==null && dst.lastActivityAt!==row.activityAt)){
      skip('The target is already active, needs attention or has newer work.');return
    }
    const userId=await this.deps.lastUser(dst.id)
    if(!pending())return
    const current=this.deps.summary(dst.id)
    if(!this.sameRoute(row) || !current || conversationBusy(current) || current.lastActivityAt!==dst.lastActivityAt || this.deps.pending(dst.id) || current.pendingMessages?.unconfirmed || userId!==row.userId){
      skip('The target changed or needs attention.');return
    }
    const claimed={...row,state:'dispatching' as const,note:undefined}
    this.save(key,claimed)
    try{
      const guard=()=>this.records[key]===claimed && this.sameRoute(row) && !this.deps.pending(dst.id) && conversationQuota(this.deps.store.account(row.accountId)!,row.model,this.deps.summary(dst.id)?.limit).status==='available'
      if(!guard()){skip('The target is no longer ready.');return}
      await this.deps.send(dst.id,`[Scheduled quota resume]\nSource: ${conversationLink(row.sourceId)}\n\n${RESUME_INTERRUPTED_PROMPT}`,guard)
    }catch(error){
      if(error instanceof QuotaHeldError){if(this.deps.automatic?.(row.targetId))skip(ALREADY_PLANNED);else this.retry(key,row);return}
      this.save(key,{...row,state:'unconfirmed',note:'Check the target conversation before any further send.'});return
    }
    this.save(key,{...row,state:'submitted',note:'Continuation submitted to the engine.'})
  }
  async runDue(){
    if(this.running || this.stopped)return
    this.running=true
    try{for(const [key,row] of Object.entries(this.records)){
      if(this.stopped)break
      if(this.records[key]===row && row.state==='scheduled' && row.checkAt<=Date.now()){
        try{await this.check(key,row)}catch{if(!this.stopped && this.records[key]===row)this.retry(key,row)}
      }
    }}finally{this.running=false;this.arm()}
  }
}
