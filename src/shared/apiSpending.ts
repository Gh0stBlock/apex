import {apiPrice,estimateApiCost} from './apiCost'
import type {Account} from './types'
import type {TokenUsage} from './tokenUsage'

export interface SpendEntry {accountId:string;at:number;amountUsd:number;unpricedTokens:number;partial:boolean}
export interface SpendBucket {amountUsd:number;unpricedTokens:number;partial:boolean;updatedAt:number}
export interface ApiSpendingState {version:1;accounts:Record<string,Record<string,SpendBucket>>}
export interface SpendSession {accountId?:string;provider?:string;createdAt?:number;lastActivityAt?:number;forkOf?:string;nativeSegments?:{provider:string;accountId:string}[];tokenUsageByPrompt?:Record<string,TokenUsage>;apiSpendByPrompt?:Record<string,SpendEntry>}
export const emptyApiSpending=():ApiSpendingState=>({version:1,accounts:{}})

/** Calendar week on the Mac, Monday through Sunday. Local date arithmetic handles DST. */
export function spendingWeek(at=Date.now()):string {
  const d=new Date(at);d.setHours(0,0,0,0);d.setDate(d.getDate()-(d.getDay()+6)%7)
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`
}
export function weekStartTime(week:string):number {const [y,m,d]=week.split('-').map(Number);return new Date(y,m-1,d).getTime()}
const validAmount=(v:unknown):v is number=>typeof v==='number' && Number.isFinite(v) && v>=0 && v<=1e12
export function savedApiSpending(value:unknown):ApiSpendingState|undefined {
  const v=value as ApiSpendingState
  if(v?.version!==1 || !v.accounts || typeof v.accounts!=='object' || Array.isArray(v.accounts))return undefined
  const out=emptyApiSpending()
  for(const [id,weeks] of Object.entries(v.accounts).slice(0,256)) {
    if(!/^(?:ab|gr)-[a-f\d-]{36}$/.test(id) || !weeks || typeof weeks!=='object' || Array.isArray(weeks))continue
    for(const [week,b] of Object.entries(weeks).sort(([a],[b])=>b.localeCompare(a)).slice(0,16)) {
      if(!/^\d{4}-\d{2}-\d{2}$/.test(week) || spendingWeek(weekStartTime(week))!==week || !validAmount(b?.amountUsd) || !Number.isSafeInteger(b?.unpricedTokens) || b.unpricedTokens<0 || !Number.isFinite(b?.updatedAt))continue
      ;(out.accounts[id]??={})[week]={amountUsd:b.amountUsd,unpricedTokens:b.unpricedTokens,partial:b.partial===true,updatedAt:b.updatedAt}
    }
  }
  return out
}

/** Price only identified API-key model counters, never a native subscription's tokens. */
export function apiSpendEntry(accountId:string,at:number,usage:TokenUsage,model?:string,pricingProvider:'abliteration'|'xai'='abliteration'):SpendEntry {
  const quote=estimateApiCost(usage,apiPrice(model ?? '')?.provider===pricingProvider?model:undefined)
  const api=quote.models.filter(m=>m.price.provider===pricingProvider)
  const total=Number.isSafeInteger(usage.total) && usage.total>=0?usage.total:0
  const unpricedTokens=quote.invalid?total:quote.unpricedTokens+quote.models.filter(m=>m.price.provider!==pricingProvider).reduce((sum,m)=>sum+m.tokens.total,0)
  const amountUsd=quote.invalid?0:api.reduce((sum,m)=>sum+Object.values(m.parts).reduce((subtotal,part)=>subtotal+part.min,0),0)
  return {accountId,at,amountUsd,unpricedTokens,partial:quote.invalid===true || unpricedTokens>0 || usage.partial===true || quote.partial}
}

/** Replace one prompt's contribution, so partial/final updates cannot be double billed. */
export function replaceApiSpend(state:ApiSpendingState,before:SpendEntry|undefined,after:SpendEntry):void {
  for(const [entry,sign] of [[before,-1],[after,1]] as const) {
    if(!entry)continue
    const week=spendingWeek(entry.at),weeks=state.accounts[entry.accountId]??={},bucket=weeks[week]??={amountUsd:0,unpricedTokens:0,partial:false,updatedAt:entry.at}
    bucket.amountUsd=Math.max(0,bucket.amountUsd+sign*entry.amountUsd)
    bucket.unpricedTokens=Math.max(0,bucket.unpricedTokens+sign*entry.unpricedTokens)
    if(sign===1)bucket.partial ||= entry.partial
    bucket.updatedAt=Math.max(bucket.updatedAt,entry.at)
    for(const key of Object.keys(weeks).sort().slice(0,-16))delete weeks[key]
  }
}

/** One-time conservative backfill from existing numeric counters, not prompts/transcripts. */
export function initialApiSpending(accounts:Account[],sessions:Record<string,SpendSession>,now=Date.now()):ApiSpendingState {
  const state=emptyApiSpending(),apiAccounts=accounts.filter(a=>a.provider==='abliteration'),week=spendingWeek(now),start=weekStartTime(week),seen=new Set<string>()
  for(const session of Object.values(sessions)) {
    const apiRows=Object.entries(session.tokenUsageByPrompt ?? {}).filter(([,u])=>Object.keys(u.byModel ?? {}).some(id=>id.toLowerCase().startsWith('abliterated-')))
    if(!apiRows.length)continue
    const account=apiAccounts.find(a=>a.id===session.accountId)
    if(!account)continue
    if(apiAccounts.length!==1 || !session.createdAt || session.createdAt<start || session.createdAt>now || session.forkOf || session.nativeSegments?.some(segment=>segment.provider==='abliteration' && segment.accountId!==account.id)) {
      const weeks=state.accounts[account.id]??={};weeks[week]??={amountUsd:0,unpricedTokens:0,partial:true,updatedAt:now};weeks[week].partial=true;continue
    }
    session.apiSpendByPrompt??={}
    for(const [promptId,usage] of apiRows) {
      const key=`${account.id}:${promptId}`
      if(seen.has(key))continue
      seen.add(key)
      const entry=apiSpendEntry(account.id,session.createdAt,usage)
      if(Object.keys(session.tokenUsageByPrompt ?? {}).length>=512)entry.partial=true
      session.apiSpendByPrompt[promptId]=entry;replaceApiSpend(state,undefined,entry)
    }
  }
  return state
}

export function weeklyApiSpending(state:ApiSpendingState|undefined,accountId:string,now=Date.now()):NonNullable<Account['apiSpending']> {
  const week=spendingWeek(now),b=state?.accounts[accountId]?.[week]
  return {weekStart:week,amountUsd:b?.amountUsd ?? 0,unpricedTokens:b?.unpricedTokens ?? 0,partial:b?.partial ?? false,updatedAt:b?.updatedAt,estimated:true}
}
