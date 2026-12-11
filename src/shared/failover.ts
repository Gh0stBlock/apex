import {providerOf,usageLimited,type Account} from './types'

/** Cached limits or a real failed request must account for every connected Claude profile. */
export function claudePoolExhausted(accounts:Account[],failed:ReadonlySet<string>):boolean {
  const claude=accounts.filter(account=>providerOf(account)==='claude' && account.loggedIn)
  return !!claude.length && claude.every(account=>failed.has(account.id) || usageLimited(account.usage))
}
export function codexFallbackAccount(accounts:Account[],preferredId?:string):Account | undefined {
  const available=accounts.filter(account=>providerOf(account)==='codex' && account.loggedIn && !usageLimited(account.usage) && !!account.models?.length)
  const preferred=available.find(account=>account.id===preferredId)
  return preferred ?? available.sort((a,b)=>(a.usage?.windows?.[0]?.utilization ?? 0)-(b.usage?.windows?.[0]?.utilization ?? 0))[0]
}
