import {applyPatches,buildIndex} from './transcript'
import type {Item,ItemPatch} from './types'

/** Native order is authoritative. A previously observed tail is newer evidence than a lagging read,
 * even after completion. Never bring back a prefix outside the native history window. */
export function mergeTimelineTail(native:readonly Item[],known:readonly Item[],committed:ReadonlySet<string>,allowEmpty=true):Item[] {
  const items=native.slice(),index=buildIndex(items),nativeIds=new Set(index.keys())
  for(const item of known){
    const at=index.get(item.id);if(at===undefined)continue
    const current=items[at]
    if(item.kind==='text' && current.kind==='text' && current.phase!=='final' && (item.phase==='final' || item.text.length>current.text.length))applyPatches(items,index,[item])
    else if(item.kind==='tool' && current.kind==='tool' && item.done && !current.done)applyPatches(items,index,[item])
  }
  const anchor=known.findLastIndex(item=>nativeIds.has(item.id)),tail=anchor>=0?known.slice(anchor+1):!native.length && allowEmpty?known:[]
  for(const item of tail)if(!index.has(item.id) && !committed.has(item.id))applyPatches(items,index,[item as unknown as ItemPatch])
  return items
}

/** Pending sends have their own human chronology. Do not sort tools or responses by completion time. */
export function insertPendingUsers(items:readonly Item[],pending:readonly Extract<Item,{kind:'user'}>[],committed:ReadonlySet<string>):Item[] {
  const result=items.slice(),ids=new Set(items.map(item=>item.id))
  for(const item of [...pending].sort((a,b)=>(a.timestamp ?? 0)-(b.timestamp ?? 0))){
    if(ids.has(item.id) || committed.has(item.id))continue
    const before=item.timestamp===undefined?-1:result.findIndex(native=>native.kind==='user' && native.timestamp!==undefined && native.timestamp>item.timestamp!)
    if(before<0)result.push(item);else result.splice(before,0,item)
    ids.add(item.id)
  }
  return result
}
