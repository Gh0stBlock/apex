/// <reference types="node" />
// @vitest-environment jsdom
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterAll,afterEach,beforeAll,beforeEach,expect,it,vi} from 'vitest'
import type {ConversationSnapshot,Item,RelaisEvent,SessionStatus} from '../../src/shared/types'

let root:Root,host:HTMLDivElement,view:ConversationSnapshot,count=0
let store:typeof import('../../src/renderer/src/store'),Conversation:typeof import('../../src/renderer/src/components/Conversation')['Conversation']
const listeners:((value:RelaisEvent)=>void)[]=[],emit=(value:RelaisEvent)=>listeners.forEach(listener=>listener(value))
const session=(id:string)=>({id,title:id,cwd:'/work',accountId:'alpha',pinned:false,archived:false,lastActivityAt:1,source:'relais',hasTranscript:true,status:'idle',heldElsewhere:false})
const api:Record<string,unknown>={
  boot:async()=>({prefs:{setupCompleted:true,language:'en',defaultAccountId:'alpha',defaultModel:'default',defaultEffort:'high',defaultMode:'default',recentCwds:[],modules:{}},accounts:[{id:'alpha',label:'Alpha',letter:'A',kind:'cli',configDir:null,color:'#788C5D',loggedIn:true}],sessions:[1,2,3,4].map(n=>session(`super-${n}`)),projects:[],dataDir:'/fixture'}),
  onEvent:(listener:typeof emit)=>{listeners.push(listener);return()=>{}},open:async()=>view,cloudTasks:async()=>({tasks:[]}),localServersBatch:async()=>({})
}
beforeAll(async()=>{
  Object.defineProperty(window,'relais',{value:new Proxy(api,{get:(target,key)=>key in target?target[key as string]:async()=>undefined}),configurable:true})
  store=await import('../../src/renderer/src/store');({Conversation}=await import('../../src/renderer/src/components/Conversation'))
  await store.boot()
},60_000)
afterAll(()=>{delete (window as any).relais})
beforeEach(()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  vi.stubGlobal('IntersectionObserver',class {observe(){} disconnect(){}})
  vi.stubGlobal('ResizeObserver',class {observe(){} disconnect(){}})
  Object.defineProperty(HTMLElement.prototype,'scrollIntoView',{configurable:true,value:()=>{}})
  host=document.createElement('div');document.body.append(host);root=createRoot(host)
})
afterEach(async()=>{await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals()})

const mail=(from:string,body:string)=>`[Message from Apex conversation: ${from}]\nSource: apex://conversation/w1\n\n${body}`
const user=(id:string,text:string,extra:object={}):Item=>({id,kind:'user',text,timestamp:Date.now(),delivery:'sent',...extra})
const tools=(id:string,count:number,errors=0):Item[]=>Array.from({length:count},(_,i)=>({id:`${id}-${i}`,kind:'tool',name:'Read',input:{file_path:`/work/${id}-${i}.md`},isError:i<errors,done:true}))
const exchange=(id:string,body:string,count:number,errors=0):Item[]=>[user(id,mail(`Worker ${id}`,body),{}),...tools(id,count,errors)]
const reply=(id:string,text:string):Item=>({id,kind:'text',text,phase:'final'})

async function open(items:Item[],status:SessionStatus='idle') {
  const id=`super-${++count}`
  view={id,items,hiddenBefore:0,status,draft:null,pending:[],limit:null} as unknown as ConversationSnapshot
  await act(async()=>store.select(id))
  await act(async()=>root.render(<Conversation sessionId={id}/>))
  return id
}
/** What is on screen, line by line, in reading order. */
const lines=()=>[...host.querySelectorAll<HTMLElement>('.messages .traffic-toggle, .messages .process-head, .messages .bubble, .messages .notice, .messages .msg.assistant .md')].filter(line=>!line.closest('[hidden]')).map(line=>line.textContent)
const toggles=(text:string)=>[...host.querySelectorAll<HTMLButtonElement>('.traffic-toggle')].find(button=>button.textContent?.includes(text) && !button.closest('[hidden]'))!
const click=(element:HTMLElement)=>act(async()=>element.click())

it('folds consecutive exchanges into one line and never what is addressed to the user',async()=>{
  await open([
    user('typed','Where are we?'),...tools('typed',5),reply('r1','Two are complete.'),
    ...exchange('a','Folder complete.',4),...exchange('b','Deadline moved.',6,1),...exchange('c','Received.',2),...exchange('d','Archive too big.',5,1),
    reply('r2','One archive is too big.'),
    ...exchange('e','All done.',1),{id:'failed',kind:'notice',tone:'error',text:'The account is signed out.'}
  ])
  expect(lines()).toEqual([
    'Where are we?',expect.stringContaining('5 actions'),'Two are complete.',
    '4 messages from other conversations· 17 actions · 2 errors','One archive is too big.',
    expect.stringContaining('Worker eAll done.· 1 action'),'The account is signed out.'
  ])
  const run=toggles('4 messages')
  expect(run.getAttribute('aria-expanded')).toBe('false')
  await click(run)
  expect(run.getAttribute('aria-expanded')).toBe('true')
  expect(lines().slice(3,8)).toEqual([expect.stringContaining('4 messages'),expect.stringContaining('Worker aFolder complete.· 4 actions'),expect.stringContaining('6 actions · 1 error'),expect.stringContaining('Worker c'),expect.stringContaining('Worker d')])
  await click(run)
  expect(lines()).toHaveLength(7)
})

it('unfolds one message to its text, its model and its actions',async()=>{
  await open([...exchange('a','Folder complete.\nSecond line.',3),{id:'a-u',kind:'usage',usage:{input:1,output:986,cacheRead:0,cacheWrite:0,total:987,byModel:{'claude-opus-5-6':{input:1,output:986,cacheRead:0,cacheWrite:0,total:987}}}}])
  expect(host.querySelector('.process')).toBeNull()
  expect(host.querySelector('.traffic-work')?.getAttribute('title')).toBe('Opus 5.6 · 986 tokens')
  await click(toggles('Worker a'))
  expect(host.querySelector<HTMLElement>('.traffic-body')?.hidden).toBe(false)
  const work=host.querySelector<HTMLButtonElement>('.process.quiet .process-head')!
  expect(work.textContent).toContain('Opus 5.6');expect(work.textContent).toContain('986 tokens');expect(work.textContent).toContain('3 actions')
  await click(work)
  expect(host.querySelectorAll('.process-body .tool')).toHaveLength(3)
})

it('keeps the turn at work in sight and what the reader opened, then folds the rest when it ends',async()=>{
  const items=[...exchange('a','First.',2),...exchange('b','Second.',3),user('typed','Is it sent?',{delivery:'queued'})]
  const id=await open(items,'running')
  expect(lines()).toEqual([expect.stringContaining('Worker aFirst.· 2 actions'),expect.stringContaining('Worker bSecond.'),expect.stringMatching(/^Process.*3 actions/),'Is it sent?Waiting'])
  expect(host.querySelector('.process-progress')).toBeNull()
  await click(toggles('Worker b'))
  await act(async()=>emit({type:'session',sessionId:id,event:{type:'status',status:'idle'}}))
  expect(lines()).toEqual([expect.stringContaining('2 messages from other conversations· 5 actions'),expect.stringContaining('Worker b'),expect.stringMatching(/^Process/),'Is it sent?Waiting'])
  await click(toggles('Worker b'))
  expect(lines()).toEqual([expect.stringContaining('2 messages'),'Is it sent?Waiting'])
})

it('finds a word inside a folded run and shows the message that has it',async()=>{
  await open([...exchange('a','First.',1),...exchange('b','The deposit slip is ready.',1),...exchange('c','Third.',1)])
  expect(lines()).toHaveLength(1)
  await act(async()=>window.dispatchEvent(new Event('apex:conversation-find')))
  const input=host.querySelector<HTMLInputElement>('#conversation-find-input')!
  await act(async()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,'deposit');input.dispatchEvent(new Event('input',{bubbles:true}))})
  expect(host.querySelector('.conv-find-count')?.textContent).toBe('1 / 1')
  expect(lines()[0]).toContain('3 messages');expect(lines()[1]).toContain('Worker b')
  expect(host.querySelector<HTMLElement>('[data-message-id="b"] .traffic-body')?.hidden).toBe(false)
})
