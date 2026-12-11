export interface CloudTask {
  id:string
  accountId:string
  url:string
  state:'unknown'|'activity'|'reported'|'error'
  checkedAt?:number
  lastActivityAt?:number
  detail?:string
  report?:string
  error?:string
}
export interface CloudTaskSnapshot {tasks:CloudTask[];checkedAt?:number}
export interface CloudConversationOverview {conversationId:string;title:string;sessions:number;reports:number;unconfirmed:number;checkedAt?:number}

/** Explicit native IDs/official links only. A mention is a reference, never proof of execution. */
export function cloudSessionIds(text:string):string[] {
  const ids=new Set<string>()
  for(const match of text.matchAll(/\bcse_([A-Za-z0-9]{20,40})\b|https:\/\/claude\.ai\/code\/session_([A-Za-z0-9]{20,40})\b/g)) ids.add(`cse_${match[1] ?? match[2]}`)
  return [...ids].slice(-100)
}
export const cloudSessionUrl=(id:string):string=>`https://claude.ai/code/session_${id.slice(4)}`

/** RemoteTrigger returns a JSON header and a condensed, untrusted event log, not a live session status. */
export function cloudLogObservation(reply:any,id:string,checkedAt:number):Omit<CloudTask,'id'|'accountId'|'url'> {
  if(reply?.isError) throw new Error('Lecture cloud refusée.')
  let wrapper:any,header:any
  try {
    wrapper=JSON.parse((reply?.content ?? []).filter((part:any)=>part.type==='text').map((part:any)=>part.text).join('\n'))
    header=typeof wrapper.json==='string'?JSON.parse(wrapper.json):wrapper.json
  }catch {throw new Error('Réponse cloud illisible.')}
  if(wrapper.status!==200 || header?.session_id!==id || typeof wrapper.summary!=='string') throw new Error(`Lecture cloud non confirmée${typeof wrapper.status==='number'?` (HTTP ${wrapper.status})`:''}.`)
  const entries=[...wrapper.summary.matchAll(/^\[([^\]]+)\] ([^:]+): (.*)$/gm)].map(match=>({at:Date.parse(match[1]),role:match[2],text:match[3]})).filter(entry=>Number.isFinite(entry.at))
  const latest=entries.at(-1)
  // Do not mistake markers quoted in the launch prompt/tool output for an assistant's final report.
  const report=entries.findLast(entry=>entry.role==='assistant' && /^RAPPORT FINAL\b/.test(entry.text.trim()))
  const workAfter=(entry:typeof report)=>!!entry && entries.slice(entries.indexOf(entry)+1).some(next=>next.role==='user' || next.role==='assistant' || next.role.startsWith('tool_use'))
  const newerWork=workAfter(report)
  const terminalError=entries.findLast(entry=>entry.role==='result' && /\bis_error=true\b/.test(entry.text))
  const currentError=terminalError && !workAfter(terminalError)
  const detailEntry=entries.findLast(entry=>entry.role==='assistant' && entry.text!=='[thinking]') ?? latest
  const clean=(value:string,limit:number)=>value.replace(/\u2014/g,'-').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g,' ').slice(0,limit)
  return {state:currentError?'error':report && !newerWork?'reported':latest?'activity':'unknown',checkedAt,lastActivityAt:latest?.at,
    detail:detailEntry?clean(detailEntry.text,500):undefined,report:report?clean(report.text,6000):undefined}
}
