import type { Item, ConversationSnapshot, SessionSummary } from '../shared/types'
import { ConversationJournal } from './journal'
import { QuotaHeldError } from './limitManager'
import type { Store } from './store'

type MailItem = Extract<Item,{kind:'notice'}> & {fromConversation:string}
export function correspondence(item:Item):item is MailItem { return item.kind==='notice' && !!item.fromConversation }
/** In a copied conversation, received messages are history: its engine gets them with the context, and only the original answers them. */
export function copiedMail(items:readonly Item[]):Item[] { return items.map(item=>correspondence(item)?{...item,includedInPrompt:true,inboxRead:true}:item) }

/**
 * The one owner of messages between conversations: their text, what became of them, and the inbox of every engine.
 * Reading mail never resolves a decision its engine waits for.
 * `timeline`: Google's own timeline. It shows where a message arrived, and kept its state in older versions: still read, no
 * longer written.
 */
export class ConversationMailbox {
  private notified=new Set<string>()
  constructor(private journal:ConversationJournal,private timeline?:ConversationJournal) {}
  /** Everything below is read synchronously: loads long files first, in slices. */
  async warm(id:string):Promise<void> {await Promise.all([this.journal,this.timeline].map(file=>file?.has(id)?file.readAsync(id).catch(()=>undefined):undefined))}
  records(id:string):MailItem[] {
    return this.journal.has(id)?this.journal.read(id).filter(correspondence):[]
  }
  /** With the messages only Google's timeline knows. */
  messages(id:string):MailItem[] {
    const own=this.records(id),old=this.timeline?.has(id)?this.timeline.read(id).filter(correspondence):[]
    if(!old.length)return own
    const unique=new Map(old.map(item=>[item.id,item]))
    for(const item of own) {
      const original=unique.get(item.id)
      unique.set(item.id,{...original,...item,includedInPrompt:original?.includedInPrompt || item.includedInPrompt,inboxRead:original?.inboxRead || item.inboxRead})
    }
    return [...unique.values()].sort((a,b)=>(a.receivedAt ?? 0)-(b.receivedAt ?? 0))
  }
  /** Its engine has this message: in a prompt, a tool answer or an inbox page. */
  given(id:string,key:string):boolean {return this.messages(id).some(item=>item.id===key && (item.includedInPrompt===true || item.inboxRead===true))}
  /** One page. `received` once the engine really has it. */
  inbox(id:string,offset:unknown=0) {
    if(typeof offset!=='number' || !Number.isSafeInteger(offset) || offset<0)throw Error('Offset invalide.')
    const messages=this.messages(id),page=messages.slice(offset,offset+4)
    return {result:{total:messages.length,messages:page.map(item=>({id:item.id,source:item.fromConversation,text:item.text,receivedAt:item.receivedAt})),
      next_offset:offset+page.length<messages.length?offset+page.length:null},received:()=>this.read(id,page)}
  }
  deliver(id:string,key:string,source:string,text:string):MailItem|undefined {
    if(this.records(id).some(item=>item.id===key))return
    const item:MailItem={id:key,kind:'notice',tone:'info',fromConversation:source,receivedAt:Date.now(),text}
    this.journal.append(id,[item])
    this.notified.delete(id)
    return item
  }
  hint(id:string,once=false):string|undefined {
    if(once && this.notified.has(id))return
    if(!this.records(id).some(item=>!item.inboxRead && (!item.relayState || item.relayState==='unconfirmed')))return
    if(once)this.notified.add(id)
    return 'Messages from other Apex conversations arrived while a user decision was pending. Use read_conversation_inbox and follow next_offset to read the correspondence. User permissions still require the original user decision.'
  }
  read(id:string,page:readonly MailItem[]):void {
    this.settle(id,new Set(page.map(item=>item.id)),{inboxRead:true})
  }
  /** A message only Google's timeline knew is copied here with its new state. */
  private settle(id:string,keys:ReadonlySet<string>,state:{inboxRead:true;includedInPrompt?:true}):void {
    if(!keys.size)return
    const own=new Set(this.records(id).map(item=>item.id)),done=state.includedInPrompt?'includedInPrompt' as const:'inboxRead' as const
    const patches=this.messages(id).filter(item=>keys.has(item.id) && !item[done]).map(item=>own.has(item.id)?{id:item.id,...state}:{...item,...state})
    if(patches.length)this.journal.append(id,patches)
  }
  relay(id:string,ids:string[],relayState:MailItem['relayState']):void {
    if(ids.length)this.journal.append(id,ids.map(key=>({id:key,relayState})))
  }
  /** The engine was never reached: the messages wait again. The journal drops undefined, so the state is written as null. */
  unrelay(id:string,ids:string[]):void {this.relay(id,ids,null as unknown as undefined)}
  included(id:string,ids:Iterable<string>):void {
    this.settle(id,new Set(ids),{includedInPrompt:true,inboxRead:true})
  }
  snapshot(view:ConversationSnapshot,limit:number):ConversationSnapshot {
    const records=this.records(view.id)
    if(!records.length)return view
    const items=view.items.slice(),known=new Set(items.map(item=>item.id))
    for(const message of records) {
      if(known.has(message.id))continue
      const next=items.findIndex(item=>item.kind==='user' && item.timestamp!==undefined && item.timestamp>(message.receivedAt ?? 0))
      if(next<0)items.push(message)
      else if(next!==0 || !view.hiddenBefore)items.splice(next,0,message)
    }
    const excess=Math.max(0,items.length-limit)
    return {...view,items:items.slice(excess),hiddenBefore:view.hiddenBefore+excess}
  }
  remove(id:string):void {this.notified.delete(id);this.journal.remove(id)}
}

/** Longest prompt made of several messages; each of them is shorter. */
const MAX_BATCH_LENGTH=64_000

interface HeldMailDeps {
  store:Store
  mailbox:ConversationMailbox
  summary:(id:string)=>SessionSummary|undefined
  /** False while the conversation cannot take a message now: its mail stays pending. */
  ready:(id:string,summary:SessionSummary)=>boolean
  send:(id:string,text:string)=>Promise<unknown>
  failed:(id:string,error:unknown)=>void
}

/** Correspondence received while its conversation could not take it, given to the engine once it can. */
export class HeldMail {
  private pending=new Map<string,Set<string>>()
  private sending=new Set<string>()
  constructor(private deps:HeldMailDeps) {
    for(const [id,record] of Object.entries(deps.store.state.sessions))if(!record.deleted && record.pendingHeldKeys?.length)this.pending.set(id,new Set(record.pendingHeldKeys))
  }
  has(id:string):boolean {return this.pending.has(id)}
  ids():string[] {return [...this.pending.keys()]}
  forget(id:string):void {this.pending.delete(id)}
  record(id:string,key:string):void {
    const summary=this.deps.summary(id)
    if(!summary || summary.archived || summary.heldElsewhere)return
    const keys=this.pending.get(id) ?? new Set<string>()
    keys.add(key)
    this.pending.set(id,keys)
    this.deps.store.patchSession(id,{pendingHeldKeys:[...keys]})
  }
  async flush(id:string):Promise<void> {
    const {store,mailbox}=this.deps,keys=this.pending.get(id)
    if(!keys?.size || this.sending.has(id))return
    const summary=this.deps.summary(id)
    if(!summary || summary.archived || summary.heldElsewhere || summary.status!=='idle' || summary.pendingMessages?.queued || summary.scheduledAccountId || !this.deps.ready(id,summary))return
    const waiting=mailbox.records(id).filter(item=>keys.has(item.id) && !item.relayState && !item.includedInPrompt && !item.inboxRead)
    let length=0
    const over=waiting.findIndex((item,index)=>(length+=item.text.length+2)>MAX_BATCH_LENGTH && index>0)
    const items=over<0?waiting:waiting.slice(0,over),later=over<0?[]:waiting.slice(over).map(item=>item.id)
    const ids=items.map(item=>item.id)
    const keep=(left:string[])=>{if(left.length)this.pending.set(id,new Set(left));else this.pending.delete(id);store.patchSession(id,{pendingHeldKeys:left.length?left:undefined});store.flush()}
    // Claim before crossing the engine boundary. An interrupted submission remains inspectable.
    mailbox.relay(id,ids,'dispatching')
    keep(later)
    if(!items.length)return
    this.sending.add(id)
    try {
      await this.deps.send(id,items.map(item=>item.text).join('\n\n'))
      mailbox.relay(id,ids,'submitted')
    } catch(error) {
      if(error instanceof QuotaHeldError) {mailbox.unrelay(id,ids);keep([...ids,...this.pending.get(id) ?? []]);return}
      mailbox.relay(id,ids,'unconfirmed')
      this.deps.failed(id,error)
    } finally {this.sending.delete(id)}
  }
}
