import type { Item, ConversationSnapshot } from '../shared/types'
import { ConversationJournal } from './journal'

type MailItem = Extract<Item,{kind:'notice'}> & {fromConversation:string}
export function correspondence(item:Item):item is MailItem { return item.kind==='notice' && !!item.fromConversation }

/** Mail received while a native engine is waiting for a human decision. Reading mail never resolves that decision. */
export class ConversationMailbox {
  private notified=new Set<string>()
  constructor(private journal:ConversationJournal) {}
  records(id:string):MailItem[] {
    return this.journal.has(id)?this.journal.read(id).filter(correspondence):[]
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
    const keys=new Set(page.map(item=>item.id))
    const patches=this.records(id).filter(item=>keys.has(item.id) && !item.inboxRead).map(item=>({id:item.id,inboxRead:true}))
    if(patches.length)this.journal.append(id,patches)
  }
  relay(id:string,ids:string[],relayState:MailItem['relayState']):void {
    if(ids.length)this.journal.append(id,ids.map(key=>({id:key,relayState})))
  }
  included(id:string,ids:Iterable<string>):void {
    const keys=new Set(ids)
    if(!keys.size)return
    const patches=this.records(id).filter(item=>keys.has(item.id) && !item.includedInPrompt).map(item=>({id:item.id,includedInPrompt:true,inboxRead:true}))
    if(patches.length)this.journal.append(id,patches)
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
