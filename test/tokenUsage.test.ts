import {describe, expect, it} from 'vitest'
import {applyPatches, normalizeEntry} from '../src/shared/transcript'
import {conversationTurns} from '../src/shared/process'
import {antigravityTokens, antigravityTranscriptTokens, claudeModelTokens, claudeTokens, codexTokens, maxTokens,tokenDelta, zeroTokens} from '../src/shared/tokenUsage'
import type {Item} from '../src/shared/types'

describe('reported token counts', () => {
  it('counts Claude cache reads and writes separately from new input', () => {
    expect(claudeTokens({input_tokens: 120, output_tokens: 80, cache_read_input_tokens: 10000, cache_creation_input_tokens: 500})).toEqual({input:120,output:80,cacheRead:10000,cacheWrite:500,total:10700})
    expect(claudeTokens({})).toBeUndefined()
    expect(claudeTokens(null)).toBeUndefined()
  })
  it('deduplicates parallel assistant blocks by model message ID', () => {
    const items: Item[] = [{id:'user',kind:'user',text:'Go'}], index=new Map([['user',0]])
    for (const uuid of ['a','b','c']) applyPatches(items,index,normalizeEntry({type:'assistant',uuid,message:{id:'same-api-call',usage:{input_tokens:100,output_tokens:1},content:[{type:'tool_use',id:`tool-${uuid}`,name:'Read',input:{}}]}}))
    expect(items.filter(item=>item.kind==='usage')).toHaveLength(1)
    expect(conversationTurns(items,true)[0].usage?.total).toBe(101)
  })
  it('does not replace streamed output counts with a trailing placeholder', () => {
    const items:Item[]=[], index=new Map<string,number>()
    applyPatches(items,index,[{id:'usage:m',kind:'usage',usage:{input:10,output:900,cacheRead:500,cacheWrite:0,total:1410,partial:true}}])
    applyPatches(items,index,normalizeEntry({type:'assistant',message:{id:'m',usage:{input_tokens:10,output_tokens:1,cache_read_input_tokens:500},content:[{type:'text',text:'Done'}]}}))
    expect(conversationTurns(items,false)[0].usage?.total).toBe(1410)
  })
  it('uses a per-turn delta of cumulative model totals, including nested models', () => {
    const before=claudeModelTokens({opus:{inputTokens:100,outputTokens:20,cacheReadInputTokens:1000}})!
    const after=claudeModelTokens({opus:{inputTokens:140,outputTokens:50,cacheReadInputTokens:2000},haiku:{inputTokens:80,outputTokens:60,cacheCreationInputTokens:120}})!
    expect(tokenDelta(after,before)).toMatchObject({input:120,output:90,cacheRead:1000,cacheWrite:120,total:1330,byModel:{opus:{input:40,output:30,total:1070},haiku:{input:80,output:60,cacheWrite:120,total:260}}})
    expect(tokenDelta(zeroTokens(),before)).toBeUndefined()
  })
  it('does not double count Codex cached input or reasoning output', () => {
    expect(codexTokens({inputTokens:1000,cachedInputTokens:800,outputTokens:200,reasoningOutputTokens:150,totalTokens:1200})).toEqual({input:200,output:200,cacheRead:800,cacheWrite:0,total:1200})
    expect(codexTokens({input_tokens:1000,cached_input_tokens:800,output_tokens:200},'gpt-6.3-astra')).toEqual({input:200,output:200,cacheRead:800,cacheWrite:0,total:1200,byModel:{'gpt-6.3-astra':{input:200,output:200,cacheRead:800,cacheWrite:0,total:1200}}})
    expect(codexTokens({inputTokens:1,cachedInputTokens:2,outputTokens:0})).toBeUndefined()
    expect(codexTokens({inputTokens:-1,outputTokens:10})).toBeUndefined()
    expect(codexTokens({inputTokens:10,cachedInputTokens:-1,outputTokens:10})).toBeUndefined()
    expect(codexTokens(null)).toBeUndefined()
  })
  it('parses Antigravity ACP and transcript token counts with model attribution and rejects invalid shapes', () => {
    expect(antigravityTokens({inputTokens:100,outputTokens:20,cachedReadTokens:25,thoughtTokens:10,totalTokens:130},'gemini-4-neon')).toEqual({
      input:75,output:30,cacheRead:25,cacheWrite:0,total:130,
      byModel:{'gemini-4-neon':{input:75,output:30,cacheRead:25,cacheWrite:0,total:130}}
    })
    expect(antigravityTokens({inputTokens:100,outputTokens:20,cachedReadTokens:20,thoughtTokens:20,totalTokens:140})).toBeUndefined()
    expect(antigravityTokens({inputTokens:100,outputTokens:20,totalTokens:999})).toBeUndefined()
    expect(antigravityTokens(undefined)).toBeUndefined()
    expect(antigravityTranscriptTokens({input_tokens:2642,cache_read_tokens:30941,output_tokens:369},'gemini-4-carbon')).toEqual({
      input:2642,output:369,cacheRead:30941,cacheWrite:0,total:33952,
      byModel:{'gemini-4-carbon':{input:2642,output:369,cacheRead:30941,cacheWrite:0,total:33952}}
    })
    expect(antigravityTranscriptTokens({input_tokens:-1,output_tokens:10},'gemini-4-carbon')).toBeUndefined()
    expect(antigravityTranscriptTokens({},'gemini-4-carbon')).toBeUndefined()
  })
  it('lets the completed turn override partial per-step samples without hiding its final answer', () => {
    const complete={input:200,output:100,cacheRead:10000,cacheWrite:0,total:10300,includesSubagents:true}
    const [turn]=conversationTurns([{id:'u',kind:'user',text:'Go',tokenUsage:complete},{id:'usage:m',kind:'usage',usage:{...zeroTokens(),input:50,total:50,partial:true}},{id:'final',kind:'text',text:'Done',phase:'final'}],false)
    expect(turn.usage).toEqual(complete)
    expect(turn.messages.map(item=>item.id)).toEqual(['final'])
  })
  it('keeps a whole-turn sample visible when the user prompt was cut from history', () => {
    const complete={input:100,output:200,cacheRead:3000,cacheWrite:0,total:3300}
    const [turn]=conversationTurns([{id:'usage:a',kind:'usage',usage:{...zeroTokens(),input:1,total:1}},{id:'usage:turn:u',kind:'usage',wholeTurn:true,usage:complete}],true)
    expect(turn.usage).toEqual(complete)
  })
  it('keeps native model identities and consistent totals through streamed deltas and repeated final samples',()=>{
    const model='claude-opus-5-5'
    const start=claudeTokens({input_tokens:100,cache_read_input_tokens:1000,output_tokens:1},model)!
    const streamed=maxTokens(start,claudeTokens({output_tokens:900},model)!)
    expect(streamed.byModel?.[model]).toEqual({input:100,output:900,cacheRead:1000,cacheWrite:0,total:2000})
    const trailing=claudeTokens({input_tokens:100,cache_read_input_tokens:1000,output_tokens:1},model)!
    expect(maxTokens(streamed,trailing).byModel?.[model].output).toBe(900)
    const normalized=normalizeEntry({type:'assistant',message:{id:'native',model,usage:{input_tokens:100,output_tokens:20},content:[{type:'text',text:'Final'}]}})
    expect((normalized.find(item=>item.kind==='usage')?.usage as any).byModel[model].output).toBe(20)
  })
})
