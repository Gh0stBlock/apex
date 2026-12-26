import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import type {RelaisEvent,SessionSummary} from '../src/shared/types'
import {DEFAULT_PREFS} from '../src/main/store'
import {ViewRevisions} from '../src/main/viewRevisions'
import {WindowFeed} from '../src/main/windowFeed'

type Store=typeof import('../src/renderer/src/store')
const row=(n:number,patch:Partial<SessionSummary>={})=>({id:'c'+n,title:'Conversation '+n,cwd:'/work',status:'idle',unread:false,lastActivityAt:1000-n,...patch}) as SessionSummary

beforeEach(()=>{vi.stubGlobal('location',{search:''})})
afterEach(()=>{vi.unstubAllGlobals();vi.resetModules()})

/** One window: its own copy of the page store, fed through `emit` the way the main process feeds it. */
async function open(sessions:SessionSummary[]) {
  let event!:(value:RelaisEvent)=>void
  const resend=vi.fn(async()=>undefined),holds=vi.fn(async(_ids:string[])=>undefined),opened:string[]=[]
  vi.resetModules()
  vi.stubGlobal('window',{setTimeout,clearTimeout,relais:{onEvent:(callback:typeof event)=>{event=callback},setActive:async()=>undefined,resendCatalog:resend,holdsConversations:holds,open:async(id:string)=>{opened.push(`${id} held ${holds.mock.lastCall?.[0]}`);return {id,items:[],hiddenBefore:0,status:'idle',draft:null,pending:[],limit:null}},
    boot:async()=>structuredClone({prefs:DEFAULT_PREFS,projects:[],sessions,accounts:[],dataDir:'/fixture'})}})
  const store:Store=await import('../src/renderer/src/store')
  await store.boot()
  return {store,resend,holds,opened,send:(value:RelaisEvent)=>event(structuredClone(value))}
}
const view=({store}:{store:Store})=>{const {sessions,statuses,unread,backgrounds}=store.getState();return {sessions,statuses,unread,backgrounds}}

it('shows the same list whether a window receives the whole one or only what changed',async()=>{
  let seed=7
  const next=(max:number)=>{seed=(seed*1103515245+12345)%2147483648;return Math.floor(seed/2147483648*max)}
  const revisions=new ViewRevisions(),lists=new WindowFeed<object>(),target={}
  let list=Array.from({length:30},(_,n)=>row(n)),created=30,clock=2000
  const first=list.map(summary=>revisions.summary(summary)),whole=await open(first),changes=await open(first)
  lists.booted(target,first)
  for(let step=0;step<400;step++) {
    const at=next(list.length),current=list[at]
    switch(next(7)) {
      case 0:list=[{...current,lastActivityAt:++clock},...list.filter(item=>item!==current)];break
      case 1:list=list.map(item=>item===current?{...item,unread:!item.unread}:item);break
      case 2:list=list.map(item=>item===current?{...item,background:item.background?undefined:{count:1,tasks:[]} as never}:item);break
      case 3:list=[row(created++,{lastActivityAt:++clock}),...list];break
      case 4:if(list.length>5)list=list.filter(item=>item!==current);break
      default: { // an engine event reaches the window before the list that describes it
        const status=next(2)?'running':'idle' as const
        const event={type:'session',sessionId:current.id,event:{type:'status',status},revision:revisions.next(current.id)} as RelaisEvent
        whole.send(event);changes.send(event)
        list=list.map(item=>item===current?{...item,status}:item)
      }
    }
    const sessions=list.map(summary=>revisions.summary(summary))
    whole.send({type:'catalog',sessions});changes.send(lists.event(target,{type:'catalog',sessions})!)
    expect(view(changes),`step ${step}`).toEqual(view(whole))
    expect(changes.store.getState().sessions.map(item=>item.id)).toEqual(list.map(item=>item.id))
  }
  expect(changes.resend).not.toHaveBeenCalled()
})

it('keeps every untouched row and map as they are, so the sidebar redraws one row',async()=>{
  const list=Array.from({length:200},(_,n)=>row(n,{revision:1})),window=await open(list),before=window.store.getState()
  window.send({type:'catalog-changes',upsert:[{at:3,summary:{...list[3],title:'Renamed',revision:2}}],remove:[],total:200})
  const after=window.store.getState()
  expect(after.sessions[3].title).toBe('Renamed')
  expect(after.sessions.filter((item,index)=>item!==before.sessions[index])).toHaveLength(1)
  expect([after.statuses,after.unread,after.backgrounds]).toEqual([before.statuses,before.unread,before.backgrounds])
  expect(after.unread).toBe(before.unread);expect(after.statuses).toBe(before.statuses);expect(after.backgrounds).toBe(before.backgrounds)
})

it('asks once for the whole list when a change does not fit, then shows it',async()=>{
  const window=await open([row(0),row(1)])
  const wrong:RelaisEvent={type:'catalog-changes',upsert:[{at:7,summary:row(9)}],remove:[],total:9}
  window.send(wrong);window.send(wrong)
  expect(window.resend).toHaveBeenCalledTimes(1)
  expect(window.store.getState().sessions).toHaveLength(2)
  window.send({type:'catalog',sessions:[row(5),row(6),row(7)]})
  expect(window.store.getState().sessions.map(item=>item.id)).toEqual(['c5','c6','c7'])
  window.send({type:'catalog-changes',upsert:[],remove:['c6'],total:2})
  expect(window.store.getState().sessions.map(item=>item.id)).toEqual(['c5','c7'])
})

it('says which conversations it holds before it asks for one, and only when that changes',async()=>{
  const window=await open([row(0),row(1)])
  expect(window.holds.mock.calls).toEqual([[[]]])
  await window.store.select('c1')
  expect(window.opened).toEqual(['c1 held c1'])
  for(let n=0;n<20;n++)window.send({type:'session',sessionId:'c1',event:{type:'draft',text:'Fictional '+n,thinking:false}})
  expect(window.store.getState().convs.c1.draft).toBe('Fictional 19')
  expect(window.holds.mock.calls).toEqual([[[]],[['c1']]])
})
