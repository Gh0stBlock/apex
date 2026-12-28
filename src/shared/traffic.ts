import type {ConversationTurn} from './process'
import type {Item} from './types'
import {parseUserMessage,type ParsedUserMessage,type TrafficMessage} from './userMessage'

/** Consecutive messages nobody typed, with nothing said to the user in between. Shown as one line. */
export interface TrafficRun {ids:string[];senders:string[];relayed:boolean;actions:number;errors:number}

const parsed=new WeakMap<Item,ParsedUserMessage>()
/** The text of a message sent to the agent, classified once per item: long threads are read again on every update. */
export function sentMessage(item?:Item):ParsedUserMessage|undefined {
  if(!item || !(item.kind==='user' || item.kind==='notice' && item.fromConversation))return undefined
  let message=parsed.get(item)
  if(!message)parsed.set(item,message=parseUserMessage(item.text))
  return message
}
/** Another conversation, Agent Chat, a routine, an agent or Apex wrote it: nobody typed it here. */
export function isTraffic(message?:ParsedUserMessage):message is TrafficMessage {
  return !!message && message.kind!=='plain' && message.kind!=='long'
}
export function trafficMessage(item?:Item):TrafficMessage|undefined {
  const message=sentMessage(item)
  return isTraffic(message)?message:undefined
}

/** Tool calls of a turn, with the failed ones. */
export function turnActions(turn:ConversationTurn):{actions:number;errors:number} {
  const tools=turn.process.filter((item):item is Extract<Item,{kind:'tool'}>=>item.kind==='tool')
  return {actions:tools.length,errors:tools.filter(tool=>tool.isError).length}
}

/**
 * Runs of two or more, by message id. What the user typed, a reply, a warning, a message that asks for attention or
 * is not confirmed yet, and the turn at work (`live`) all end a run: none of them is ever folded away.
 */
export function trafficRuns(turns:readonly ConversationTurn[],live:(turn:ConversationTurn)=>boolean):Map<string,TrafficRun> {
  const runs=new Map<string,TrafficRun>()
  let run:TrafficRun|undefined
  const end=()=>{if(run && run.ids.length>1)for(const id of run.ids)runs.set(id,run);run=undefined}
  const add=(id:string,message:TrafficMessage,work?:ConversationTurn)=>{
    run ??={ids:[],senders:[],relayed:true,actions:0,errors:0}
    run.ids.push(id)
    if(message.title && !run.senders.includes(message.title))run.senders.push(message.title)
    if(message.kind!=='conversation')run.relayed=false
    if(work){const {actions,errors}=turnActions(work);run.actions+=actions;run.errors+=errors}
  }
  for(const turn of turns){
    const message=trafficMessage(turn.user),confirmed=turn.user?.kind==='user' && (!turn.user.delivery || turn.user.delivery==='sent')
    if(message && confirmed && !message.attention && !live(turn))add(turn.id,message,turn)
    else if(turn.user || turn.process.length || turn.active)end()
    for(const item of turn.messages){
      const note=trafficMessage(item)
      if(note && !note.attention)add(item.id,note)
      else end()
    }
  }
  end()
  return runs
}
