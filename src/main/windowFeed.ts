import {catalogChanges} from '../shared/catalogChanges'
import type {RelaisEvent,SessionSummary} from '../shared/types'

/**
 * What each window is sent. Every engine event used to go whole to every window, the list of all conversations and
 * the text of every reply being written included, and be copied twice on its way to a page that ignored most of it.
 */
export class WindowFeed<W extends object> {
  private readonly lists=new WeakMap<W,readonly SessionSummary[]>()
  private readonly loaded=new WeakMap<W,ReadonlySet<string>>()

  /** The window (re)starts with this list and says nothing yet of the conversations it holds. */
  booted(window:W,list:readonly SessionSummary[]):void {this.lists.set(window,list);this.loaded.delete(window)}
  /** The window no longer trusts its list: the next one is sent whole. */
  forgetList(window:W):void {this.lists.delete(window)}
  /** The conversations whose messages this window holds. */
  holds(window:W,ids:readonly string[]):void {this.loaded.set(window,new Set(ids))}

  /** The event as this window needs it: as it is, reduced, or not at all. */
  event(window:W,event:RelaisEvent):RelaisEvent|undefined {
    if(event.type==='catalog') {
      const before=this.lists.get(window),changes=before && catalogChanges(before,event.sessions)
      this.lists.set(window,event.sessions)
      return changes?{type:'catalog-changes',...changes,cursor:event.cursor}:event
    }
    if(event.type!=='session' || (event.event.type!=='draft' && event.event.type!=='items'))return event
    const loaded=this.loaded.get(window)
    if(!loaded || loaded.has(event.sessionId))return event
    if(event.event.type==='draft')return undefined
    // The sidebar marks a conversation where an error appeared.
    const patches=event.event.patches.filter(patch=>patch.kind==='notice' && patch.tone==='error')
    return patches.length?{...event,event:{type:'items',patches}}:undefined
  }
}
