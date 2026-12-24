import {applyPatches,buildIndex} from '../../shared/transcript'
import {maxTokens} from '../../shared/tokenUsage'
import {insertPendingUsers,mergeTimelineTail} from '../../shared/timeline'
import {DEFAULT_HISTORY_ITEMS,MAX_HISTORY_ITEMS,type ConversationOpenOptions,type HistoryState} from '../../shared/history'
import type {BackgroundWorkState,ConversationSnapshot,Item,ItemPatch,LimitInfo,PermissionRequest,SessionEvent,SessionStatus} from '../../shared/types'

export interface ConversationView {
  preparedMission?:string
  items:Item[];index:Map<string,number>;hiddenBefore:number;draft:string|null;thinking:boolean
  pending:PermissionRequest[];limit:LimitInfo|null;loaded:boolean;loadedAt:number;loading:boolean
  history:HistoryState;loadError?:string;actionError?:string;suggestion?:string
}
export interface BufferedSessionEvent {event:SessionEvent;sequence?:number}
export function emptyConversation(loaded=false):ConversationView {return {items:[],index:new Map(),hiddenBefore:0,draft:null,thinking:false,pending:[],limit:null,loaded,loadedAt:Date.now(),loading:false,history:{limit:DEFAULT_HISTORY_ITEMS,hasMore:false}}}
export function deferQueuedAcceptance(view:ConversationView,patches:ItemPatch[],committed:ReadonlySet<string>=new Set()):{patches:ItemPatch[];accepted:boolean} {
  const queued=new Set(view.items.flatMap(item=>item.kind==='user' && (item.delivery==='queued' || item.delivery==='unconfirmed')?[item.id]:[]))
  const accepted=patches.some(patch=>patch.delivery==='sent' && queued.has(patch.id))
  return {accepted,patches:accepted?patches.map(patch=>patch.delivery==='sent' && queued.has(patch.id) && !committed.has(patch.id)?{...patch,delivery:'queued'}:patch):patches}
}

export function applyConversationEvent(view:ConversationView,event:SessionEvent):ConversationView {
  const next={...view,loadedAt:Date.now()}
  switch(event.type) {
    case 'items': {
      if(event.patches.some(patch=>patch.kind==='user'))next.preparedMission=undefined
      if(event.clearDraft){next.draft=null;next.thinking=false}
      const items=view.items.slice(),index=new Map(view.index)
      applyPatches(items,index,event.patches)
      if(items.length>view.history.limit+200) {
        const removed=items.length-view.history.limit,tail=items.slice(removed),retained=new Set(tail.map(item=>item.id))
        const pending=items.slice(0,removed).filter(item=>item.kind==='user' && (item.delivery==='queued' || item.delivery==='unconfirmed') && !retained.has(item.id))
        next.items=insertPendingUsers(tail,pending as Extract<Item,{kind:'user'}>[],new Set());next.index=buildIndex(next.items);next.hiddenBefore+=removed-pending.length
        next.history={...view.history,hasMore:view.history.limit<MAX_HISTORY_ITEMS || !!view.history.cursor}
      }else {next.items=items;next.index=index}
      break
    }
    case 'draft':next.draft=event.text;next.thinking=event.thinking;break
    case 'permission':next.pending=[...view.pending.filter(request=>request.requestId!==event.request.requestId),event.request];break
    case 'permission-cleared':next.pending=view.pending.filter(request=>request.requestId!==event.requestId);break
    case 'limit':next.limit=event.limit;break
    case 'suggestion':next.suggestion=event.text ?? undefined;break
    case 'turn-done':next.draft=null;next.thinking=false;break
  }
  return next
}

/** Native history stays canonical; later stream events fill read races without regressing final/tool state. */
export function mergeConversationSnapshot(snapshot:ConversationSnapshot,previous:ConversationView|undefined,events:BufferedSessionEvent[]):{view:ConversationView;status:SessionStatus;background?:BackgroundWorkState} {
  let view:ConversationView={...emptyConversation(true),preparedMission:snapshot.preparedMission,items:snapshot.items.slice(),index:buildIndex(snapshot.items),hiddenBefore:snapshot.hiddenBefore,draft:snapshot.draft,thinking:snapshot.thinking ?? false,pending:snapshot.pending,limit:snapshot.limit,suggestion:snapshot.suggestion,history:snapshot.history ?? {limit:previous?.history.limit ?? DEFAULT_HISTORY_ITEMS,hasMore:snapshot.hiddenBefore>0},actionError:previous?.actionError}
  const committed=new Set(snapshot.committedUserIds ?? [])
  if(previous)view.items=mergeTimelineTail(view.items,previous.items,committed,!snapshot.hiddenBefore && !snapshot.history?.limited)
  view.items=insertPendingUsers(view.items,(previous?.items ?? []).filter((item):item is Extract<Item,{kind:'user'}>=>item.kind==='user' && (item.delivery==='queued' || item.delivery==='unconfirmed')),committed)
  view.index=buildIndex(view.items)
  let status=snapshot.status,background=snapshot.background
  for(const buffered of events) {
    const event=buffered.event
    if(event.type==='items') {
      const patches:ItemPatch[]=event.patches.flatMap(patch=>{
        const current=view.items[view.index.get(patch.id) ?? -1]
        if(committed.has(patch.id) && (patch.kind==='user' || patch.delivery!==undefined))return current?.kind==='user'?[{id:patch.id,delivery:'sent',...(patch.tokenUsage?{tokenUsage:patch.tokenUsage}:{})}]:[]
        if(current?.kind==='text' && (!patch.kind || patch.kind==='text') && (current.phase==='final' || (typeof patch.text==='string' && current.text.length>patch.text.length)))return [{...patch,text:current.text,phase:current.phase ?? patch.phase}]
        if(current?.kind==='tool' && current.done && patch.done===false)return []
        if(current?.kind==='usage' && patch.kind==='usage' && patch.usage)return [{...patch,usage:maxTokens(current.usage,patch.usage as typeof current.usage)}]
        return [patch]
      })
      const clearDraft=event.clearDraft && (snapshot.eventSequence===undefined || buffered.sequence===undefined || buffered.sequence>snapshot.eventSequence)
      view=applyConversationEvent(view,{type:'items',patches:deferQueuedAcceptance(view,patches,committed).patches,clearDraft})
    }else if(snapshot.eventSequence===undefined || buffered.sequence===undefined || buffered.sequence>snapshot.eventSequence) {
      view=applyConversationEvent(view,event)
      if(event.type==='status')status=event.status
      if(event.type==='background')background=event.state
    }
  }
  return {view:{...view,loaded:true,loading:false,loadError:undefined},status,background}
}

interface Load {events:BufferedSessionEvent[];promise:Promise<void>;repeat:boolean;options:ConversationOpenOptions;cancelled:boolean}
export class ConversationLoads {
  private pending=new Map<string,Load>()
  constructor(private read:(id:string,options:ConversationOpenOptions)=>Promise<ConversationSnapshot>,private commit:(id:string,snapshot:ConversationSnapshot,events:BufferedSessionEvent[],continuing:boolean)=>void,private fail:(id:string,error:unknown)=>void) {}
  has(id:string):boolean{return this.pending.has(id)}
  record(id:string,event:SessionEvent,sequence?:number):void {
    const load=this.pending.get(id);if(!load)return
    load.events.push({event,sequence})
    if(load.events.length>512){load.events.shift();load.repeat=true}
  }
  forget(id:string):void {const load=this.pending.get(id);if(load)load.cancelled=true;this.pending.delete(id)}
  load(id:string,options:ConversationOpenOptions={},force=false):Promise<void> {
    const current=this.pending.get(id)
    if(current) {
      if(force || (options.limit ?? DEFAULT_HISTORY_ITEMS)>(current.options.limit ?? DEFAULT_HISTORY_ITEMS) || (options.olderCursor!==undefined && options.olderCursor!==current.options.olderCursor)){current.repeat=true;current.options={...options,limit:Math.max(options.limit ?? DEFAULT_HISTORY_ITEMS,current.options.limit ?? DEFAULT_HISTORY_ITEMS)}}
      return current.promise
    }
    let complete!:()=>void
    const operation:Load={events:[],promise:new Promise<void>(resolve=>{complete=resolve}),repeat:false,options,cancelled:false}
    this.pending.set(id,operation)
    void (async()=>{
      try {
        for(let attempt=0;attempt<3;attempt++) {
          // A repeated read can still lag the stream. Keep its buffered events until the whole load ends.
          operation.repeat=false
          const snapshot=await this.read(id,operation.options)
          if(operation.cancelled)return
          const continuing=operation.repeat && attempt<2
          this.commit(id,snapshot,operation.events,continuing)
          if(!continuing)return
        }
      }catch(error){if(!operation.cancelled)this.fail(id,error)}
      finally{if(this.pending.get(id)===operation)this.pending.delete(id);complete()}
    })()
    return operation.promise
  }
}
