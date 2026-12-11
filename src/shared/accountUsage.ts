import {providerOf,type Account,type ScopedUsageWindow,type UsageWindow} from './types'

interface AccountUsageWindow extends UsageWindow {key:string;label:string}
const reported=(value:UsageWindow|undefined):value is UsageWindow=>!!value && Number.isFinite(value.utilization) && value.utilization>=0 && Number.isFinite(value.resetsAt) && value.resetsAt>0

/** Display provider-observed windows, not plan/price guesses or zero-valued missing sessions. */
export function accountUsageWindows(account:Pick<Account,'provider'|'usage'>,now=Date.now()):AccountUsageWindow[] {
  const usage=account.usage
  if(!usage)return []
  if(providerOf(account)==='codex')return (usage.windows ?? []).flatMap((window,index)=>reported(window)?[{...window,key:`window-${index}`}]:[])
  const out:AccountUsageWindow[]=[]
  if(reported(usage.fiveHour) && usage.fiveHour.resetsAt*1000>now)out.push({...usage.fiveHour,key:'five-hour',label:'5 heures'})
  if(reported(usage.sevenDay) && (providerOf(account)!=='antigravity' || usage.sevenDay.resetsAt*1000>now))out.push({...usage.sevenDay,key:'seven-day',label:'7 jours'})
  return out
}
export function primaryAccountUsage(account:Pick<Account,'provider'|'usage'>,now=Date.now()):AccountUsageWindow|undefined {return accountUsageWindows(account,now)[0]}
/** The closest actually reported cap, so a missing session is not ranked as an empty weekly budget. */
export function accountUsagePressure(account:Pick<Account,'provider'|'usage'>,now=Date.now()):number {return Math.max(0,...accountUsageWindows(account,now).filter(window=>window.resetsAt*1000>now).map(window=>window.utilization))}
/** Per-model weekly limits (Fable), kept apart: they only bind that model, not the account's other work. */
export function accountScopedWindows(account:Pick<Account,'usage'>,now=Date.now()):ScopedUsageWindow[] {
  return (account.usage?.scoped ?? []).filter(reported).map(window=>window.resetsAt*1000<=now?{...window,utilization:0}:window)
}
