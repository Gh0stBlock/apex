// Claude limit resets (a Fable reset, a full reset...). Anthropic hands their status only to its own apps:
// claude.ai and the interactive Claude Code terminal. When that terminal checks (at its startup, while a
// launch announcement offers it), it saves in the account's own config file whether an unused reset is
// left and until when this answer holds (`unusedLimitResetStatusCache`). Apex only reads that file: no
// sign-in token, no private endpoint, and it never starts the terminal itself (each startup would spend
// one of the announcement's few impressions). Spending a reset stays in Claude.

import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import type {ResetCredits} from '../shared/types'

const DAY=86400000
/** The terminal keeps an answer at most three days; a shorter one ends with the last reset's expiry. */
const ANSWER_SPAN=3*DAY

export function claudeConfigFile(configDir:string|null,cliConfig:string):string {return configDir?join(configDir,'.claude.json'):cliConfig}
function readConfig(file:string):any {try{return JSON.parse(readFileSync(file,'utf8'))}catch{return undefined}}

/**
 * The saved answer for this config's own account. Undefined when there is none, it belongs to another
 * account or it lapsed (unknown, so nothing is shown); null when the terminal found none left.
 */
export function claudeResetCredits(config:any,now=Date.now(),email?:string):ResetCredits|null|undefined {
  const cache=config?.unusedLimitResetStatusCache,account=config?.oauthAccount?.accountUuid,signedIn=config?.oauthAccount?.emailAddress
  if(!cache || typeof cache!=='object' || typeof account!=='string' || cache.accountUuid!==account)return undefined
  // Another account signed in to this config since: its answer is not this account's.
  if(email && typeof signedIn==='string' && signedIn.toLowerCase()!==email.toLowerCase())return undefined
  const checkedAt=Number(cache.checkedAt),validUntil=Number(cache.validUntil)
  if(!Number.isFinite(checkedAt) || !Number.isFinite(validUntil) || checkedAt>now || now>=validUntil)return undefined
  if(cache.holdsUnusedReset!==true)return null
  // Shorter than three days: the answer ends when the last reset expires.
  const expiresAt=validUntil<checkedAt+ANSWER_SPAN-60000?Math.floor(validUntil/1000):undefined
  return {available:1,countUnknown:true,updatedAt:checkedAt,validUntil,credits:[{id:'claude-limit-reset',grantedAt:Math.floor(checkedAt/1000),...(expiresAt?{expiresAt}:{})}]}
}
export function readClaudeResetCredits(file:string,email?:string,now=Date.now()):ResetCredits|null|undefined {return claudeResetCredits(readConfig(file),now,email)}
