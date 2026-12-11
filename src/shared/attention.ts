import {conversationFolder,type ConversationFolder,type ConversationFolderId} from './categories'
import type {SessionStatus,SessionSummary} from './types'
import {conversationActivity} from './activity'

export interface ConversationAttention {id:string;title:string;reason:'waiting' | 'error'|'limited'|'unconfirmed'}
/** Aggregate the full category, independent of paging or the current search query. */
export function categoryAttention(sessions:SessionSummary[],statuses:Record<string,SessionStatus>,errors:Record<string,boolean>,archived=false,folders:readonly ConversationFolder[]=[]):Record<ConversationFolderId,ConversationAttention[]> {
  const result:Record<ConversationFolderId,ConversationAttention[]>={dev:[],marketing:[],operation:[],productivite:[],autre:[]}
  for(const folder of folders)result[folder.id]=[]
  for(const session of sessions) {
    if(session.pinned || session.archived!==archived) continue
    const activity=conversationActivity(session,{status:statuses[session.id],error:errors[session.id]})
    const reason=activity.kind==='waiting'?'waiting':activity.kind==='limited'?'limited':activity.kind==='unconfirmed'?'unconfirmed':activity.kind==='error' || errors[session.id]?'error':undefined
    if(reason) result[conversationFolder(session,folders)].push({id:session.id,title:session.title,reason})
  }
  return result
}
