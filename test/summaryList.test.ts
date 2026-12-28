import {expect,it} from 'vitest'
import {SummaryList} from '../src/main/summaryList'
import {WindowFeed} from '../src/main/windowFeed'
import {applyCatalogChanges,catalogChanges} from '../src/shared/catalogChanges'
import type {SessionRecord} from '../src/main/store'
import type {RelaisEvent,SessionSummary} from '../src/shared/types'

type ListMessage=Extract<RelaisEvent,{type:'catalog'|'catalog-changes'}>
const sent=(feed:WindowFeed<object>,window:object,sessions:SessionSummary[])=>feed.event(window,{type:'catalog',sessions}) as ListMessage
const id=(n:number)=>`c${String(n).padStart(4,'0')}`
/** Repeatable pseudo-random numbers: a failure names its seed. */
function random(seed:number) {return (max:number)=>{seed=(seed*1103515245+12345)%2147483648;return Math.floor(seed/2147483648*max)}}

/** A small world with every input a summary reads: records, live engine state, group links and a shared version. */
function world(count:number) {
  const records:Record<string,SessionRecord>={},live=new Map<string,number>(),state={version:0,suffix:''}
  for(let n=0;n<count;n++)records[id(n)]={createdInRelais:true,title:'Conversation '+n,lastActivityAt:1000-n}
  const one=(key:string,links?:ReadonlyMap<string,string>):SessionSummary|undefined=>{
    const record=records[key]
    if(!record || record.deleted)return undefined
    return {id:key,title:record.title+state.suffix,lastActivityAt:record.lastActivityAt,unread:record.unread===true,...(live.has(key)?{lastSignalAt:live.get(key)}:{}),...(links?.has(key)?{coordinatorId:links.get(key)}:{})} as SessionSummary
  }
  const build=()=>{
    const links=new Map(Object.entries(records).flatMap(([key,record])=>record.coordinatorId && !record.deleted?[[key,record.coordinatorId] as const]:[]))
    return {list:Object.keys(records).flatMap(key=>one(key,links) ?? []).sort((a,b)=>b.lastActivityAt-a.lastActivityAt),links}
  }
  return {records,live,state,build,one,patch:(key:string,patch:SessionRecord)=>{records[key]={...records[key],...patch}},
    list:new SummaryList({build,one,records:()=>records,inputs:()=>[state.version],live:()=>live.keys()})}
}

it('gives exactly the list a full computation gives, whatever changed',()=>{
  for(let seed=1;seed<=40;seed++) {
    const next=random(seed),w=world(60)
    let clock=2000,created=60
    for(let step=0;step<120;step++) {
      for(let change=next(3);change>=0;change--) {
        const key=id(next(created))
        if(!w.records[key])continue
        switch(next(11)) {
          case 0:case 1:w.live.set(key,++clock);break
          case 2:w.live.delete(key);break
          case 3:case 4:w.patch(key,{lastActivityAt:++clock});break
          case 5:w.patch(key,{title:'Renamed '+clock});break
          case 6:w.patch(key,{coordinatorId:next(2)?id(next(created)):undefined});break
          case 7:w.patch(key,{deleted:next(2)===1});break
          case 8:w.records[id(created++)]={createdInRelais:true,title:'New',lastActivityAt:++clock};break
          case 9:w.patch(key,{lastActivityAt:1000-next(60)});break // the same date as another conversation
          case 10:delete w.records[key];break
        }
      }
      if(!next(20)){w.state.suffix+='!';w.state.version++}
      const {list,byId}=w.list.read(),expected=w.build().list
      expect(list,`seed ${seed}, step ${step}`).toEqual(expected)
      expect(expected.every(summary=>byId.get(summary.id)===list.find(item=>item.id===summary.id))).toBe(true)
    }
  }
})

it('computes only the conversations at work, not the whole list, for each change',()=>{
  const w=world(5000)
  for(let n=0;n<30;n++)w.live.set(id(n),0)
  w.list.read()
  const before={...w.list.work},untouched=w.list.read().byId.get(id(4000))
  for(let step=1;step<=100;step++) {
    w.live.set(id(step%30),step);w.patch(id(step),{lastActivityAt:2000+step})
    w.list.read()
  }
  expect(w.list.work.builds-before.builds).toBe(0)
  expect((w.list.work.summaries-before.summaries)/101).toBeLessThanOrEqual(31)
  expect(w.list.read().byId.get(id(4000))).toBe(untouched)
  w.list.reset();w.list.read()
  expect(w.list.work.builds-before.builds).toBe(1)
})

it('builds one coordination tree per unchanged list, including cold empty state, and invalidates on change',()=>{
  const empty=world(0)
  expect(empty.list.coordinationTree().children.size).toBe(0)
  expect(empty.list.coordinationTree().children.size).toBe(0)
  expect(empty.list.work.trees).toBe(1)

  const w=world(200)
  w.patch(id(1),{coordinatorId:id(0)})
  const first=w.list.coordinationTree()
  expect(first.children.get(id(0))?.map(s=>s.id)).toEqual([id(1)])
  for(let i=0;i<40;i++)expect(w.list.coordinationTree(true)).toBe(first)
  expect(w.list.work.trees).toBe(1)
  // No-op read does not invalidate the cached tree.
  expect(w.list.coordinationTree()).toBe(first)
  expect(w.list.work.trees).toBe(1)
  // A change rebuilds the tree on next read.
  w.patch(id(2),{coordinatorId:id(0)})
  const second=w.list.coordinationTree()
  expect(second).not.toBe(first)
  expect(second.children.get(id(0))?.map(s=>s.id)).toEqual([id(2),id(1)])
  expect(w.list.work.trees).toBe(2)
})

it('sends a window only what changed, and the window ends with the same list',()=>{
  for(let seed=1;seed<=60;seed++) {
    const next=random(seed),lists=new WindowFeed<object>(),window={}
    let list:SessionSummary[]=Array.from({length:40},(_,n)=>({id:id(n),lastActivityAt:n}) as SessionSummary),shown:SessionSummary[]=[],created=40
    for(let step=0;step<60;step++) {
      const message=sent(lists,window,list)
      const received=structuredClone(message)
      const applied:SessionSummary[]|undefined=received.type==='catalog'?received.sessions:applyCatalogChanges(shown,received)
      expect(applied,`seed ${seed}, step ${step}`).toEqual(list)
      shown=applied!
      list=[...list]
      for(let change=next(4);change>0;change--) {
        const at=next(list.length)
        switch(next(5)) {
          case 0:list[at]={...list[at],title:String(step)};break
          case 1:list.unshift({...list.splice(at,1)[0],lastActivityAt:step});break
          case 2:list.splice(at,1);break
          case 3:list.splice(at,0,{id:id(created++)} as SessionSummary);break
          case 4:{const [moved]=list.splice(at,1);list.splice(next(list.length+1),0,moved);break} // moved but unchanged
        }
      }
    }
  }
})

it('sends a few hundred bytes for one conversation out of thousands, and the whole list only the first time',()=>{
  const lists=new WindowFeed<object>(),window={}
  const list=Array.from({length:5000},(_,n)=>({id:id(n),title:'Fictional conversation number '+n,lastActivityAt:5000-n}) as SessionSummary)
  expect(sent(lists,window,list).type).toBe('catalog')
  const changed={...list[40],lastActivityAt:9000},message=sent(lists,window,[changed,...list.filter(item=>item!==list[40])])
  expect(message).toEqual({type:'catalog-changes',upsert:[{at:0,summary:changed}],remove:[],total:5000})
  expect(JSON.stringify(message).length).toBeLessThan(400)
  lists.forgetList(window)
  expect(sent(lists,window,list).type).toBe('catalog')
})

it('refuses changes that belong to another list instead of showing a wrong one',()=>{
  const row=(key:string)=>({id:key} as SessionSummary),changes=catalogChanges([row('a')],[row('a'),row('b')])!
  expect(applyCatalogChanges([],{...changes,upsert:changes.upsert.slice(1)})).toBeUndefined()
  expect(applyCatalogChanges([row('x'),row('y'),row('z')],{upsert:[{at:9,summary:row('b')}],remove:[],total:4})).toBeUndefined()
})

it('sends a window the text of the conversations it holds, and only errors of the others',()=>{
  const feed=new WindowFeed<object>(),window={}
  const draft=(sessionId:string)=>({type:'session',sessionId,event:{type:'draft',text:'Fictional reply',thinking:false}}) as RelaisEvent
  const items=(sessionId:string,...patches:object[])=>({type:'session',sessionId,event:{type:'items',patches}}) as RelaisEvent
  const tool={id:'1',kind:'tool',result:'x'.repeat(50_000)},error={id:'2',kind:'notice',tone:'error',text:'Failed'},status={type:'session',sessionId:'b',event:{type:'status',status:'idle'}} as RelaisEvent
  feed.booted(window,[])
  // Until the window has said what it holds, it receives everything.
  expect(feed.event(window,draft('b'))).toEqual(draft('b'))
  feed.holds(window,['a'])
  for(const event of [draft('a'),items('a',tool),status])expect(feed.event(window,event)).toBe(event)
  expect(feed.event(window,draft('b'))).toBeUndefined()
  expect(feed.event(window,items('b',tool))).toBeUndefined()
  expect(feed.event(window,items('b',tool,error))).toEqual(items('b',error))
  feed.holds(window,['a','b'])
  expect(feed.event(window,draft('b'))).toEqual(draft('b'))
  feed.holds(window,[]);feed.booted(window,[])
  expect(feed.event(window,draft('a'))).toEqual(draft('a'))
})
