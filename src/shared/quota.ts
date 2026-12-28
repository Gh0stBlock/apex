import {usableResetCredits} from './resetCredits'
import {isApiAccount,MODEL_SCOPED_LIMITS,providerOf,type Account,type AccountRouting,type Provider,type SessionStatus,type SessionSummary,type UsageWindow} from './types'

type QuotaStatus='blocked'|'available'|'unknown'|'signed_out'
export const FIVE_HOUR_RESERVE_PERCENT=90
export const OTHER_WINDOW_RESERVE_PERCENT=95
export const FULL_QUOTA_MAX_MS=24*60*60*1000
export type AutoRoutedProvider='claude'|'antigravity'
type AccountRouteTier='under_reserve'|'unknown'|'reserve'|'overage'|'blocked'

/** Validated end time in `(now, now + 24 h]`, or `undefined` when missing, damaged, null or already passed. */
export function sanitizeFullQuotaUntil(value:unknown,now=Date.now()):number|undefined {
  if(typeof value!=='number' || !Number.isFinite(value) || value<=now)return undefined
  return Math.min(Math.trunc(value),now+FULL_QUOTA_MAX_MS)
}

export function isFullQuotaActive(prefs:{fullQuotaUntil?:unknown}|number|null|undefined,now=Date.now()):boolean {
  const raw=typeof prefs==='number' || prefs===null || prefs===undefined?prefs:prefs.fullQuotaUntil
  return sanitizeFullQuotaUntil(raw,now)!==undefined
}
export function supportsAutoRouting(provider:Provider):provider is AutoRoutedProvider {
  return provider==='claude' || provider==='antigravity'
}
const validTime=(value:number|undefined):value is number=>typeof value==='number' && Number.isFinite(value) && value>0 && value<8.64e15
const iso=(ms:number|undefined)=>validTime(ms)?new Date(ms).toISOString():null
const numeric=(n:unknown)=>typeof n==='number' && Number.isFinite(n) && n>=0?n:null
const percent=(fraction:number)=>Number((100*fraction).toFixed(4))
export const familyForType:Record<string,string>={seven_day_overage_included:'Fable',seven_day_opus:'Opus',seven_day_sonnet:'Sonnet'}

interface Window {
  label:string
  scope:'account'|'model'
  model:string|null
  usedPercent:number|null
  remainingPercent:number|null
  resetsAt:string|null
  exhausted:boolean
  resetPassed:boolean
  shareOfWeeklyPercent?:number
}

export function quotaWindows(account:Account,now:number):Window[] {
  const usage=account.usage
  if(!usage)return []
  const windows:Window[]=[]
  const add=(label:string,w:UsageWindow|undefined,model:string|null=null,share?:number)=>{
    if(!w || numeric(w.utilization)===null)return
    const resetsAt=iso(w.resetsAt*1000)
    windows.push({label,scope:model?'model':'account',model,usedPercent:percent(w.utilization),exhausted:w.utilization>=1,
      remainingPercent:resetsAt && w.resetsAt*1000<=now?null:percent(Math.max(0,1-w.utilization)),resetsAt,resetPassed:!!resetsAt && w.resetsAt*1000<=now,
      ...(share!==undefined?{shareOfWeeklyPercent:share}:{})})
  }
  if(usage.windows?.length)for(const w of usage.windows)add(w.label,w)
  else {add('5h',usage.fiveHour);add('7d',usage.sevenDay)}
  add('Spend control',usage.spendWindow)
  for(const w of usage.scoped ?? [])add(w.label,w,w.label,w.sharePercent)
  return windows
}

const words=(value:string)=>value.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
function matchesModel(account:Account,model:string,label:string):boolean {
  const option=account.models?.find(m=>m.value===model)
  const tokens=words([model,option?.resolvedModel,option?.label].filter(Boolean).join(' '))
  return words(label).length>0 && words(label).every(word=>tokens.includes(word))
}

/** Times are UTC ISO strings on the wire. An elapsed reset is not a new observation. */
export function modelQuota(account:Account,model:string,now=Date.now(),windows=quotaWindows(account,now)) {
  const usage=account.usage
  const result=(status:QuotaStatus,until:number|null=null)=>({status,blockedUntil:iso(until ?? undefined)})
  if(!account.loggedIn || account.loginPending)return result('signed_out')
  if(isApiAccount(account)){
    const budget=account.apiKeyLimits?.dailyRemainingUsd,balance=account.apiBalance?.availableUsd
    if(budget===0 || (typeof balance==='number' && balance<=0))return result('blocked')
    return result(numeric(budget)!==null || numeric(balance)!==null?'available':'unknown')
  }
  if(!usage)return result('unknown')
  const pool=providerOf(account)==='codex'?usage.pools?.find(p=>p.id===model):undefined
  const poolBlocks=pool?.windows.filter(w=>w.utilization>=1 && (!w.resetsAt || w.resetsAt*1000>now)).map(w=>w.resetsAt?w.resetsAt*1000:null) ?? []
  for(const item of [pool,usage]){
    const spend=item?.spendWindow,until=spend?.resetsAt?spend.resetsAt*1000:null
    if(item?.spendControlReached || (spend && spend.utilization>=1 && (!until || until>now)))poolBlocks.push(until && until>now?until:null)
  }
  const blocked=(times:(number|null)[])=>result('blocked',times.every((v):v is number=>v!==null)?Math.max(...times):null)
  if(providerOf(account)==='codex' && usage.ordinaryUsageAllowed===true){
    if(poolBlocks.length)return blocked(poolBlocks)
    if(pool && (!pool.windows.length || pool.windows.some(w=>w.resetsAt && w.resetsAt*1000<=now)))return result('unknown')
    if((usage.ordinaryObservedAt ?? 0)<usage.updatedAt && windows.some(w=>w.exhausted && !w.resetPassed))return result('unknown')
    return result('available')
  }
  if(usage.status==='unavailable')return poolBlocks.length?blocked(poolBlocks):result('unknown')
  const scoped=usage.rateLimitType && MODEL_SCOPED_LIMITS.has(usage.rateLimitType)?familyForType[usage.rateLimitType]:null
  const relevant=windows.filter(w=>!w.model || matchesModel(account,model,w.model))
  const live=relevant.filter(w=>!w.resetPassed)
  const blockers=[...poolBlocks,...live.filter(w=>w.exhausted).map(w=>w.resetsAt?Date.parse(w.resetsAt):null)]
  for(const rejection of usage.modelRejections ?? []){
    if(matchesModel(account,model,rejection.model) && (!rejection.resetsAt || rejection.resetsAt*1000>now))blockers.push(rejection.resetsAt?rejection.resetsAt*1000:null)
  }
  const rejected=usage.status==='rejected' && (!scoped || matchesModel(account,model,scoped))
  const rejectedUntil=usage.resetsAt && validTime(usage.resetsAt*1000)?usage.resetsAt*1000:null
  if(!usage.isUsingOverage){
    if(rejected && (!rejectedUntil || rejectedUntil>now))blockers.push(rejectedUntil)
    if(blockers.length)return blocked(blockers)
    const unresolved=model==='default' && !account.models?.find(m=>m.value===model)?.resolvedModel
    if(unresolved && ((scoped && usage.status==='rejected') || windows.some(w=>w.model && !w.resetPassed && w.exhausted)))return result('unknown')
    if(rejected && rejectedUntil && rejectedUntil<=now)return result('unknown')
  }
  if(providerOf(account)==='codex')return result('unknown')
  // An elapsed observation cannot establish capacity in the new window.
  return result(live.length && live.length===relevant.length?'available':'unknown')
}

export function sharedQuota(account:Account,now=Date.now(),windows=quotaWindows(account,now)) {
  const u=account.usage,api=account.apiKeyLimits,balance=account.apiBalance,credit=account.resetCredits
  const usable=usableResetCredits(account,now)
  const creditValid=account.loggedIn && credit && (!credit.validUntil || credit.validUntil>now)
  return {observedAt:iso(isApiAccount(account)?Math.max(api?.updatedAt ?? 0,balance?.updatedAt ?? 0):u?.updatedAt),
    accountStatus:modelQuota(account,'',now,windows),providerStatus:u?.status ?? null,overageActive:providerOf(account)==='codex'?null:u?.isUsingOverage ?? null,windows,
    ...(providerOf(account)==='codex'?{ordinaryUsageAllowed:u?.ordinaryUsageAllowed ?? null,spendControlReached:u?.spendControlReached ?? null,ordinaryObservedAt:iso(u?.ordinaryObservedAt),
      pools:(u?.pools ?? []).map(p=>({id:p.id,name:p.name,normalModel:p.normalModel,observedAt:iso(p.observedAt),spendControlReached:p.spendControlReached ?? null,
        windows:quotaWindows({ ...account,usage:{status:'observed',updatedAt:p.observedAt,windows:p.windows,spendWindow:p.spendWindow}},now).map(w=>({...w,scope:'pool'}))}))}:{}),
    modelRejections:(u?.modelRejections ?? []).filter(r=>!r.resetsAt || r.resetsAt*1000>now).map(r=>({model:r.model,resetsAt:iso((r.resetsAt ?? 0)*1000),observedAt:iso(r.observedAt)})),
    rejection:u?.status==='rejected'?{scope:MODEL_SCOPED_LIMITS.has(u.rateLimitType ?? '')?'model':'account',model:familyForType[u.rateLimitType ?? ''] ?? null,type:u.rateLimitType ?? null,resetsAt:iso((u.resetsAt ?? 0)*1000)}:null,
    resetCredits:creditValid?{available:credit.countUnknown?null:usable.count,hasUnused:usable.count>0,observedAt:iso(credit.updatedAt),validUntil:iso(credit.validUntil),
      expiresAt:usable.credits.map(c=>iso((c.expiresAt ?? 0)*1000)).filter(Boolean)}:null,
    ...(isApiAccount(account)?{apiLimits:{dailyLimitUsd:numeric(api?.dailyLimitUsd),dailyRemainingUsd:numeric(api?.dailyRemainingUsd),dailyUsageUsd:numeric(api?.dailyUsageUsd),
      requestsPerMinute:numeric(api?.requestsPerMinute),tokensPerMinute:numeric(api?.tokensPerMinute),availableUsd:numeric(balance?.availableUsd),limitsObservedAt:iso(api?.updatedAt),balanceObservedAt:iso(balance?.updatedAt)}}:{})}
}

export function conversationQuota(account:Account,model:string,limit:{accountId:string;resetsAt?:number;model?:string;reserve?:boolean}|undefined,now=Date.now()){
  const quota=modelQuota(account,model,now)
  if(limit?.reserve)return quota
  const resolved=(m:string)=>account.models?.find(option=>option.value===m)?.resolvedModel ?? m
  if(limit?.model && resolved(limit.model)!==resolved(model))return quota
  const threadReset=limit?.accountId===account.id && limit.resetsAt?limit.resetsAt*1000:0
  if(quota.status==='signed_out' || threadReset<=now || !validTime(threadReset))return quota
  return {status:'blocked' as const,blockedUntil:quota.status==='blocked' && !quota.blockedUntil?null:iso(Math.max(threadReset,quota.blockedUntil?Date.parse(quota.blockedUntil):0))}
}

export interface AccountReserveWindow {
  label:string
  scope:'account'|'model'
  model:string|null
  usedPercent:number
  limitPercent:number
  resetsAt:string|null
  resetsAtMs:number|null
}

export interface AccountRouteCandidate {
  account:Account
  tier:AccountRouteTier
  quota:{status:QuotaStatus;blockedUntil:string|null}
  inReserve:boolean
  earliestResetMs:number|null
  secondaryResetMs:number|null
  maxReserveRatio:number
  hasElapsedReset:boolean
  reserveWindow?:AccountReserveWindow
  primaryWindow?:Window
}

export interface AccountRouteSelection {
  account:Account
  tier:AccountRouteTier
  quota:{status:QuotaStatus;blockedUntil:string|null}
  inReserve:boolean
  earliestResetMs:number|null
  reserveWindow?:AccountReserveWindow
  primaryWindow?:Window
  candidates:AccountRouteCandidate[]
}

const TIER_RANK:Record<AccountRouteTier,number>={under_reserve:0,unknown:1,reserve:2,overage:3,blocked:4}

function isFiveHourWindow(window:Pick<Window,'label'|'scope'>):boolean {
  return window.scope==='account' && /^5\s*(?:h|heures?|hours?)$/i.test(window.label.trim())
}

export function windowReservePercent(window:Pick<Window,'label'|'scope'>):number {
  return isFiveHourWindow(window)?FIVE_HOUR_RESERVE_PERCENT:OTHER_WINDOW_RESERVE_PERCENT
}

export function accountSupportsModel(account:Account,model:string):boolean {
  const provider=providerOf(account)
  if(!model || model==='default')return provider!=='antigravity' || !account.models || account.models.length>0
  if(provider==='antigravity')return !!account.models?.some(option=>option.value===model)
  if(provider==='claude'){
    if(!account.models?.length)return true
    const bare=model.replace(/\[1m\]$/i,'')
    if(account.models.some(option=>option.value===model || option.resolvedModel===model || option.resolvedModel?.replace(/\[1m\]$/i,'')===bare))return true
    if(/^claude-/i.test(model)){
      const family=bare.replace(/^claude-/i,'').split('-')[0]?.toLowerCase()
      return !family || account.models.some(option=>words([option.value,option.resolvedModel,option.label].filter(Boolean).join(' ')).includes(family))
    }
    return false
  }
  return !account.models?.length || account.models.some(option=>option.value===model)
}

export function accountReserveState(account:Account,model:string,now=Date.now()):AccountRouteCandidate {
  const windows=quotaWindows(account,now)
  const quota=modelQuota(account,model,now,windows)
  const relevant=windows.filter(w=>!w.model || matchesModel(account,model,w.model))
  const live=relevant.filter(w=>!w.resetPassed)
  const hasElapsedReset=relevant.some(w=>w.resetPassed)
  const resetTimes=live
    .map(w=>(w.resetsAt?Date.parse(w.resetsAt):Number.NaN))
    .filter((t):t is number=>Number.isFinite(t) && t>now)
    .sort((a,b)=>a-b)
  let reserveWindow:AccountReserveWindow|undefined
  let maxReserveRatio=0
  for(const w of live){
    const used=w.usedPercent ?? 0
    const limit=windowReservePercent(w)
    const ratio=used/limit
    if(ratio>maxReserveRatio)maxReserveRatio=ratio
    if(used>=limit){
      const parsed=w.resetsAt?Date.parse(w.resetsAt):Number.NaN
      const candidate:AccountReserveWindow={
        label:w.label,scope:w.scope,model:w.model,usedPercent:used,limitPercent:limit,
        resetsAt:w.resetsAt,resetsAtMs:Number.isFinite(parsed)?parsed:null
      }
      if(!reserveWindow || candidate.usedPercent/candidate.limitPercent>reserveWindow.usedPercent/reserveWindow.limitPercent){
        reserveWindow=candidate
      }
    }
  }
  const inReserve=!!reserveWindow
  const overage=account.usage?.isUsingOverage===true
  const tier:AccountRouteTier=quota.status==='blocked' || quota.status==='signed_out'
    ?'blocked'
    :overage
      ?'overage'
      :inReserve
        ?'reserve'
        :quota.status==='available'
          ?'under_reserve'
          :'unknown'
  const primaryWindow=live.slice().sort((a,b)=>{
    const ta=a.resetsAt?Date.parse(a.resetsAt):Infinity
    const tb=b.resetsAt?Date.parse(b.resetsAt):Infinity
    return ta-tb
  })[0]
  return {
    account,tier,quota,inReserve,
    earliestResetMs:resetTimes[0] ?? null,
    secondaryResetMs:resetTimes[1] ?? null,
    maxReserveRatio,hasElapsedReset,reserveWindow,primaryWindow
  }
}

export interface ProviderReserveStatus {
  /** Best account strictly under reserve (or unobserved). Undefined when every eligible account is in reserve or blocked. */
  available?:AccountRouteSelection
  /** True when at least one signed-in account supports this provider/model and every one is in reserve, overage or blocked. */
  allConstrained:boolean
  /** Earliest epoch ms when at least one constrained account in the pool is expected to leave reserve/blocked. */
  nextResetAtMs:number|null
  /** Constrained accounts ordered by earliest expected unblock time. */
  refreshAccountIds:string[]
  /** Representative reserve window from the preferred or soonest constrained account. */
  reserveWindow?:AccountReserveWindow
}

/** Earliest epoch ms when this account is expected to have all live blocking/reserve windows cleared for `model`. */
export function accountUnblockAtMs(account:Account,model:string,now=Date.now(),fullQuota=false):number|null {
  const windows=quotaWindows(account,now)
  const relevant=windows.filter(w=>!w.model || matchesModel(account,model,w.model))
  const constrainedTimes:number[]=[]
  let unknownConstrained=false
  for(const w of relevant){
    if(w.resetPassed)continue
    const used=w.usedPercent ?? 0
    const limit=fullQuota?100:windowReservePercent(w)
    if(w.exhausted || used>=limit){
      const parsed=w.resetsAt?Date.parse(w.resetsAt):Number.NaN
      if(Number.isFinite(parsed) && parsed>now)constrainedTimes.push(parsed)
      else unknownConstrained=true
    }
  }
  if(account.usage?.isUsingOverage===true){
    const overageReset=account.usage.resetsAt?account.usage.resetsAt*1000:Number.NaN
    if(Number.isFinite(overageReset) && overageReset>now)constrainedTimes.push(overageReset)
    else if(!constrainedTimes.length)unknownConstrained=true
  }
  const quota=modelQuota(account,model,now,windows)
  if(quota.status==='blocked'){
    const parsed=quota.blockedUntil?Date.parse(quota.blockedUntil):Number.NaN
    if(Number.isFinite(parsed) && parsed>now)constrainedTimes.push(parsed)
    else if(!constrainedTimes.length)unknownConstrained=true
  }
  if(!constrainedTimes.length)return unknownConstrained?null:null
  // An account only becomes free once EVERY currently constrained window on it has reset.
  return Math.max(...constrainedTimes)
}

const DAY_MS=86_400_000
const MIN_RESET_DAYS=0.5
const FALLBACK_RESET_DAYS=7
const PREFERRED_SCORE_FLOOR=0.8

/** Bottleneck headroom per day divided by live concurrency. Uses reserve cap under reserve and 100 % once in reserve so scores stay positive. */
function candidateLoadScore(account:Account,model:string,tier:AccountRouteTier,active:ReadonlyMap<string,number>,now:number):number|null {
  if(tier!=='under_reserve' && tier!=='reserve')return null
  const windows=quotaWindows(account,now)
  const live=windows.filter(w=>!w.resetPassed && (!w.model || matchesModel(account,model,w.model)))
  if(!live.length)return null
  const activeCount=Math.max(0,active.get(account.id) ?? 0)
  let worst=Infinity
  for(const w of live){
    if(w.usedPercent===null || !Number.isFinite(w.usedPercent))return null
    const limit=tier==='reserve'?100:windowReservePercent(w)
    const parsed=w.resetsAt?Date.parse(w.resetsAt):Number.NaN
    const days=Number.isFinite(parsed) && parsed>now?(parsed-now)/DAY_MS:isFiveHourWindow(w)?MIN_RESET_DAYS:FALLBACK_RESET_DAYS
    const score=Math.max(0,limit-w.usedPercent)/Math.max(days,MIN_RESET_DAYS)/(1+activeCount)
    if(score<worst)worst=score
  }
  return Number.isFinite(worst)?worst:null
}

/** Conversations currently answering, counted by account id (mirrors Engines.activeByAccount on renderer state). */
export function activeAccountCounts(
  sessions:readonly Pick<SessionSummary,'id'|'accountId'|'status'>[],
  statuses?:Readonly<Record<string,SessionStatus>>,
  excludeId?:string|null
):Map<string,number> {
  const counts=new Map<string,number>()
  for(const s of sessions) {
    if(s.id===excludeId || !s.accountId)continue
    const st=statuses?.[s.id] ?? s.status
    if(st==='starting' || st==='running')counts.set(s.accountId,(counts.get(s.accountId) ?? 0)+1)
  }
  return counts
}

/** Stable string key for useSyncExternalStore selectors; parse back with parseActiveAccountCounts. */
export function activeAccountCountsKey(
  sessions:readonly Pick<SessionSummary,'id'|'accountId'|'status'>[],
  statuses?:Readonly<Record<string,SessionStatus>>,
  excludeId?:string|null
):string {
  return JSON.stringify([...activeAccountCounts(sessions,statuses,excludeId).entries()].sort((a,b)=>a[0].localeCompare(b[0])))
}

export function parseActiveAccountCounts(key:string|null):Map<string,number>|undefined {
  return key===null?undefined:new Map<string,number>(JSON.parse(key))
}

export function routeProviderAccount(
  accounts:readonly Account[],
  provider:AutoRoutedProvider,
  model:string,
  options?:{now?:number;excludeIds?:ReadonlySet<string>;preferredId?:string|null;includeBlocked?:boolean;allowReserve?:boolean;allowOverage?:boolean;fullQuota?:boolean;active?:ReadonlyMap<string,number>;stayOnPreferred?:boolean}
):AccountRouteSelection|undefined {
  const now=options?.now ?? Date.now()
  const exclude=options?.excludeIds
  const preferredId=options?.preferredId ?? null
  const includeBlocked=options?.includeBlocked ?? false
  const fullQuota=options?.fullQuota===true
  const allowReserve=options?.allowReserve ?? true
  const allowOverage=options?.allowOverage ?? (allowReserve && !fullQuota)
  const active=options?.active
  const stayOnPreferred=options?.stayOnPreferred===true
  const order=new Map<string,number>()
  accounts.forEach((account,index)=>order.set(account.id,index))
  const loggedIn=accounts.filter(account=>providerOf(account)===provider && account.loggedIn && !account.loginPending && !exclude?.has(account.id))
  if(!loggedIn.length)return undefined
  const supported=loggedIn.filter(account=>accountSupportsModel(account,model))
  const pool=supported.length?supported:includeBlocked?loggedIn:[]
  if(!pool.length)return undefined
  const evaluated=pool.map(account=>accountReserveState(account,model,now))
  const eligible=evaluated.filter(item=>{
    if(!includeBlocked && item.tier==='blocked')return false
    if(!allowOverage && !includeBlocked && item.tier==='overage')return false
    if(!allowReserve && (item.tier==='reserve' || item.tier==='overage' || item.tier==='blocked'))return false
    return true
  })
  if(!eligible.length)return undefined
  const scores=active?new Map(eligible.map(item=>[item.account.id,candidateLoadScore(item.account,model,item.tier,active,now)])):null
  const currentOrder=(a:AccountRouteCandidate,b:AccountRouteCandidate)=>{
    const ra=a.earliestResetMs ?? Infinity
    const rb=b.earliestResetMs ?? Infinity
    if(ra!==rb)return ra-rb
    const sa=a.secondaryResetMs ?? Infinity
    const sb=b.secondaryResetMs ?? Infinity
    if(sa!==sb)return sa-sb
    if(preferredId && (a.account.id===preferredId)!==(b.account.id===preferredId))return a.account.id===preferredId?-1:1
    if(a.maxReserveRatio!==b.maxReserveRatio)return a.maxReserveRatio-b.maxReserveRatio
    return (order.get(a.account.id) ?? 0)-(order.get(b.account.id) ?? 0)
  }
  eligible.sort((a,b)=>{
    const tierDiff=TIER_RANK[a.tier]-TIER_RANK[b.tier]
    if(tierDiff!==0)return tierDiff
    if(a.tier==='blocked'){
      const ta=a.quota.blockedUntil?Date.parse(a.quota.blockedUntil):Infinity
      const tb=b.quota.blockedUntil?Date.parse(b.quota.blockedUntil):Infinity
      if(ta!==tb)return ta-tb
      if(preferredId && (a.account.id===preferredId)!==(b.account.id===preferredId))return a.account.id===preferredId?-1:1
      return (order.get(a.account.id) ?? 0)-(order.get(b.account.id) ?? 0)
    }
    if(a.tier==='unknown'){
      if(a.hasElapsedReset!==b.hasElapsedReset)return a.hasElapsedReset?-1:1
      if(preferredId && (a.account.id===preferredId)!==(b.account.id===preferredId))return a.account.id===preferredId?-1:1
      return (order.get(a.account.id) ?? 0)-(order.get(b.account.id) ?? 0)
    }
    if(scores && (a.tier==='under_reserve' || a.tier==='reserve')){
      const sa=scores.get(a.account.id) ?? null
      const sb=scores.get(b.account.id) ?? null
      if((sa===null)!==(sb===null))return sa===null?1:-1
      if(sa!==null && sb!==null && Math.abs(sa-sb)>1e-12)return sb-sa
    }
    return currentOrder(a,b)
  })
  // An open conversation stays on its account while under reserve (or in reserve when fullQuota is on and no account is under reserve), avoiding history re-reads when neighbours shift.
  if(scores && stayOnPreferred && preferredId){
    const hasUnderReserve=eligible.some(item=>item.tier==='under_reserve')
    const stayIndex=eligible.findIndex(item=>item.account.id===preferredId && (item.tier==='under_reserve' || (fullQuota && !hasUnderReserve && item.tier==='reserve')) && accountSupportsModel(item.account,model))
    if(stayIndex>0)eligible.unshift(eligible.splice(stayIndex,1)[0])
  }else if(scores && preferredId && eligible.length>1 && (eligible[0].tier==='under_reserve' || eligible[0].tier==='reserve') && eligible[0].account.id!==preferredId){
    const prefIndex=eligible.findIndex(item=>item.account.id===preferredId && item.tier===eligible[0].tier)
    if(prefIndex>0){
      const bestScore=scores.get(eligible[0].account.id) ?? null
      const prefScore=scores.get(preferredId) ?? null
      if(bestScore!==null && prefScore!==null && prefScore+1e-12>=bestScore*PREFERRED_SCORE_FLOOR){
        eligible.unshift(eligible.splice(prefIndex,1)[0])
      }
    }
  }
  const best=eligible[0]
  return {
    account:best.account,
    tier:best.tier,
    quota:best.quota,
    inReserve:best.inReserve,
    earliestResetMs:best.earliestResetMs,
    reserveWindow:best.reserveWindow,
    primaryWindow:best.primaryWindow,
    candidates:eligible
  }
}

export function providerReserveStatus(
  accounts:readonly Account[],
  provider:AutoRoutedProvider,
  model:string,
  options?:{now?:number;excludeIds?:ReadonlySet<string>;preferredId?:string|null;active?:ReadonlyMap<string,number>;stayOnPreferred?:boolean;fullQuota?:boolean}
):ProviderReserveStatus {
  const now=options?.now ?? Date.now()
  const exclude=options?.excludeIds
  const preferredId=options?.preferredId ?? null
  const fullQuota=options?.fullQuota===true
  const available=routeProviderAccount(accounts,provider,model,{now,excludeIds:exclude,preferredId,includeBlocked:false,allowReserve:fullQuota,allowOverage:false,fullQuota,active:options?.active,stayOnPreferred:options?.stayOnPreferred})
  const pool=accounts.filter(account=>providerOf(account)===provider && account.loggedIn && !account.loginPending && !exclude?.has(account.id) && accountSupportsModel(account,model))
  if(available || !pool.length){
    return {available,allConstrained:false,nextResetAtMs:null,refreshAccountIds:[]}
  }
  const ranked=pool.map(account=>({
    account,
    state:accountReserveState(account,model,now),
    unblockAtMs:accountUnblockAtMs(account,model,now,fullQuota)
  })).sort((a,b)=>(a.unblockAtMs ?? Infinity)-(b.unblockAtMs ?? Infinity))
  const validResets=ranked.map(entry=>entry.unblockAtMs).filter((t):t is number=>t!==null && t>now)
  const preferred=ranked.find(entry=>entry.account.id===preferredId)
  const reserveWindow=preferred?.state.reserveWindow ?? ranked.find(entry=>entry.state.reserveWindow)?.state.reserveWindow
  return {
    available:undefined,
    allConstrained:true,
    nextResetAtMs:validResets.length?Math.min(...validResets):null,
    refreshAccountIds:ranked.map(entry=>entry.account.id),
    reserveWindow
  }
}

/** A window reopened since this reading was taken. */
export function quotaResetPassed(usage:Account['usage'],now=Date.now()):boolean {
  if(!usage)return false
  const times=[usage.fiveHour?.resetsAt,usage.sevenDay?.resetsAt,...(usage.scoped?.map(window=>window.resetsAt) ?? []),usage.resetsAt]
  return times.some(time=>validTime(time) && time*1000<=now && time*1000>usage.updatedAt)
}

/** Before a prompt leaves: from this account, from another one, or once quota reopens. */
export type SendPlan={action:'send'}|{action:'switch';account:Account}|{action:'wait';reason:'limit'|'reserve';window?:AccountReserveWindow;dueAt:number|null}
/**
 * The one decision every engine and every check uses. A manual account is never moved nor held back.
 * `accounts` and `active` are only called when the answer needs them: counting active conversations reads them all.
 */
export function planSend(
  accounts:()=>readonly Account[],
  account:Account,
  model:string,
  routing:AccountRouting|undefined,
  prefs:{autoSwitch?:boolean;fullQuotaUntil?:unknown},
  options?:{active?:()=>ReadonlyMap<string,number>|undefined;stayOnPreferred?:boolean;now?:number}
):SendPlan {
  const provider=providerOf(account),now=options?.now ?? Date.now()
  if(!supportsAutoRouting(provider) || routing==='manual' || (routing!=='auto' && !prefs.autoSwitch))return {action:'send'}
  const fullQuota=isFullQuotaActive(prefs,now),state=accountReserveState(account,model,now),{tier}=state
  if(routing!=='auto' && tier!=='reserve' && tier!=='blocked' && !(fullQuota && tier==='overage'))return {action:'send'}
  const pool=providerReserveStatus(accounts(),provider,model,{now,preferredId:account.id,active:options?.active?.(),stayOnPreferred:options?.stayOnPreferred,fullQuota})
  if(pool.available)return pool.available.account.id===account.id?{action:'send'}:{action:'switch',account:pool.available.account}
  // Paid extra usage already under way is only held back under Use full quota.
  if(!pool.allConstrained || (!fullQuota && tier==='overage'))return {action:'send'}
  return {action:'wait',reason:fullQuota?'limit':'reserve',window:pool.reserveWindow ?? state.reserveWindow,dueAt:pool.nextResetAtMs ?? state.earliestResetMs}
}
