// Status line and digest grouping (spec 5.8), built from the catalog, statuses and unread state.
import {speechTitle} from '../../../shared/jarvis/fold'
import type {SessionStatus,SessionSummary} from '../../../shared/types'

const WORDS=['Zéro','Une','Deux','Trois','Quatre','Cinq','Six','Sept','Huit','Neuf','Dix']
const count=(n:number):string=>n<=10?WORDS[n]:String(n)
function names(list:SessionSummary[]):string {
  const titles=list.slice(0,3).map(summary=>speechTitle(summary.title))
  return list.length>3?`${titles.join(', ')} et ${list.length-3} autres`:titles.join(', ')
}

export interface StatusGroups {waiting:SessionSummary[];done:SessionSummary[];running:SessionSummary[]}
export function statusGroups(sessions:SessionSummary[],statuses:Record<string,SessionStatus>,unread:Record<string,boolean>,errors:Record<string,boolean>={}):StatusGroups {
  const live=sessions.filter(summary=>!summary.archived)
  const status=(summary:SessionSummary):SessionStatus=>statuses[summary.id] ?? summary.status
  const byRecent=(a:SessionSummary,b:SessionSummary)=>b.lastActivityAt-a.lastActivityAt
  return {
    waiting:live.filter(summary=>status(summary)==='waiting').sort(byRecent),
    done:live.filter(summary=>status(summary)==='idle' && (unread[summary.id] ?? summary.unread)===true && !errors[summary.id]).sort(byRecent),
    running:live.filter(summary=>status(summary)==='running' || status(summary)==='starting').sort(byRecent)
  }
}

/** "Deux attendent : A, B. Trois terminées. Une en cours." or "Rien en cours." */
export function statusLine(groups:StatusGroups):string {
  const parts:string[]=[]
  if(groups.waiting.length)parts.push(`${count(groups.waiting.length)} ${groups.waiting.length>1?'attendent':'attend'} : ${names(groups.waiting)}.`)
  if(groups.done.length)parts.push(`${count(groups.done.length)} ${groups.done.length>1?'terminées':'terminée'}.`)
  if(groups.running.length)parts.push(`${count(groups.running.length)} en cours.`)
  return parts.join(' ') || 'Rien en cours.'
}
