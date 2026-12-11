import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {expect,it} from 'vitest'
import {normalizeEntry,applyPatches,buildIndex} from '../src/shared/transcript'
import {conversationTurns} from '../src/shared/process'
import {responseModels} from '../src/shared/responseModels'
import {codexItem} from '../src/shared/codex'
import {tokenWithModel,zeroTokens} from '../src/shared/tokenUsage'
import {ConversationJournal} from '../src/main/journal'
import type {Item} from '../src/shared/types'

it('keeps the native Claude model on the assistant message even without usage counts',()=>{
  const items:Item[]=[]
  applyPatches(items,buildIndex(items),normalizeEntry({type:'assistant',uuid:'a',message:{id:'m',model:'claude-fable-5-1',stop_reason:'end_turn',content:[{type:'text',text:'Answer'}]}}))
  expect(responseModels(items)).toEqual({models:['claude-fable-5-1'],scope:'response'})
})
it('retains different models per response through a persisted cross-engine journal',()=>{
  const dir=mkdtempSync(join(tmpdir(),'apex-model-provenance-'))
  try {
    const items:Item[]=[{kind:'user',id:'u1',text:'First'},{kind:'text',id:'a1',text:'Claude answer',phase:'final',model:'claude-opus-5-5'},{kind:'user',id:'u2',text:'Now use Codex'},{kind:'text',id:'a2',text:'Codex answer',phase:'final',model:'gpt-6.1-sol'}]
    new ConversationJournal(dir).seed('conversation',items)
    const turns=conversationTurns(new ConversationJournal(dir).read('conversation'),false)
    expect(turns.map(turn=>turn.models?.models)).toEqual([['claude-opus-5-5'],['gpt-6.1-sol']])
  }finally{rmSync(dir,{recursive:true,force:true})}
})
it('prefers main-message models over turn accounting that includes subagents',()=>{
  const usage={...tokenWithModel(zeroTokens(),'claude-haiku-4-5'),includesSubagents:true}
  expect(responseModels([{kind:'text',id:'a',text:'Main',model:'claude-opus-5-5'}],usage)).toEqual({models:['claude-opus-5-5'],scope:'response'})
  expect(responseModels([],usage)).toEqual({models:['claude-haiku-4-5'],scope:'turn'})
  expect(normalizeEntry({type:'assistant',isSidechain:true,message:{model:'claude-haiku-4-5',content:[{type:'text',text:'Subagent'}]}})).toEqual([])
})
it('can identify streaming responses from native per-message usage without guessing unknown history',()=>{
  const usage=tokenWithModel(zeroTokens(),'claude-fable-5-1')
  expect(responseModels([{kind:'usage',id:'usage:m',usage}])).toEqual({models:['claude-fable-5-1'],scope:'response'})
  expect(responseModels([{kind:'text',id:'old',text:'Old answer'}])).toEqual({models:[],scope:'unknown'})
  expect(responseModels([{kind:'text',id:'bad',text:'Bad',model:'<synthetic>'}])).toEqual({models:[],scope:'unknown'})
})
it('uses the Codex item or its recorded turn model, never a later selection',()=>{
  expect(codexItem({id:'a',type:'agentMessage',text:'Answer',phase:'final_answer'},true,undefined,'gpt-6.1-sol')[0]).toMatchObject({model:'gpt-6.1-sol'})
  expect(codexItem({id:'a',type:'agentMessage',text:'Answer',model:'gpt-6.1'},true,undefined,'gpt-6.1-sol')[0]).toMatchObject({model:'gpt-6.1'})
  expect(codexItem({id:'tool',type:'collabAgentToolCall',model:'another-model'})[0]).not.toHaveProperty('model')
})
