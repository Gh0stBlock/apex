import {coordinationTree} from '../shared/coordination'
import type {SessionRecord,Store} from './store'
import type {SessionSummary} from '../shared/types'

/** Structural equality of JSON-like summary values. */
export function sameSummaryValue(a:unknown,b:unknown):boolean {
  if(a===b)return true
  if(typeof a!=='object' || typeof b!=='object' || a===null || b===null || Array.isArray(a)!==Array.isArray(b))return false
  if(Array.isArray(a)) {
    const other=b as unknown[]
    return a.length===other.length && a.every((value,index)=>sameSummaryValue(value,other[index]))
  }
  const left=a as Record<string,unknown>,right=b as Record<string,unknown>
  const keys=Object.keys(left)
  if(keys.length!==Object.keys(right).length)return false
  for(const key of keys)if(!Object.hasOwn(right,key) || !sameSummaryValue(left[key],right[key]))return false
  return true
}

export interface SummaryListSource {
  /** The whole list, computed from scratch and in order, with the group links it was built with. */
  build():{list:SessionSummary[];links?:ReadonlyMap<string,string>}
  /** One conversation's summary, computed from scratch with those links. */
  one(id:string,links?:ReadonlyMap<string,string>):SessionSummary|undefined
  records():Readonly<Record<string,SessionRecord>>
  /**
   * Everything outside a conversation's own record and engine that summaries are built from. Any difference rebuilds
   * the whole list. Absent: always rebuilt.
   */
  inputs?():readonly unknown[]
  /** Conversations an engine or the quota manager holds state for: always read again. */
  live?():Iterable<string>
}

/**
 * SummaryListSource.inputs for Apex: every value a summary reads outside its own record and its engine's runtime. A new
 * one that summary() reads belongs here.
 */
export function summaryInputs(store:Pick<Store,'state'>,sources:readonly ({version:number}|null|undefined)[]):readonly unknown[] {
  const {prefs,accounts}=store.state
  return [...sources.map(source=>source?.version),prefs,prefs.defaultAccountId,
    // Not the whole account: its usage is refreshed all the time and no summary shows it.
    ...accounts.flatMap(account=>[account.id,account.provider,account.accountUuid,account.loggedIn,account.defaultModel,account.defaultEffort,account.models])]
}

/** Record fields that decide which conversations are listed, or how they are grouped. */
const LIST_FIELDS=['deleted','provider','createdInRelais','accountId','claudeSessionId','threadId','nativeSegments','coordinatorId','coordinatorDismissed','coordinatorDetached','coordinatedPullRequests','coordinatedAt'] as const satisfies readonly (keyof SessionRecord)[]

interface Base {
  list:SessionSummary[]
  byId:Map<string,SessionSummary>
  links?:ReadonlyMap<string,string>
  /** Undefined: only a full build is exact next time. */
  inputs?:readonly unknown[]
  ids:string[]
  records:SessionRecord[]
  live:Set<string>
  /** Live ids no list shows, such as the native id behind a conversation. */
  unlisted:Set<string>
}

const sameItems=(a:readonly unknown[],b:readonly unknown[]):boolean=>a.length===b.length && a.every((value,index)=>value===b[index])

/**
 * The conversation list, kept up to date by recomputing only the conversations that can have changed: with thousands
 * of conversations and a few dozen at work, computing them all for each engine event was most of Apex's own CPU use.
 * A summary object is replaced only when its content changes, so callers can compare by identity.
 */
export class SummaryList {
  private base?:Base
  private cachedTree?:ReturnType<typeof coordinationTree<SessionSummary>>
  /** How often the whole list was computed, how many single summaries, and how many display trees: read by the tests. */
  readonly work={builds:0,summaries:0,trees:0}
  constructor(private source:SummaryListSource) {}

  /** The next read computes every summary again. */
  reset():void {if(this.base)this.base.inputs=undefined;this.cachedTree=undefined}

  /** One display tree per built or changed list; pass alreadyRead=true when the caller just refreshed via read(). */
  coordinationTree(alreadyRead=false):ReturnType<typeof coordinationTree<SessionSummary>> {
    const list=alreadyRead && this.base?this.base.list:this.read().list
    if(!this.cachedTree){this.work.trees++;this.cachedTree=coordinationTree(list)}
    return this.cachedTree
  }

  /** Valid until the next call. */
  read():{list:SessionSummary[];byId:ReadonlyMap<string,SessionSummary>} {
    return this.patch() ?? this.build()
  }

  private build():Base {
    this.work.builds++
    this.cachedTree=undefined
    const known=this.base?.byId,byId=new Map<string,SessionSummary>()
    const {list:computed,links}=this.source.build()
    const list=computed.map(summary=>{
      const previous=known?.get(summary.id),kept=previous && sameSummaryValue(previous,summary)?previous:summary
      if(!byId.has(summary.id))byId.set(summary.id,kept)
      return kept
    })
    // Read after the build, which can load a source for the first time.
    const inputs=this.source.inputs?.(),records=this.source.records(),live=new Set(this.source.live?.() ?? [])
    // Two engines listing the same conversation: only a full build knows which one comes first.
    const unique=byId.size===list.length
    return this.base={list,byId,links,inputs:unique?inputs:undefined,ids:Object.keys(records),records:Object.values(records),live,unlisted:new Set([...live].filter(id=>!byId.has(id)))}
  }

  /** The kept list with the changed conversations replaced, or undefined when only a full build is exact. */
  private patch():Base|undefined {
    const base=this.base,inputs=base?.inputs && this.source.inputs?.()
    if(!base?.inputs || !inputs || !sameItems(inputs,base.inputs))return undefined
    const all=this.source.records(),records=Object.values(all),live=new Set(this.source.live?.() ?? []),stale=new Set([...base.live,...live])
    if(records.length!==base.records.length)return undefined
    let ids:string[]|undefined
    for(let index=0;index<records.length;index++) {
      const before=base.records[index],after=records[index]
      if(before===after)continue
      ids ??= Object.keys(all)
      if(ids[index]!==base.ids[index] || LIST_FIELDS.some(field=>before[field]!==after[field]))return undefined
      stale.add(ids[index])
    }
    for(const id of stale) {
      const before=base.byId.get(id)
      this.work.summaries++
      const after=this.source.one(id,base.links)
      if(!before) {
        if(after && !base.unlisted.has(id))return undefined
        continue
      }
      if(!after)return undefined
      if(sameSummaryValue(before,after))continue
      if(!this.replace(base,before,after))return undefined
    }
    base.records=records;base.live=live
    return base
  }

  /** False when another conversation has the same date: their order then depends on the engines. */
  private replace(base:Base,before:SessionSummary,after:SessionSummary):boolean {
    const {list,byId}=base,from=list.indexOf(before)
    if(from<0)return false
    this.cachedTree=undefined
    byId.set(after.id,after)
    if(before.lastActivityAt===after.lastActivityAt){list[from]=after;return true}
    list.splice(from,1)
    let low=0,high=list.length
    while(low<high){const middle=(low+high)>>1;if(list[middle].lastActivityAt>after.lastActivityAt)low=middle+1;else high=middle}
    if(low<list.length && list[low].lastActivityAt===after.lastActivityAt)return false
    list.splice(low,0,after)
    return true
  }
}
