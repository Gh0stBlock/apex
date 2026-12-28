import {describe,expect,it} from 'vitest'
import {conversationTurns} from '../src/shared/process'
import {RESUME_INTERRUPTED_PROMPT} from '../src/shared/recovery'
import {sentMessage,trafficRuns} from '../src/shared/traffic'
import type {Item} from '../src/shared/types'

const mail=(from:string,body='Done.')=>`[Message from Apex conversation: ${from}]\nSource: apex://conversation/${from.toLowerCase()}\n\n${body}`
const user=(id:string,text:string,extra:object={}):Item=>({id,kind:'user',text,...extra})
const tool=(id:string,isError=false):Item=>({id,kind:'tool',name:'Read',input:{},isError,done:true})
const reply=(id:string):Item=>({id,kind:'text',text:'For you',phase:'final'})
const note=(id:string,body?:string):Item=>({id,kind:'notice',tone:'info',fromConversation:'w',text:mail('W',body)})
const runs=(items:Item[],working=false,background?:string)=>{
  const found=trafficRuns(conversationTurns(items,working),turn=>turn.active || turn.id===background)
  return [...new Set(found.values())].map(run=>run.ids)
}

describe('runs of messages nobody typed',()=>{
  it('folds consecutive exchanges and adds up their work',()=>{
    const turns=conversationTurns([user('a',mail('One')),tool('a1'),tool('a2',true),user('b',mail('Two')),tool('b1'),user('c',mail('One')),tool('c1',true)],false)
    const found=trafficRuns(turns,()=>false),run=found.get('b')!
    expect(run).toEqual({ids:['a','b','c'],senders:['One','Two'],relayed:true,actions:4,errors:2})
    expect(found.get('a')).toBe(run)
  })
  it('leaves a single message on its own line',()=>expect(runs([user('a',mail('One')),tool('a1')])).toEqual([]))
  it('closes a run at a reply, a warning and anything the user typed',()=>{
    expect(runs([user('a',mail('A')),user('b',mail('B')),reply('r'),user('c',mail('C')),user('d',mail('D'))])).toEqual([['a','b'],['c','d']])
    expect(runs([user('a',mail('A')),{id:'w',kind:'notice',tone:'error',text:'Sign in again'},user('b',mail('B'))])).toEqual([])
    expect(runs([user('a',mail('A')),user('typed','And this one?'),tool('t'),user('b',mail('B'))])).toEqual([])
  })
  it('keeps the turn at work, unconfirmed messages and requests for attention out of any run',()=>{
    const three=[user('a',mail('A')),user('b',mail('B')),user('c',mail('C')),tool('c1')]
    expect(runs(three,true)).toEqual([['a','b']])
    expect(runs(three,false,'c')).toEqual([['a','b']])
    expect(runs([user('a',mail('A')),user('b',mail('B'),{delivery:'unconfirmed'}),user('c',mail('C'),{delivery:'queued'})])).toEqual([])
    expect(runs([user('a',mail('A')),user('b',mail('B','Checked.\n[ATTENTION] The payment needs your approval.')),user('c',mail('C'))])).toEqual([])
  })
  it('includes messages received while a question was open, after the work the user started',()=>
    expect(runs([user('typed','Go'),tool('t'),note('n1'),note('n2'),reply('r'),note('n3'),note('n4','[ATTENTION] Look')])).toEqual([['n1','n2']]))
  it('reads each item once and recognizes routines in both languages',()=>{
    const item=user('r','[Apex routine: Morning check]\nDue 25/12/2026, 07:00, sent 25/12/2026, 07:00.\n\nCheck the mailbox.')
    expect(sentMessage(item)).toMatchObject({kind:'routine',title:'Morning check',preview:'Check the mailbox.'})
    expect(sentMessage(item)).toBe(sentMessage(item))
    expect(sentMessage(user('f','[Routine Apex : Tri du matin]\nPrévue le 25/12/2026.\n\nTrie.'))).toMatchObject({kind:'routine',title:'Tri du matin'})
  })
  it('folds what Apex sent to continue the work with the rest, and names only real senders',()=>{
    const resume=user('b',RESUME_INTERRUPTED_PROMPT,{resumeRequest:true,delivery:'sent'})
    expect(sentMessage(resume)).toMatchObject({kind:'resume',reason:'interrupted'})
    const found=trafficRuns(conversationTurns([user('a',mail('One')),tool('a1'),resume,tool('b1')],false),()=>false)
    expect(found.get('b')).toEqual({ids:['a','b'],senders:['One'],relayed:false,actions:2,errors:0})
    expect(runs([user('a',mail('One')),user('b',RESUME_INTERRUPTED_PROMPT,{resumeRequest:true,delivery:'unconfirmed'})])).toEqual([])
  })
})
