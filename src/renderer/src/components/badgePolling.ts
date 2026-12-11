import {useEffect,useRef} from 'react'

export type PolledResult<T>={ok:true;value:T}|{ok:false}
interface Watcher<T> {id:string;visible:boolean;listener:(result:PolledResult<T>)=>void}

const MAX_BATCH=200
/** New activity on a visible row refreshes it after this delay, coalesced with the other rows. */
export const ACTIVITY_REFRESH_MS=1000
/** Minimum interval between focus/visibility-triggered refreshes to prevent alt-tab thundering herds. */
export const FOCUS_COOLDOWN_MS=15_000
/** Wait briefly for rapid sidebar scrolling to settle before firing IPC reads for newly exposed rows. */
export const SCROLL_SETTLE_MS=180

/**
 * One timer, one pair of window listeners and one IPC call per refresh for every visible row (and the
 * conversation header), instead of one of each per row. Rows still observe their own visibility.
 */
export function badgePoller<T>(periodMs:number,read:(ids:string[])=>Promise<[string,T|null][]>) {
  const watchers=new Set<Watcher<T>>(),due=new Set<string>()
  const lastFetchedAt=new Map<string,number>()
  const scrollRoots=new Map<Element,{count:number;lastScrollAt:number;onScroll:()=>void}>()
  let timer:number|undefined,flushTimer:number|undefined,flushAt=Infinity,inFlight=false,listening=false,lastFocusRefreshAt=-Infinity
  const visibleIds=()=>new Set([...watchers].filter(watcher=>watcher.visible).map(watcher=>watcher.id))
  const schedule=(delay:number)=>{
    const at=Date.now()+delay
    if(flushTimer!==undefined && flushAt<=at)return
    window.clearTimeout(flushTimer);flushAt=at
    flushTimer=window.setTimeout(()=>{flushTimer=undefined;flushAt=Infinity;void flush()},delay)
  }
  const request=(ids:Iterable<string>,delay=0)=>{for(const id of ids)due.add(id);if(due.size)schedule(delay)}
  // Timer refreshes run on schedule; focus/visibility refreshes enforce a minimum cooldown.
  const refreshAll=()=>{for(const id of visibleIds()){lastFetchedAt.delete(id);due.add(id)}void flush()}
  const refreshOnFocus=()=>{
    if(document.hidden)return
    const now=Date.now()
    if(now-lastFocusRefreshAt<FOCUS_COOLDOWN_MS)return
    lastFocusRefreshAt=now
    refreshAll()
  }
  const trackScrollRoot=(root:Element|null)=>{
    if(!root)return undefined
    let entry=scrollRoots.get(root)
    if(!entry){
      const state={count:0,lastScrollAt:0,onScroll:()=>{state.lastScrollAt=Date.now()}}
      root.addEventListener('scroll',state.onScroll,{passive:true})
      scrollRoots.set(root,state)
      entry=state
    }
    entry.count++
    return entry
  }
  const untrackScrollRoot=(root:Element|null)=>{
    if(!root)return
    const entry=scrollRoots.get(root)
    if(!entry)return
    if(--entry.count<=0){root.removeEventListener('scroll',entry.onScroll);scrollRoots.delete(root)}
  }
  async function flush():Promise<void> {
    if(inFlight)return
    if(document.hidden){due.clear();return}
    const visible=visibleIds(),ids=[...due].filter(id=>visible.has(id)).slice(0,MAX_BATCH)
    for(const id of [...due])if(!visible.has(id) || ids.includes(id))due.delete(id)
    if(!ids.length)return
    inFlight=true
    let results:Map<string,T|null>|undefined
    try {results=new Map(await read(ids))} catch {results=undefined} finally {inFlight=false}
    const now=Date.now()
    for(const id of ids) {
      const value=results?.get(id),result:PolledResult<T>=value?{ok:true,value}:{ok:false}
      if(value) lastFetchedAt.set(id,now)
      for(const watcher of [...watchers])if(watcher.id===id)watcher.listener(result)
    }
    if(due.size)schedule(0)
  }
  const sync=()=>{
    const anyVisible=[...watchers].some(watcher=>watcher.visible)
    if(anyVisible && timer===undefined)timer=window.setInterval(refreshAll,periodMs)
    if(!anyVisible && timer!==undefined){window.clearInterval(timer);timer=undefined}
    if(watchers.size && !listening){document.addEventListener('visibilitychange',refreshOnFocus);window.addEventListener('focus',refreshOnFocus);listening=true}
    if(!watchers.size && listening){document.removeEventListener('visibilitychange',refreshOnFocus);window.removeEventListener('focus',refreshOnFocus);listening=false}
  }
  return {
    /** Polls `id` while `element` is visible in its sidebar list (or the window). Returns the cleanup. */
    watch(element:Element,id:string,listener:(result:PolledResult<T>)=>void):()=>void {
      const watcher:Watcher<T>={id,visible:false,listener}
      watchers.add(watcher);sync()
      const root=element.closest('.session-list')
      const scrollState=trackScrollRoot(root)
      const observer=new IntersectionObserver(entries=>{
        const entry=entries[entries.length-1]
        if(!entry || !watchers.has(watcher))return
        const wasVisible=watcher.visible
        watcher.visible=entry.isIntersecting;sync()
        if(watcher.visible && !wasVisible) {
          const fetched=lastFetchedAt.get(id)
          const now=Date.now()
          // Skip redundant IPC reads when scrolling back over rows already fetched within the refresh TTL.
          if(fetched!==undefined && now-fetched<periodMs) return
          const scrolling=scrollState && scrollState.lastScrollAt>0 && now-scrollState.lastScrollAt<SCROLL_SETTLE_MS
          request([id],scrolling?SCROLL_SETTLE_MS:0)
        }
      },{root})
      observer.observe(element)
      return ()=>{observer.disconnect();untrackScrollRoot(root);watchers.delete(watcher);sync()}
    },
    /** New activity: refresh a visible row soon, without re-creating its observer. */
    touch(id:string):void {
      lastFetchedAt.delete(id)
      if([...watchers].some(watcher=>watcher.id===id && watcher.visible))request([id],ACTIVITY_REFRESH_MS)
    }
  }
}

/** Refreshes `id` when `activity` changes after mount; the row keeps its observer and the shared timer. */
export function useActivityRefresh(poller:{touch(id:string):void},id:string,activity:unknown):void {
  const seen=useRef({id,activity})
  useEffect(()=>{
    const previous=seen.current
    if(previous.id===id && Object.is(previous.activity,activity))return
    seen.current={id,activity}
    if(previous.id===id)poller.touch(id)
  },[poller,id,activity])
}
