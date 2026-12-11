// Streamed drafts, shared by the three engines. A reply streams one token at a time and each draft event carries the
// whole text so far: it is structured-cloned to every window and re-parsed as markdown there. Coalescing per
// conversation keeps the cost linear in time rather than quadratic in reply length.

import type {SessionEvent} from '../shared/types'

export const DRAFT_THROTTLE_MS=60
export type DraftEvent=Extract<SessionEvent,{type:'draft'}>

/**
 * At most one draft event per conversation and interval, always the latest one. The first update after a quiet
 * period is sent at the end of the interval; intermediate updates are dropped, never reordered.
 * Engines call `flush` before any other event of the conversation (items, permission, status, turn end), so the
 * events sent are a subsequence of the unthrottled stream and the last draft still precedes the commit replacing it.
 */
export class DraftThrottle {
  private pending=new Map<string,{draft:DraftEvent;timer:NodeJS.Timeout}>()
  constructor(private send:(id:string,draft:DraftEvent)=>void,private ms=DRAFT_THROTTLE_MS) {}
  schedule(id:string,draft:DraftEvent):void {
    const queued=this.pending.get(id)
    if(queued){queued.draft=draft;return}
    this.pending.set(id,{draft,timer:setTimeout(()=>this.flush(id),this.ms)})
  }
  /** Sends the pending draft now, if there is one. */
  flush(id:string):void {
    const queued=this.pending.get(id)
    if(!queued)return
    clearTimeout(queued.timer);this.pending.delete(id)
    this.send(id,queued.draft)
  }
  /** Replaces any pending draft with this one, sent now. */
  now(id:string,draft:DraftEvent):void {
    const queued=this.pending.get(id)
    if(queued){clearTimeout(queued.timer);this.pending.delete(id)}
    this.send(id,draft)
  }
  has(id:string):boolean {return this.pending.has(id)}
}
