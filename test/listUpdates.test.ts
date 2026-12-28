import {execFile} from 'node:child_process'
import {createServer} from 'node:http'
import {chmodSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import type {RelaisEvent,SessionSummary} from '../src/shared/types'
import {DEFAULT_PREFS} from '../src/main/store'
import {ViewRevisions} from '../src/main/viewRevisions'
import {WindowFeed} from '../src/main/windowFeed'
import {createBootFlow} from '../src/main/rescan'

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

it('boots immediately with saved list while 2 s fake shell and 2 s fake update server arrive via events in order',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'apex-boot-flow-'))
  const fakeShell=join(dir,'fake-shell.sh')
  writeFileSync(fakeShell,'#!/bin/sh\nsleep 2\nprintf "2.9.0-fake"\n')
  chmodSync(fakeShell,0o755)
  const server=createServer((_req,res)=>{
    setTimeout(()=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({version:'0.6.0',notes:['Fast boot']}))},2000)
  })
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
  const port=(server.address() as {port:number}).port
  try {
    const order:string[]=[]
    const revisions=new ViewRevisions(),feed=new WindowFeed<object>(),winTarget={}
    let cursor=0
    let saved:SessionSummary[]=[row(0,{lastActivityAt:2000}),row(1,{lastActivityAt:1900})]
    let sendToWindow!:(ev:RelaisEvent)=>void
    const emit=(ev:RelaisEvent)=>{
      const withCursor={...ev,cursor:++cursor} as RelaisEvent
      const out=feed.event(winTarget,withCursor)
      if(out)sendToWindow(structuredClone(out))
    }
    const initialUpdates={currentVersion:'0.5.180',notes:[],canInstall:true,installing:false,channel:true}
    const flow=createBootFlow({
      updateView:()=>initialUpdates,
      bootstrapAccounts:async()=>{
        await new Promise(resolve=>setTimeout(resolve,40))
        order.push('accounts')
        emit({type:'accounts',accounts:[{id:'cli',label:'Main',letter:'M',color:'#000',kind:'cli',configDir:null,loggedIn:true}]})
      },
      rescan:async()=>{
        order.push('rescan')
        saved=[row(2,{lastActivityAt:3000}),row(0,{lastActivityAt:2000,title:'Updated 0'}),row(1,{lastActivityAt:1900})]
        emit({type:'catalog',sessions:saved.map(s=>revisions.summary(s))})
      },
      checkUpdates:async()=>{
        const resp=await fetch(`http://127.0.0.1:${port}/latest.json`)
        const data=await resp.json() as {version:string;notes:string[]}
        const view={...initialUpdates,availableVersion:data.version,notes:data.notes}
        order.push('updates')
        emit({type:'updates',view})
        return view
      },
      discoverClaudeVersion:()=>new Promise<string|null>(resolve=>{
        execFile(fakeShell,[],(_err,stdout)=>{order.push('shell-version');resolve(stdout.trim() || null)})
      }),
      discoverBinaries:async()=>{await new Promise(resolve=>setTimeout(resolve,10))},
      onClaudeVersion:(v:string|null)=>emit({type:'engine',claudeVersion:v}),
      afterAccounts:()=>{order.push('quotaResumes')},
      resumeAfterUpdate:async()=>{await new Promise(resolve=>setTimeout(resolve,20));order.push('recovery')},
      startLaunchRelaunch:async()=>{await new Promise(resolve=>setTimeout(resolve,10));order.push('launchRelaunch')},
      startRoutines:()=>{order.push('routines')},
      quitting:()=>false
    })

    vi.resetModules()
    const t0=performance.now()
    vi.stubGlobal('window',{setTimeout,clearTimeout,relais:{
      onEvent:(cb:typeof sendToWindow)=>{sendToWindow=cb},
      setActive:async()=>undefined,resendCatalog:async()=>undefined,holdsConversations:async()=>undefined,
      boot:async()=>{
        const listed=saved.map(s=>revisions.summary(s))
        const bootCursor=cursor
        feed.booted(winTarget,listed)
        const {updates,claudeVersion}=flow.start()
        return structuredClone({eventCursor:bootCursor,prefs:{...DEFAULT_PREFS,setupCompleted:true},projects:[],sessions:listed,accounts:[],updates,claudeVersion,claudeBin:null,codexBin:null,dataDir:'/fixture'})
      }
    }})
    const store:Store=await import('../src/renderer/src/store')
    await store.boot()
    const bootMs=performance.now()-t0

    // Returned saved list immediately without waiting for the 2 s fake shell or 2 s fake update server.
    expect(bootMs).toBeLessThan(500)
    expect(store.getState().booted).toBe(true)
    expect(store.getState().setupOpen).toBe(false)
    expect(store.getState().sessions.map(s=>s.id)).toEqual(['c0','c1'])

    // A first send waits until accounts bootstrap finishes.
    const firstSend=flow.accountsReady().then(()=>{order.push('first-send')})
    await firstSend
    await flow.settled()

    // Events delivered shell version, update check, accounts and rescan delta without duplicate conversations.
    expect(store.getState().claudeVersion).toBe('2.9.0-fake')
    expect(store.getState().updates?.availableVersion).toBe('0.6.0')
    expect(store.getState().accounts.map(a=>a.id)).toEqual(['cli'])
    const ids=store.getState().sessions.map(s=>s.id)
    expect(ids).toEqual(['c2','c0','c1'])
    expect(new Set(ids).size).toBe(ids.length)
    expect(store.getState().sessions.find(s=>s.id==='c0')?.title).toBe('Updated 0')

    // Required ordering invariants.
    expect(order.indexOf('accounts')).toBeLessThan(order.indexOf('first-send'))
    expect(order.indexOf('accounts')).toBeLessThan(order.indexOf('quotaResumes'))
    expect(order.indexOf('accounts')).toBeLessThan(order.indexOf('rescan'))
    expect(order.indexOf('rescan')).toBeLessThan(order.indexOf('recovery'))
    expect(order.indexOf('rescan')).toBeLessThan(order.indexOf('launchRelaunch'))
    expect(order.indexOf('recovery')).toBeLessThan(order.indexOf('routines'))
    expect(order.indexOf('launchRelaunch')).toBeLessThan(order.indexOf('routines'))

    // Second window boot gets cached claudeVersion and does not re-run startup jobs.
    const second=flow.start()
    expect(second.claudeVersion).toBe('2.9.0-fake')
    expect(order.filter(step=>step==='quotaResumes')).toHaveLength(1)
    expect(order.filter(step=>step==='routines')).toHaveLength(1)
  } finally {
    server.close()
    rmSync(dir,{recursive:true,force:true})
  }
},10_000)

it('handles cold install boot with empty saved state and setup wizard open without losing late accounts',async()=>{
  let sendToWindow!:(ev:RelaisEvent)=>void
  const flow=createBootFlow({
    updateView:()=>({currentVersion:'0.5.180',notes:[],canInstall:false,installing:false,channel:false}),
    bootstrapAccounts:async()=>{
      await new Promise(resolve=>setTimeout(resolve,15))
      sendToWindow({type:'accounts',accounts:[{id:'cli',label:'Fresh',letter:'F',color:'#000',kind:'cli',configDir:null,loggedIn:true}],cursor:1})
    },
    rescan:async()=>undefined,
    checkUpdates:async()=>({currentVersion:'0.5.180',notes:[],canInstall:false,installing:false,channel:false}),
    discoverClaudeVersion:async()=>null,
    discoverBinaries:async()=>undefined,
    onClaudeVersion:()=>undefined,
    afterAccounts:()=>undefined,
    resumeAfterUpdate:async()=>undefined,
    startLaunchRelaunch:async()=>undefined,
    startRoutines:()=>undefined,
    quitting:()=>false
  })
  vi.resetModules()
  vi.stubGlobal('window',{setTimeout,clearTimeout,relais:{
    onEvent:(cb:typeof sendToWindow)=>{sendToWindow=cb},
    setActive:async()=>undefined,resendCatalog:async()=>undefined,holdsConversations:async()=>undefined,
    boot:async()=>{
      const {updates,claudeVersion}=flow.start()
      return structuredClone({eventCursor:0,prefs:{...DEFAULT_PREFS,setupCompleted:false},projects:[],sessions:[],accounts:[],updates,claudeVersion,claudeBin:null,codexBin:null,dataDir:'/fixture'})
    }
  }})
  const store:Store=await import('../src/renderer/src/store')
  await store.boot()
  expect(store.getState().setupOpen).toBe(true)
  expect(store.getState().sessions).toEqual([])
  await flow.settled()
  expect(store.getState().accounts.map(a=>a.id)).toEqual(['cli'])
})

it('does not hold the launch relaunch nor the routines behind an update recovery that never answers',async()=>{
  const order:string[]=[],view={currentVersion:'0.5.180',notes:[],canInstall:false,installing:false,channel:false}
  const flow=createBootFlow({
    updateView:()=>view,checkUpdates:async()=>view,
    bootstrapAccounts:async()=>undefined,rescan:async()=>undefined,
    discoverClaudeVersion:async()=>null,discoverBinaries:async()=>undefined,onClaudeVersion:()=>undefined,afterAccounts:()=>undefined,
    resumeAfterUpdate:()=>new Promise(()=>undefined),
    startLaunchRelaunch:async()=>{order.push('launchRelaunch')},
    startRoutines:()=>{order.push('routines')},
    quitting:()=>false,recoveryTimeoutMs:20
  })
  flow.start()
  await flow.settled()
  expect(order).toEqual(['launchRelaunch','routines'])
})
