import type {Account,ResetCredit,ResetCredits} from './types'

/**
 * Codex's `rateLimitResetCredits`. Undefined when the payload has no such field (a sparse
 * `account/rateLimits/updated` keeps the last known credits), null when the provider reports none.
 */
export function resetCreditsFrom(result:unknown,now=Date.now()):ResetCredits|null|undefined {
  if(!result || typeof result!=='object' || !Object.hasOwn(result,'rateLimitResetCredits'))return undefined
  const summary=(result as {rateLimitResetCredits?:any}).rateLimitResetCredits
  const available=Number(summary?.availableCount)
  if(!Number.isSafeInteger(available) || available<0)return null
  const credits=Array.isArray(summary.credits)?summary.credits.flatMap((credit:any):ResetCredit[]=>{
    if(!credit || typeof credit.id!=='string' || !credit.id || (credit.status!==undefined && credit.status!=='available'))return []
    const grantedAt=Number(credit.grantedAt),expiresAt=Number(credit.expiresAt)
    return [{id:credit.id,grantedAt:Number.isFinite(grantedAt)?grantedAt:0,
      ...(Number.isFinite(expiresAt) && expiresAt>0?{expiresAt}:{}),
      ...(typeof credit.title==='string' && credit.title.trim()?{title:credit.title.trim()}:{}),
      ...(typeof credit.description==='string' && credit.description.trim()?{description:credit.description.trim()}:{})}]
  }):undefined
  return {available,...(credits?{credits}:{}),updatedAt:now}
}

/** Credits not yet expired, soonest expiry first; `count` also drops the expired ones the provider still counted. */
export function usableResetCredits(account:Pick<Account,'resetCredits'|'loggedIn'>|undefined,now=Date.now()):{count:number;credits:ResetCredit[]} {
  const summary=account?.loggedIn===false?undefined:account?.resetCredits
  if(!summary || (summary.validUntil!==undefined && now>=summary.validUntil))return {count:0,credits:[]}
  const expired=(credit:ResetCredit)=>!!credit.expiresAt && credit.expiresAt*1000<=now
  const credits=(summary.credits ?? []).filter(credit=>!expired(credit)).sort((a,b)=>(a.expiresAt ?? Infinity)-(b.expiresAt ?? Infinity))
  const count=Math.max(credits.length,summary.available-(summary.credits ?? []).filter(expired).length)
  return {count:Math.max(0,count),credits}
}
