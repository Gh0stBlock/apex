import {expect,it} from 'vitest'
import {applyPatches,buildIndex,normalizeEntry} from '../src/shared/transcript'
import {conversationTurns} from '../src/shared/process'
import {confirmedMessageIds} from '../src/shared/pendingMessages'
import {applyConversationEvent,emptyConversation,mergeConversationSnapshot} from '../src/renderer/src/conversationState'
import type {ConversationSnapshot,Item} from '../src/shared/types'

const snapshot=(items:Item[],extra:Partial<ConversationSnapshot>={}):ConversationSnapshot=>({id:'thread',items,hiddenBefore:0,status:'idle',draft:null,pending:[],limit:null,...extra})
it('keeps a native slash command as the real human turn and receipt rather than an internal notice',()=>{
  const entries=[
    {type:'user',uuid:'before',message:{content:'Previous request'}},
    {type:'assistant',uuid:'before-answer',message:{content:[{type:'text',text:'Previous reply'}],stop_reason:'end_turn'}},
    {type:'queue-operation',operation:'enqueue',content:'/ship puis merge'},
    {type:'user',uuid:'sdk-ship',timestamp:'2026-10-29T00:40:29.488Z',message:{content:'<command-message>ship</command-message>\n<command-name>/ship</command-name>\n<command-args>puis merge</command-args>'}},
    {type:'user',uuid:'skill-context',isMeta:true,message:{content:'Base directory for this skill: /fixture/skills/ship\nPrivate instructions'}},
    {type:'assistant',uuid:'merge-answer',message:{content:[{type:'text',text:'Merged PR #384'}],stop_reason:'end_turn'}},
    {type:'user',uuid:'question',message:{content:'?'}},
    {type:'assistant',uuid:'question-answer',message:{content:[{type:'text',text:'Confirmed merged'}],stop_reason:'end_turn'}}
  ],items:Item[]=[],index=buildIndex(items)
  for(const entry of entries)applyPatches(items,index,normalizeEntry(entry))
  const pending:Extract<Item,{kind:'user'}>={id:'sdk-ship',kind:'user',text:'/ship puis merge',delivery:'unconfirmed',timestamp:Date.parse('2026-10-29T00:40:29.447Z')}
  const ids=items.filter(item=>item.kind==='user').map(item=>item.id)
  expect(confirmedMessageIds(items,ids,[pending])).toEqual(['sdk-ship'])
  const turns=conversationTurns(items,false)
  expect(turns.map(turn=>turn.user?.id)).toEqual(['before','sdk-ship','question'])
  expect(turns[1].user).toMatchObject({text:'/ship puis merge',timestamp:Date.parse('2026-10-29T00:40:29.488Z')})
  expect(turns.map(turn=>turn.messages.map(item=>item.id))).toEqual([['before-answer:0'],['merge-answer:0'],['question-answer:0']])
})
it('does not erase a completed visible response when an idle disk snapshot is temporarily behind',()=>{
  let view=emptyConversation(true)
  view=applyConversationEvent(view,{type:'items',patches:[{id:'old-page',kind:'user',text:'Older page'},{id:'prompt',kind:'user',text:'Question'},{id:'final',kind:'text',text:'Completed response',phase:'final'}]})
  const stale=snapshot([{id:'prompt',kind:'user',text:'Question'}])
  const first=mergeConversationSnapshot(stale,view,[])
  expect(first.view.items.map(item=>item.id)).toEqual(['prompt','final'])
  const second=mergeConversationSnapshot(stale,first.view,[])
  expect(second.view.items).toEqual(first.view.items)
  const caughtUp=mergeConversationSnapshot(snapshot([{id:'prompt',kind:'user',text:'Question'},{id:'final',kind:'text',text:'Completed response',phase:'final'}]),second.view,[])
  expect(caughtUp.view.items).toEqual(second.view.items)
})
it('does not attach a missing live response after a queued prompt during snapshot reconciliation',()=>{
  let view=emptyConversation(true)
  view=applyConversationEvent(view,{type:'items',patches:[{id:'prompt',kind:'user',text:'First request'},{id:'final',kind:'text',text:'First response',phase:'final'},{id:'queued',kind:'user',text:'Next request',delivery:'queued'}]})
  const result=mergeConversationSnapshot(snapshot([{id:'prompt',kind:'user',text:'First request'}],{status:'running'}),view,[])
  expect(result.view.items.map(item=>item.id)).toEqual(['prompt','final','queued'])
})
it('does not let an older buffered optimistic patch turn a proved live receipt back into a queue',()=>{
  const result=mergeConversationSnapshot(snapshot([{id:'received',kind:'user',text:'Input',delivery:'sent'}]),undefined,[{event:{type:'items',patches:[{id:'received',kind:'user',text:'Input',delivery:'queued'}]}}])
  expect(result.view.items[0]).toMatchObject({delivery:'sent'})
})
