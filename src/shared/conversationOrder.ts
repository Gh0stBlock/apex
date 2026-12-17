import {conversationFolders,conversationFolder,type ConversationFolder,type ConversationFolderId} from './categories'
import type {SessionSummary} from './types'

type OrderSection=ConversationFolderId|'pinned'|`group:${string}`
type ConversationOrderKey=`${'active' | 'archived'}:${OrderSection}`
export type ConversationOrders=Partial<Record<ConversationOrderKey,string[]>>
export type DropPlacement='before' | 'after'
export type ConversationDropTarget=DropPlacement | 'inside'
export const conversationOrderKey=(category:OrderSection,archived:boolean):ConversationOrderKey=>`${archived?'archived':'active'}:${category}`

export function sanitizeConversationOrders(value:unknown,folders:readonly ConversationFolder[]=[]):ConversationOrders {
  const orders:ConversationOrders={}
  if(!value || typeof value!=='object' || Array.isArray(value)) return orders
  const allowed=new Set<string>(conversationFolders(folders).map(folder=>folder.id))
  for(const [rawKey,ids] of Object.entries(value)) {
    const match=/^(active|archived):(.+)$/.exec(rawKey)
    if(!match)continue
    const section=match[2]
    if(section!=='pinned' && !allowed.has(section) && !/^group:[^\u0000-\u001f\u007f]{1,256}$/.test(section))continue
    const key=rawKey as ConversationOrderKey
    if(!Array.isArray(ids)) continue
    const valid=[...new Set(ids.filter((id):id is string=>typeof id==='string' && !!id && id.length<=256))].slice(0,10000)
    if(valid.length) orders[key]=valid
  }
  return orders
}

/** New conversations surface first; updates never move already arranged conversations. */
export function orderedConversations<T extends {id:string;lastActivityAt:number}>(sessions:T[],order:string[] | undefined):T[] {
  const recent=sessions.slice().sort((a,b)=>b.lastActivityAt-a.lastActivityAt)
  if(!order?.length) return recent
  const rank=new Map(order.map((id,index)=>[id,index]))
  return [...recent.filter(session=>!rank.has(session.id)),...recent.filter(session=>rank.has(session.id)).sort((a,b)=>rank.get(a.id)!-rank.get(b.id)!)]
}

/** Conversations pinned in their folder or group come first; each bucket keeps its order. */
export function folderPinnedFirst<T extends {pinnedInFolder?:boolean}>(sessions:readonly T[]):T[] {
  const pinned:T[]=[],rest:T[]=[]
  for(const session of sessions)(session.pinnedInFolder?pinned:rest).push(session)
  return pinned.length?[...pinned,...rest]:sessions.slice()
}

/** Live work takes precedence over manual/date order, without shuffling either bucket on every signal. */
export function activeFirstConversations<T>(sessions:readonly T[],active:(session:T)=>boolean):T[] {
  const working:T[]=[],resting:T[]=[]
  for(const session of sessions)(active(session)?working:resting).push(session)
  return [...working,...resting]
}

export function sameConversationFolder(source:SessionSummary | undefined,target:SessionSummary,folders:readonly ConversationFolder[]=[]):boolean {
  return !!source && !source.pinned && !target.pinned && source.archived===target.archived && conversationFolder(source,folders)===conversationFolder(target,folders)
}

/** Reorder against the full latest category, not a filtered search/page sent by a window. */
export function moveConversationOrder(sessions:SessionSummary[],orders:ConversationOrders,id:string,targetId:string,placement:DropPlacement,folders:readonly ConversationFolder[]=[]):ConversationOrders {
  if(typeof id!=='string' || typeof targetId!=='string' || (placement!=='before' && placement!=='after')) throw new Error('Déplacement de conversation invalide.')
  const source=sessions.find(session=>session.id===id),target=sessions.find(session=>session.id===targetId)
  if(!source || !target) throw new Error('Conversation introuvable.')
  const section=(row:SessionSummary):OrderSection=>row.coordinatorId?`group:${row.coordinatorId}`:row.pinned?'pinned':conversationFolder(row,folders)
  const category=section(target)
  if(source.archived!==target.archived || section(source)!==category)throw new Error('Réordonne les conversations dans le même dossier ou le même groupe.')
  if(id===targetId) return orders
  const key=conversationOrderKey(category,target.archived)
  const folder=sessions.filter(session=>session.archived===target.archived && section(session)===category)
  const ids=orderedConversations(folder,orders[key]).map(session=>session.id).filter(candidate=>candidate!==id)
  ids.splice(ids.indexOf(targetId)+(placement==='after'?1:0),0,id)
  return {...orders,[key]:ids}
}

/** The middle half groups; the outer quarters insert. Hover and drop use the same permitted target. */
export function conversationDropPlacement(y:number,top:number,height:number,allowed:{group:boolean;reorder:boolean}={group:true,reorder:true}):ConversationDropTarget|null {
  if(![y,top,height].every(Number.isFinite) || height<=0 || y<top || y>top+height) return null
  const position=(y-top)/height
  if(position>=.25 && position<=.75) return allowed.group?'inside':null
  return allowed.reorder?(position<.25?'before':'after'):null
}
