export const conversationActions = ['show','pin','unpin','archive','unarchive','mark_read','mark_unread','move_before','move_after'] as const
type ConversationAction = typeof conversationActions[number]
export function conversationAction(value:unknown):value is ConversationAction {
  return conversationActions.some(action=>action===value)
}

export interface DeleteReceipt {
  targetId:string
  state:'pending'|'deleted'|'cancelled'|'unconfirmed'
}
export const MAX_DELETE_RECEIPTS=1024
export function savedDeleteReceipts(value:unknown):Record<string,DeleteReceipt> {
  const records:Record<string,DeleteReceipt>={}
  if(!value || typeof value!=='object' || Array.isArray(value))return records
  for(const [key,row] of Object.entries(value).slice(0,MAX_DELETE_RECEIPTS)) {
    if(!/^[a-f0-9]{64}$/.test(key) || !row || typeof row!=='object')continue
    const {targetId,state}=row as DeleteReceipt
    if(typeof targetId!=='string' || !targetId || targetId.length>256 || !['pending','deleted','cancelled','unconfirmed'].includes(state))continue
    records[key]={targetId,state:state==='pending'?'unconfirmed':state}
  }
  return records
}
