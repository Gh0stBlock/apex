import { describe, expect, it } from 'vitest'
import { conversationTurns, RETRY_NOTICE, stabilizeTurns } from '../src/shared/process'
import type { Item } from '../src/shared/types'

describe('User-facing timeline and collapsed process', () => {
  const user: Item = {id: 'u', kind: 'user', text: 'Do it'}
  const step: Item = {id: 'step:0', kind: 'text', text: 'I am reading the files', phase: 'progress'}
  const tool: Item = {id: 'read', kind: 'tool', name: 'Read', input: {}, done: true}
  it('keeps the final reply and errors visible while grouping commentary and tools', () => {
    const error: Item = {id: 'err', kind: 'notice', tone: 'error', text: 'Action needed'}
    const final: Item = {id: 'final', kind: 'text', text: 'Done', phase: 'final'}
    const [turn] = conversationTurns([user, step, tool, error, final], false)
    expect(turn.process.map((item) => item.id)).toEqual(['step:0', 'read'])
    expect(turn.messages.map((item) => item.id)).toEqual(['err', 'final'])
  })
  it('does not promote a live progress message to a final answer', () => {
    const [turn] = conversationTurns([user, {id: 'stream', kind: 'text', text: 'Working'}], true)
    expect(turn.active).toBe(true)
    expect(turn.messages).toEqual([])
    expect(turn.process).toHaveLength(1)
  })
  it('restores multi-block final messages in old histories and separates turns', () => {
    const turns = conversationTurns([user, step, tool, {id: 'final:0', kind: 'text', text: 'First'}, {id: 'final:1', kind: 'text', text: 'Second'}, {id: 'u2', kind: 'user', text: 'Next'}, {id: 'next', kind: 'text', text: 'Running'}], true)
    expect(turns[0].messages.map((item) => item.id)).toEqual(['final:0', 'final:1'])
    expect(turns[1].active).toBe(true)
    expect(turns[1].messages).toEqual([])
  })
  it('keeps ongoing tool output with its original turn while photos and follow-up messages are queued',()=>{
    const turns=conversationTurns([user,step,{id:'photo',kind:'user',text:'',images:1,delivery:'queued'},{id:'followup',kind:'user',text:'Received?',delivery:'queued'},tool,{id:'more',kind:'text',text:'Still researching',phase:'progress'}],true)
    expect(turns[0].active).toBe(true)
    expect(turns[0].process.map(item=>item.id)).toEqual(['step:0','read','more'])
    expect(turns.slice(1).map(turn=>turn.user?.id)).toEqual(['photo','followup'])
    expect(turns.slice(1).every(turn=>!turn.active && !turn.process.length)).toBe(true)
  })
  it('keeps an older unconfirmed prompt before a later confirmed prompt without lending it that reply',()=>{
    const turns=conversationTurns([user,{id:'uncertain',kind:'user',text:'Earlier send',delivery:'unconfirmed'},{id:'later',kind:'user',text:'Later request'},{id:'reply',kind:'text',text:'Later reply',phase:'final'}],false)
    expect(turns.map(turn=>turn.id)).toEqual(['u','uncertain','later'])
    expect(turns[1].messages).toEqual([]);expect(turns[2].messages.map(item=>item.id)).toEqual(['reply'])
  })
  it('assigns a delayed whole-turn usage update to its actual prompt, not the newest turn',()=>{
    const usage={input:1,output:2,cacheRead:0,cacheWrite:0,total:3}
    const turns=conversationTurns([user,{id:'next',kind:'user',text:'Next'},{id:'usage:turn:u',kind:'usage',wholeTurn:true,usage}],false)
    expect(turns[0].usage).toEqual(usage);expect(turns[1].usage).toBeUndefined()
  })
  it('stabilizes unchanged prior turns across streamed updates so memoized Process rows keep reference identity',()=>{
    const final: Item = {id: 'final', kind: 'text', text: 'Done', phase: 'final'}
    const firstItems: Item[] = [user, step, tool, final, {id: 'u2', kind: 'user', text: 'Second'}]
    const first = stabilizeTurns([], conversationTurns(firstItems, true))
    const nextItems: Item[] = [...firstItems, {id: 't2', kind: 'tool', name: 'Read', input: {}, done: false}]
    const next = stabilizeTurns(first, conversationTurns(nextItems, true))
    expect(next[0]).toBe(first[0])
    expect(next[0].process).toBe(first[0].process)
    expect(next[1]).not.toBe(first[1])
    expect(stabilizeTurns(next, conversationTurns(nextItems, true))).toBe(next)
  })
  it('invalidates stabilized turn identity when usage model attribution changes with identical totals',()=>{
    const plain={input:100,output:50,cacheRead:0,cacheWrite:0,total:150}
    const attributed={...plain,byModel:{'gemini-4-neon':{...plain}}}
    const before=stabilizeTurns([],conversationTurns([{...user,tokenUsage:plain}],false))
    const after=stabilizeTurns(before,conversationTurns([{...user,tokenUsage:attributed}],false))
    expect(after[0]).not.toBe(before[0])
    expect(after[0].usage?.byModel).toEqual({'gemini-4-neon':plain})
  })
  it('keeps a retry in sight only while nothing has followed it',()=>{
    const retry=(id:string):Item=>({id,kind:'notice',tone:'warn',text:`${RETRY_NOTICE} : 529 Overloaded`})
    const shown=(items:Item[],working:boolean)=>conversationTurns([user,...items],working)[0].messages.map(item=>item.id)
    expect(shown([step,retry('r1'),retry('r2')],true)).toEqual(['r2'])
    expect(shown([retry('r1'),tool],true)).toEqual([])
    expect(shown([step,retry('r1')],false)).toContain('r1')
    // Stopped without a reply: the retry may be the reason. With one, it is over.
    expect(shown([retry('r1'),retry('r2'),tool],false)).toEqual(['r2'])
    expect(shown([retry('r1'),tool,{id:'t',kind:'text',text:'Done.'}],false)).toEqual(['t'])
    expect(shown([retry('r1'),{id:'w',kind:'notice',tone:'warn',text:'Low disk space'},tool],false)).toEqual(['r1','w'])
    const failed:Item={id:'e',kind:'notice',tone:'error',text:'Sign in again'}
    expect(shown([retry('r1'),tool,failed],false)).toEqual(['e'])
    expect(conversationTurns([user,retry('r1'),tool],true)[0].process.map(item=>item.id)).toEqual(['r1','read'])
  })
})
