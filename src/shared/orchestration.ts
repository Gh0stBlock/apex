import {conversationActivity} from './activity'
import {visibleProjectPrompt} from './projects'
import {workProgress} from './progress'
import {conversationTurns} from './process'
import {pullRequestUrls} from './pullRequests'
import {isTypedPrompt} from './transcript'
import {queuedCommandUserEntry} from './pendingMessages'
import {PERMISSION_MODES,type ConversationSnapshot,type Effort,type PermissionMode,type SessionSummary} from './types'
import {conversationLink} from './conversationLinks'

/** At work, or holding a message its engine has not read yet: a prompt sent now joins that work instead of starting a turn. */
export const conversationBusy=(s:Pick<SessionSummary,'status'|'background'|'pendingMessages'>):boolean=>s.status==='running' || s.status==='starting' || s.status==='waiting' || !!s.background?.count || !!s.pendingMessages?.queued

/** A validated launch waiting for a free worker slot. It leaves the receipt before dispatch, so it can never run twice. */
export interface WorkerMission {title:string;prompt:string;cwd:string;accountId:string;model:string;effort:Effort
  /** What the organizer was allowed when it asked. Absent in older saves. */
  permissionMode?:PermissionMode
}
export interface WorkerStartReceipt {childId:string;payloadHash:string;state:'queued'|'starting'|'prepared'|'started'|'unconfirmed'|'cancelled';createdAt:number;error?:string;mission?:WorkerMission}
export const MAX_WORKER_STARTS=64
export interface ConversationMessageReceipt {targetId:string;payloadHash:string;state:'dispatching'|'delivered'|'submitted'|'unconfirmed';createdAt:number;error?:string}
export const MAX_CONVERSATION_MESSAGES=1024
export const MAX_CONVERSATION_MESSAGES_PER_HOUR=30
export interface ConversationConfigReceipt {targetId:string;payloadHash:string;state:'scheduled'|'applying'|'applied'|'unconfirmed';createdAt:number;error?:string
  scheduled?:{requestId:string;expected:string;accountId:string;model?:string;effort?:string;fastMode?:boolean}
}
export const MAX_CONVERSATION_CONFIGS=1024
const HASH=/^[a-f0-9]{64}$/
/** What an agent chooses and keeps to ask for the same thing again without repeating it. */
export const REQUEST_ID=/^[A-Za-z0-9][A-Za-z0-9_.-]{2,79}$/
const validTarget=(id:unknown)=>typeof id==='string' && !!id && id.length<=256
/** A persisted receipt map (at most `max` rows under sha-256 keys): `read` checks and normalizes the row-specific fields. */
function savedReceipts<T extends {payloadHash:string;state:string;createdAt:number;error?:string},R>(value:unknown,max:number,states:readonly T['state'][],read:(item:T)=>R|undefined):Record<string,R & Pick<T,'createdAt'|'error'>> {
  const result:Record<string,R & Pick<T,'createdAt'|'error'>>={}
  if(!value || typeof value!=='object' || Array.isArray(value))return result
  for(const [key,row] of Object.entries(value).slice(0,max)) {
    if(!HASH.test(key) || !row || typeof row!=='object')continue
    const item=row as T
    if(!HASH.test(item.payloadHash) || !states.includes(item.state) || !Number.isFinite(item.createdAt))continue
    const kept=read(item)
    if(kept)result[key]={...kept,createdAt:item.createdAt,...(typeof item.error==='string'?{error:item.error.slice(0,500)}:{})}
  }
  return result
}
export function savedConversationConfigs(value:unknown):Record<string,ConversationConfigReceipt> {
  return savedReceipts(value,MAX_CONVERSATION_CONFIGS,['scheduled','applying','applied','unconfirmed'],(item:ConversationConfigReceipt)=>{
    if(!validTarget(item.targetId))return
    const route=item.scheduled
    const scheduled=item.state==='scheduled' && route && typeof route.requestId==='string' && REQUEST_ID.test(route.requestId)
      && validTarget(route.accountId) && HASH.test(route.expected) ? route : undefined
    return {targetId:item.targetId,payloadHash:item.payloadHash,...(scheduled?{scheduled}:{}),state:item.state==='applying' || (item.state==='scheduled' && !scheduled)?'unconfirmed' as const:item.state}
  })
}
export function savedConversationMessages(value:unknown):Record<string,ConversationMessageReceipt> {
  return savedReceipts(value,MAX_CONVERSATION_MESSAGES,['dispatching','delivered','submitted','unconfirmed'],(item:ConversationMessageReceipt)=>
    validTarget(item.targetId)?{targetId:item.targetId,payloadHash:item.payloadHash,state:item.state==='dispatching'?'unconfirmed' as const:item.state}:undefined)
}
function savedMission(value:unknown):WorkerMission|undefined {
  const item=value as WorkerMission|undefined
  if(!item || typeof item!=='object' || ![item.title,item.prompt,item.cwd,item.accountId,item.model,item.effort].every(text=>typeof text==='string' && !!text && text.length<=32000))return
  return {title:item.title,prompt:item.prompt,cwd:item.cwd,accountId:item.accountId,model:item.model,effort:item.effort,
    ...(PERMISSION_MODES.some(option=>option.value===item.permissionMode)?{permissionMode:item.permissionMode}:{})}
}
export function savedWorkerStarts(value:unknown):Record<string,WorkerStartReceipt> {
  return savedReceipts(value,MAX_WORKER_STARTS,['queued','starting','prepared','started','unconfirmed','cancelled'],(item:WorkerStartReceipt)=>{
    if(!/^[a-f0-9-]{36}$/i.test(item.childId))return
    const mission=item.state==='queued'?savedMission(item.mission):undefined
    return {childId:item.childId,payloadHash:item.payloadHash,...(mission?{mission}:{}),state:item.state==='starting'?'unconfirmed' as const:item.state==='queued' && !mission?'cancelled' as const:item.state}
  })
}
export const orchestrationText=(value:string,max:number)=>value.replace(/\u2014/g,'-').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g,' ').slice(0,max)
const normalize=(text:string)=>text.normalize('NFD').replace(/\p{Diacritic}/gu,'').toLowerCase()
/** Search context is visible main-conversation text, never tool payloads, instructions or reasoning. */
export function conversationSearchTexts(value:unknown):string[] {
  if(!value || typeof value!=='object')return []
  const entry=queuedCommandUserEntry(value) ?? value as Record<string,any>
  if(entry.isSidechain || entry.parent_tool_use_id || entry.isMeta || entry.isCompactSummary || !['user','assistant'].includes(entry.type))return []
  const content=entry.message?.content
  const raw=typeof content==='string'?content:Array.isArray(content)?content.filter(block=>block?.type==='text' && typeof block.text==='string').map(block=>block.text).join('\n'):''
  const text=entry.type==='user'?visibleProjectPrompt(raw):raw
  if(!text.trim() || (entry.type==='user' && !isTypedPrompt(text)))return []
  return [orchestrationText(text.slice(-6000),6000)]
}
const STOP=new Set('avec dans pour cette ces une des les sur tout tous toutes feature travail conversation conversations all any about with this that the and for from feature work conversation conversations'.split(' '))
export function orchestrationQuery(value:unknown):string[] {
  if(typeof value!=='string' || value.trim().length<2 || value.length>300)throw new Error('Décris la feature à rechercher (2 à 300 caractères).')
  const terms=[...new Set(normalize(value).match(/[\p{L}\p{N}][\p{L}\p{N}_.-]+/gu) ?? [])].filter(term=>!STOP.has(term)).slice(0,12)
  if(!terms.length)throw new Error('Utilise des mots précis de la feature, un titre ou une branche.')
  return terms
}
export function orchestrationMatch(terms:readonly string[],title:string,brief:string):{score:number;matchedTerms:string[]} {
  const heading=normalize(title),text=normalize(brief),matchedTerms=terms.filter(term=>heading.includes(term) || text.includes(term))
  // A long feature query must not match only two generic words such as "Recipe Hub".
  const enough=matchedTerms.length>=Math.ceil(terms.length*.75)
  return {score:enough?matchedTerms.reduce((sum,term)=>sum+(heading.includes(term)?4:1),0):0,matchedTerms}
}
export function orchestrationExcerpt(text:string,terms:readonly string[],limit=600):string {
  const flat=normalize(text)
  const at=terms.map(term=>flat.indexOf(term)).filter(index=>index>=0).sort((a,b)=>a-b)[0] ?? 0
  const start=Math.max(0,at-100)
  return (start?'… ':'')+orchestrationText(text.slice(start,start+limit),limit)
}
export function orchestrationSummary(summary:SessionSummary) {
  const activity=conversationActivity(summary)
  return {id:summary.id,url:conversationLink(summary.id),title:orchestrationText(summary.title,200),accountId:summary.accountId,model:summary.model,provider:summary.provider ?? 'claude',cwd:summary.cwd,projectId:summary.projectId,coordinatorId:summary.coordinatorId,status:summary.status,activity:activity.kind,background:activity.background,unconfirmed:activity.unconfirmed,queued:activity.queued,lastSignalAt:activity.lastSignalAt,lastActivityAt:summary.lastActivityAt,archived:summary.archived,pinned:summary.pinned,unread:summary.unread===true,heldElsewhere:summary.heldElsewhere}
}
/** The reported plan of the latest turn an engine took: a message still waiting has none of its own. */
export function orchestrationProgress(snapshot:Pick<ConversationSnapshot,'items'|'status'>) {
  const turn=conversationTurns(snapshot.items,snapshot.status!=='idle').findLast(turn=>turn.user?.kind!=='user' || !['queued','unconfirmed'].includes(turn.user.delivery ?? ''))
  return workProgress(turn?.process ?? [])
}
/** Quoted visible history only. No thinking, attachment contents, tool input/output or permission payload. */
export function orchestrationHistory(snapshot:ConversationSnapshot) {
  let budget=12000
  const messages:{role:'user'|'assistant'|'notice';text:string;final?:boolean;sourceConversation?:string}[]=[]
  for(const item of snapshot.items.slice().reverse()) {
    if(messages.length>=16 || budget<=0)break
    if(item.kind!=='user' && item.kind!=='text' && !(item.kind==='notice' && (item.tone!=='info' || !!item.fromConversation)))continue
    const raw=item.kind==='user'?visibleProjectPrompt(item.text):item.text
    const text=orchestrationText(raw.slice(-Math.min(budget,6000)),6000)
    if(!text)continue
    messages.unshift({role:item.kind==='user'?'user':item.kind==='text'?'assistant':'notice',text,...(item.kind==='text'?{final:item.phase==='final'}:{}),...(item.kind==='notice' && item.fromConversation?{sourceConversation:item.fromConversation}:{})})
    budget-=text.length
  }
  const progress=orchestrationProgress(snapshot)
  const liveReply=snapshot.draft && !snapshot.thinking && snapshot.status!=='idle' ? orchestrationText(snapshot.draft.slice(-6000),6000) : undefined
  return {quotedHistory:true,messages,...(liveReply?{liveReply}:{}),...(snapshot.preparedMission?{preparedDraft:orchestrationText(snapshot.preparedMission,8000)}:{}),pullRequests:pullRequestUrls(messages.map(message=>message.text).join('\n')),progress:progress?{completed:progress.completed,total:progress.total,current:progress.current,source:progress.source}:undefined,waitingForUser:snapshot.pending.length>0,limited:!!snapshot.limit,historyLimited:!!snapshot.history?.limited || snapshot.hiddenBefore>0}
}
