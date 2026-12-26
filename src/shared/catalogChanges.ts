import type {SessionSummary} from './types'

/**
 * What changed in the conversation list since the one a window already has. `at` is the place of the conversation in
 * the new list; the others keep their order.
 */
export interface CatalogChanges {
  upsert:{at:number;summary:SessionSummary}[]
  remove:string[]
  /** Length of the new list. */
  total:number
}

/** Undefined when the whole list has to be sent: most of it changed, or the unchanged conversations moved. */
export function catalogChanges(before:readonly SessionSummary[],after:readonly SessionSummary[]):CatalogChanges|undefined {
  let start=0,endBefore=before.length,endAfter=after.length
  while(start<endBefore && start<endAfter && before[start]===after[start])start++
  while(endBefore>start && endAfter>start && before[endBefore-1]===after[endAfter-1]){endBefore--;endAfter--}
  const known=new Set(before.slice(start,endBefore)),kept=new Set<string>(),upsert:CatalogChanges['upsert']=[]
  const settled:SessionSummary[]=[]
  for(let index=start;index<endAfter;index++) {
    const summary=after[index]
    if(known.has(summary)){settled.push(summary);kept.add(summary.id)}
    else upsert.push({at:index,summary})
  }
  if(upsert.length>64 && upsert.length>after.length/4)return undefined
  const changed=new Set(upsert.map(item=>item.summary.id)),remove:string[]=[]
  let next=0
  for(let index=start;index<endBefore;index++) {
    const summary=before[index]
    if(kept.has(summary.id)){if(settled[next++]!==summary)return undefined}
    else if(!changed.has(summary.id))remove.push(summary.id)
  }
  return {upsert,remove,total:after.length}
}

/** The new list, or undefined when these changes do not belong to this list. */
export function applyCatalogChanges(list:readonly SessionSummary[],{upsert,remove,total}:CatalogChanges):SessionSummary[]|undefined {
  const replaced=new Set([...remove,...upsert.map(item=>item.summary.id)]),next:SessionSummary[]=[]
  let position=0
  for(const summary of list) {
    if(replaced.has(summary.id))continue
    while(position<upsert.length && upsert[position].at===next.length)next.push(upsert[position++].summary)
    next.push(summary)
  }
  while(position<upsert.length && upsert[position].at===next.length)next.push(upsert[position++].summary)
  return position===upsert.length && next.length===total?next:undefined
}
