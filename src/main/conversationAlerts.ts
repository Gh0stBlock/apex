// Which finished turns reach the user (Mac banner and iPhone push) when notifications are on `important`: what they
// asked for themselves, errors nobody else handles, and replies that ask for a decision. Agents waking each other and
// background tasks stay in the sidebar (unread dot). Questions and approvals always notify; scheduled tasks keep their
// own rule (localRoutines.ts).

import {conversationActivity} from '../shared/activity'
import type {SessionSummary} from '../shared/types'
import {isDecision,isDone,isError,type ConversationNotificationKind} from './notificationText'

/** The user's own request, kept with the conversation so a restart or a quota pause does not lose it. */
export interface AskedMark {at:number;answered?:true}
export const ASKED_FOR_MS=7*24*60*60_000

interface Deps {
  now?:()=>number
  /** Group link included. */
  summary(id:string):SessionSummary|undefined
  /** Conversations grouped under this one. */
  members(id:string):SessionSummary[]
  /** Mail held for this conversation, or conversations it asked for that still wait for a slot. */
  expects?(id:string):boolean
  read(id:string):AskedMark|undefined
  write(id:string,mark:AskedMark|undefined):void
}

const busy=(summary:SessionSummary)=>{
  const activity=conversationActivity(summary)
  return activity.running || activity.queued>0 || activity.kind==='waiting'
}

/** A turn is running or about to: its end is still to come. */
const responding=(summary:SessionSummary)=>{
  const activity=conversationActivity(summary)
  return activity.canStopForeground || activity.queued>0 || activity.kind==='switching'
}

export class ConversationAlerts {
  private now:()=>number
  /** Requests that open a conversation: its record does not exist yet, and its first turn can end before it is confirmed. */
  private opening=new Map<string,AskedMark>()
  /** Requests on their way to the engine. `heard`: a turn was announced meanwhile. */
  private calls=new Map<string,{open:number;heard:boolean}>()
  constructor(private deps:Deps) {this.now=deps.now ?? Date.now}

  /** The user acted on this conversation: the end of that work is theirs to hear. */
  asked(id:string):void {if(this.deps.summary(id))this.deps.write(id,{at:this.now()})}

  /** The same for a new conversation, whose id is known before the engine creates it. */
  async opened<T>(id:string,start:()=>Promise<T>):Promise<T> {
    this.opening.set(id,{at:this.now()})
    try {
      const result=await start(),mark=this.opening.get(id)
      if(mark && this.deps.summary(id))this.deps.write(id,mark)
      return result
    } finally {this.opening.delete(id)}
  }

  /** The same around a call that can fail: marked before it, since a short turn can end before the call returns, and
   *  unmarked when the engine refused. The turn that ends meanwhile can also be the previous one, so it does not use up
   *  the new request: what is left of it is decided once the call returns. */
  async during<T>(id:string,act:()=>Promise<T>):Promise<T> {
    const before=this.mark(id)
    this.asked(id)
    const mine=this.deps.read(id),call=this.calls.get(id) ?? {open:0,heard:false}
    call.open++
    this.calls.set(id,call)
    try {return await act()}
    catch(error) {
      if(mine && this.deps.read(id)?.at===mine.at)this.deps.write(id,before)
      throw error
    } finally {
      if(--call.open===0) {
        this.calls.delete(id)
        if(call.heard)this.settle(id)
      }
    }
  }

  /** The user stopped the work: its end is no news. */
  cancel(id:string):void {if(this.opening.has(id) || this.deps.read(id))this.save(id,undefined)}

  /** One notification. A text this cannot recognize is shown: a needless ping costs less than a lost one. */
  shows(id:string,body:string,kind:ConversationNotificationKind):boolean {
    if(kind!=='result')return kind==='attention'
    const summary=this.deps.summary(id)
    if(!summary || isDecision(body))return true
    const mark=this.mark(id)
    if(isError(body)) {
      // The mark stays: the work can still finish after a retry, another account or a quota reset.
      const organizer=summary.coordinatorId?this.deps.summary(summary.coordinatorId):undefined
      return !!mark || !organizer || !busy(organizer)
    }
    if(!isDone(body))return true
    if(!mark)return false
    const call=this.calls.get(id)
    if(call){call.heard=true;return true}
    // First the answer, then the end of the work it left running. The wakes in between stay quiet.
    const finished=this.finished(summary)
    if(finished)this.save(id,undefined)
    else if(!mark.answered)this.save(id,{...mark,answered:true})
    return finished || !mark.answered
  }

  /** After a grouped conversation's turn: the organizers above it, when that was the last work they had already answered
   *  about. An organizer still at work announces the end itself, with its own report. */
  released(id:string):string[] {
    const released:string[]=[],seen=new Set([id])
    for(let at=this.deps.summary(id)?.coordinatorId;at && !seen.has(at);at=this.deps.summary(at)?.coordinatorId) {
      seen.add(at)
      const organizer=this.deps.summary(at)
      if(!organizer || !this.mark(at)?.answered || !this.finished(organizer))continue
      this.deps.write(at,undefined)
      released.push(at)
    }
    return released
  }

  /** The request was sent while another turn was being announced: its own turn is still to come, or was that one. */
  private settle(id:string):void {
    const mark=this.mark(id),summary=this.deps.summary(id)
    if(mark && summary && !responding(summary))this.save(id,this.finished(summary)?undefined:{...mark,answered:true})
  }

  /** Nothing left to come from this conversation or from anyone below it, a quota pause that resumes by itself included. */
  private finished(summary:SessionSummary):boolean {
    const over=(item:SessionSummary)=>!busy(item) && !item.limit?.autoResume && !this.deps.expects?.(item.id)
    return over(summary) && this.group(summary.id).every(over)
  }

  private group(id:string,seen=new Set([id])):SessionSummary[] {
    return this.deps.members(id).filter(member=>!seen.has(member.id)).flatMap(member=>{
      seen.add(member.id)
      return [member,...this.group(member.id,seen)]
    })
  }

  private save(id:string,mark:AskedMark|undefined):void {
    if(!this.opening.has(id))this.deps.write(id,mark)
    else if(mark)this.opening.set(id,mark)
    else this.opening.delete(id)
  }

  private mark(id:string):AskedMark|undefined {
    const mark=this.opening.get(id) ?? this.deps.read(id)
    return mark && Number.isFinite(mark.at) && this.now()-mark.at<ASKED_FOR_MS?mark:undefined
  }
}
