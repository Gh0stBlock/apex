import type {Item} from './types'

type UserItem=Extract<Item,{kind:'user'}>
export const MAX_PENDING_SENDS=128
/**
 * How long a sent message normally waits before the engine reads it. A turn at work reads it between two steps, an engine
 * at rest starts on it at once, and one that is waiting for the user has no limit. Display only: nothing is sent again.
 */
export type ReceiptEngine='working'|'waiting'|'idle'
export const RECEIPT_PATIENCE_MS:Record<ReceiptEngine,number>={working:5*60_000,waiting:Infinity,idle:20_000}

/** Only visible message data is durable: no injected instructions, raw image data or credentials. */
export function savedOutgoingMessages(value:unknown):UserItem[] {
  if(!Array.isArray(value))return []
  return value.slice(0,MAX_PENDING_SENDS).flatMap((message:any)=>{
    if(!message || message.kind!=='user' || typeof message.id!=='string' || !/^[\w:.-]{1,256}$/.test(message.id) || typeof message.text!=='string' || !Number.isFinite(message.timestamp))return []
    const attachments=Array.isArray(message.attachments)?message.attachments.filter((image:any)=>image && typeof image.url==='string' && /^apex-image:\/\/local\/[a-f0-9]{64}$/.test(image.url)).slice(0,8).map((image:any)=>({url:image.url,...(Number.isFinite(image.width)?{width:image.width}:{}),...(Number.isFinite(image.height)?{height:image.height}:{})})):[]
    const files=Array.isArray(message.files)?message.files.filter((file:any)=>file && typeof file.id==='string' && typeof file.name==='string' && Number.isFinite(file.size) && typeof file.mediaType==='string').slice(0,20).map((file:any)=>({id:file.id,name:file.name,size:file.size,mediaType:file.mediaType})):[]
    return [{id:message.id,kind:'user' as const,text:message.text,timestamp:message.timestamp,delivery:'unconfirmed' as const,...(Number.isInteger(message.images) && message.images>0 && message.images<=8?{images:message.images}:{}),...(attachments.length?{attachments}:{}),...(files.length?{files}:{})}]
  })
}
/** The native CLI may consume a queued human prompt as an attachment rather than a `user` event. */
export function queuedCommandUserEntry(value:unknown):Record<string,any>|undefined {
  if(!value || typeof value!=='object')return undefined
  const entry=value as Record<string,any>,attachment=entry.attachment
  if(entry.type!=='attachment' || entry.isSidechain || entry.parent_tool_use_id || attachment?.type!=='queued_command' || attachment.commandMode!=='prompt')return undefined
  if(typeof attachment.prompt!=='string' && !Array.isArray(attachment.prompt))return undefined
  const validId=(id:unknown):id is string=>typeof id==='string' && /^[\w:.-]{1,256}$/.test(id)
  const id=validId(attachment.source_uuid)?attachment.source_uuid:validId(entry.uuid)?entry.uuid:undefined
  if(!id)return undefined
  return {...entry,type:'user',uuid:id,message:{role:'user',content:attachment.prompt},timestamp:entry.timestamp ?? attachment.timestamp}
}
export interface MessageReceipt {clientId:string;nativeId:string}
const plain=(text:string)=>text.replace(/\s+/g,' ').trim()
const assets=(messages:readonly UserItem[])=>JSON.stringify({images:messages.flatMap(message=>(message.attachments ?? []).map(image=>image.url)).sort(),files:messages.flatMap(message=>(message.files ?? []).map(file=>file.id)).sort()})
/** Direct UUID receipts are authoritative. Coalesced receipts need exact whole-message coverage,
 * matching attachment multiplicity, timestamps and one unambiguous contiguous outbound sequence.
 * A later message containing a substring is not a receipt for an earlier send. */
export function confirmedMessageReceipts(items:Item[],nativeIds:readonly string[],pending:readonly UserItem[],known:readonly UserItem[]=pending):MessageReceipt[] {
  const wanted=new Set(pending.map(message=>message.id)),receipts=new Map<string,string>()
  for(const id of nativeIds)if(wanted.has(id))receipts.set(id,id)
  if(!pending.some(message=>!receipts.has(message.id)))return [...receipts].map(([clientId,nativeId])=>({clientId,nativeId}))
  const outgoing=known.slice(-128),candidates=new Map<string,Set<string>>()
  for(const native of items){
    if(native.kind!=='user' || !Number.isFinite(native.timestamp) || (native.images ?? 0)>(native.attachments?.length ?? 0))continue
    const text=plain(native.text),nativeAssets=assets([native]),matches:UserItem[][]=[]
    for(let start=0;start<outgoing.length;start++){
      const sequence:UserItem[]=[]
      for(let end=start;end<outgoing.length;end++){
        const message=outgoing[end]
        if(!Number.isFinite(message.timestamp) || message.timestamp!>native.timestamp! || (!plain(message.text) && !message.attachments?.length && !message.files?.length) || (message.images ?? 0)>(message.attachments?.length ?? 0))break
        sequence.push(message)
        const joined=plain(sequence.map(item=>item.text).join(' '))
        if(joined.length>text.length || (joined && !text.startsWith(joined)))break
        if(joined===text && assets(sequence)===nativeAssets)matches.push(sequence.slice())
      }
    }
    if(matches.length===1)for(const message of matches[0])if(wanted.has(message.id)){const ids=candidates.get(message.id) ?? new Set<string>();ids.add(native.id);candidates.set(message.id,ids)}
  }
  for(const [id,native] of candidates)if(!receipts.has(id) && native.size===1)receipts.set(id,[...native][0])
  return pending.flatMap(message=>receipts.has(message.id)?[{clientId:message.id,nativeId:receipts.get(message.id)!}]:[])
}
export function confirmedMessageIds(items:Item[],nativeIds:readonly string[],pending:readonly UserItem[]):string[] {return confirmedMessageReceipts(items,nativeIds,pending).map(receipt=>receipt.clientId)}
