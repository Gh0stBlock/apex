import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {describe,expect,it,vi} from 'vitest'
import {Store} from '../src/main/store'
import {Engines} from '../src/main/engines'
import {Orchestration} from '../src/main/orchestration'
import type {SessionSummary} from '../src/shared/types'

describe('cross-conversation engine boundary',()=>{
  it('creates an override for an existing native conversation, retains unread state, and passes the guard to the engine',async()=>{
    const store=new Store(mkdtempSync(join(tmpdir(),'apex-message-engine-')))
    store.state.accounts=[{id:'a',kind:'cli',configDir:null,label:'A',letter:'A',color:'#000',loggedIn:true}]
    const summary=(id:string):SessionSummary=>({id,title:id,cwd:store.dir,accountId:'a',model:'opus',effort:'high',permissionMode:'default',pinned:false,archived:false,status:'idle',source:'cli',hasTranscript:true,heldElsewhere:false,lastActivityAt:10})
    const source=summary('source'),target=summary('native-target')
    store.patchSession('source',{})
    const engine={send:vi.fn(async(id:string,text:string,_images:unknown,_automatic:boolean,_files:unknown,valid:()=>boolean)=>{
      expect(id).toBe('native-target');expect(valid()).toBe(true)
      store.stageOutgoingMessage(id,{id:'out',kind:'user',text,timestamp:Date.now()})
    }),hasPendingRequests:()=>false}
    const catalog={summary:(id:string)=>id===source.id?source:id===target.id?target:undefined,summaries:()=>[source,target]}
    const engines=new Engines({store,accounts:{get:(id:string)=>store.account(id)} as any,claude:engine as any,codex:{summaries:()=>[],owns:()=>false} as any,catalog:catalog as any,journal:{} as any,changed:()=>{},emit:()=>{}})
    const service=new Orchestration({store,summaries:()=>engines.summaries(),snapshot:async()=>{throw Error('not used')},place:()=>{},start:async()=>'',send:(id,text,valid)=>engines.send(id,text,[],[],valid,true),hasPending:id=>engines.hasPendingRequests(id),changed:()=>{}})
    expect(store.state.sessions['native-target']).toBeUndefined()
    const result=await service.sendMessage('source',{request_id:'message-123',target_id:'native-target',message:'Run the tests.'})
    expect(result.delivery).toBe('submitted')
    expect(engine.send).toHaveBeenCalledTimes(1)
    expect(store.state.sessions['native-target'].outgoingMessages?.[0].text).toContain('Run the tests.')
    expect(store.state.sessions['native-target'].unread).toBeUndefined()
    store.flush()
  })
})

describe('engine summaries memo',()=>{
  it('starts cold, computes once per change or synchronous run, and keeps an unchanged summary’s object',async()=>{
    const store=new Store(mkdtempSync(join(tmpdir(),'apex-summaries-memo-')))
    const entries=new Map<string,SessionSummary>()
    const summary=(id:string,patch:Partial<SessionSummary>={}):SessionSummary=>({id,title:id,cwd:store.dir,accountId:'a',pinned:false,archived:false,status:'idle',source:'cli',hasTranscript:true,heldElsewhere:false,lastActivityAt:10,...patch})
    // The catalog builds fresh objects on every call, like the real one.
    const catalog={summary:(id:string)=>entries.get(id),summaries:vi.fn(()=>[...entries.values()].map(item=>({...item})))}
    const engines=new Engines({store,accounts:{get:()=>undefined} as any,claude:{} as any,codex:{summaries:()=>[],owns:()=>false} as any,catalog:catalog as any,journal:{} as any,changed:()=>{},emit:()=>{},memoizeSummaries:true})
    // Cold: nothing listed, nothing found.
    expect(engines.summaries()).toEqual([])
    expect(engines.listed('one')).toBeUndefined()
    await Promise.resolve()
    entries.set('one',summary('one',{lastActivityAt:20}));entries.set('two',summary('two'))
    catalog.summaries.mockClear()
    const first=engines.summaries()
    first.pop()
    // Same synchronous run: one computation, and each caller gets its own array.
    expect(engines.summaries().map(item=>item.id)).toEqual(['one','two'])
    const one=engines.listed('one'),two=engines.listed('two')
    expect(one).toBe(first[0])
    expect(catalog.summaries).toHaveBeenCalledTimes(1)
    // A store write is a change: recomputed, the unchanged summaries keep their objects.
    store.patchSession('one',{title:'Renamed record'})
    expect(engines.listed('one')).toBe(one)
    expect(catalog.summaries).toHaveBeenCalledTimes(2)
    // An explicit invalidation (any app event) is a change too; a changed summary is a new object.
    entries.set('two',summary('two',{status:'running'}))
    engines.invalidateSummaries()
    expect(engines.listed('two')).not.toBe(two)
    expect(engines.listed('two')?.status).toBe('running')
    expect(engines.listed('one')).toBe(one)
    expect(catalog.summaries).toHaveBeenCalledTimes(3)
    // A change without any signal is read at the next synchronous run.
    entries.delete('one')
    await Promise.resolve()
    expect(engines.listed('one')).toBeUndefined()
    expect(engines.summaries().map(item=>item.id)).toEqual(['two'])
    expect(catalog.summaries).toHaveBeenCalledTimes(4)
    store.flush()
  })
})
