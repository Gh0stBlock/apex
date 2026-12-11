import {expect,it} from 'vitest'
import {RECENT_CONVERSATIONS_KEPT,recentConversationIds,rememberRecentConversation} from '../src/shared/recentConversations'

it('keeps a bounded, deduplicated history with the latest conversation first',()=>{
  expect(recentConversationIds(undefined)).toEqual([])
  expect(recentConversationIds('nothing yet')).toEqual([])
  expect(recentConversationIds(['a','a',3,'','b'])).toEqual(['a','b'])
  expect(rememberRecentConversation([],'a')).toEqual(['a'])
  expect(rememberRecentConversation(['a','b','c'],'c')).toEqual(['c','a','b'])
  const many=Array.from({length:RECENT_CONVERSATIONS_KEPT},(_,index)=>`c${index}`)
  expect(rememberRecentConversation(many,'new')).toHaveLength(RECENT_CONVERSATIONS_KEPT)
  expect(recentConversationIds([...many,'extra'])).toHaveLength(RECENT_CONVERSATIONS_KEPT)
})
