import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,describe,expect,it,vi} from 'vitest'
import {Store} from '../src/main/store'
import {InterruptedWork} from '../src/main/recovery'
import {recoveryRecords,RECOVERY_REASON_LABELS,RESUME_INTERRUPTED_PROMPT,type RecoveryContext,type RecoveryReasonCode,type RecoveryView} from '../src/shared/recovery'
import {QuotaHeldError} from '../src/main/limitManager'
import {LaunchRelaunch,launchViews} from '../src/main/launchRelaunch'
import {LAUNCH_RELAUNCH_PROMPT} from '../src/shared/launchRelaunch'

const stores:Store[]=[]
afterEach(()=>{for(const store of stores.splice(0)){store.flush();rmSync(store.dir,{recursive:true,force:true})}})
function setup(count=5) {
  const store=new Store(mkdtempSync(join(tmpdir(),'apex-recovery-')));stores.push(store)
  const contexts=new Map(Array.from({length:count},(_,index)=>{
    const id=`task-${index}`
    return [id,{id,title:`Work ${index}`,accountId:'a',provider:index%2?'codex':'claude',nativeId:`native-${index}`} as RecoveryContext]
  }))
  let active:RecoveryContext[]=[]
  const blocked=new Map<string,string>(),views:RecoveryView[]=[]
  const send=vi.fn(async(id:string,_prompt:string,_valid:()=>boolean,_interactive:boolean,receiptId?:string):Promise<void|'unconfirmed'>=>{
    active.push(contexts.get(id)!)
    if(receiptId) {
      recovery.googleReceipt(id,receiptId,'submitted')
      recovery.googleReceipt(id,receiptId,'started')
    }
  })
  const deps={store,active:()=>active,context:(id:string)=>contexts.get(id),unavailable:(id:string)=>blocked.get(id),send,changed:(view:RecoveryView)=>views.push(view)}
  let recovery=new InterruptedWork(deps)
  return {store,contexts,blocked,send,views,deps,get recovery(){return recovery},setActive:(ids:string[])=>{active=ids.map(id=>contexts.get(id)!)},stopAndReopen:()=>{recovery.prepareQuit();active=[];recovery=new InterruptedWork(deps)}}
}

describe('Interrupted conversations',()=>{
  it('records active work durably, excludes completed work and never resumes on startup',()=>{
    const t=setup()
    t.setActive(['task-0','task-1']);t.recovery.sync()
    t.setActive(['task-1']);t.recovery.sync()
    t.stopAndReopen()
    expect(t.recovery.view().conversations.map(entry=>entry.id)).toEqual(['task-1'])
    expect(t.send).not.toHaveBeenCalled()
    const restored=new Store(t.store.dir)
    expect(restored.state.recovery?.['task-1'].phase).toBe('pending')
    restored.flush()
  })
  it('says which resumes the user asked for, so their end is announced, and never the ones after an update',async()=>{
    const t=setup(),byUser=()=>t.send.mock.calls.map(call=>[call[0],(call as unknown[])[5]===true])
    t.setActive(['task-0','task-1']);t.recovery.sync();t.stopAndReopen()
    expect(await t.recovery.resume(['task-0','task-1'],{byUser:true})).toMatchObject({started:2})
    expect(byUser()).toEqual([['task-0',true],['task-1',true]])
    t.send.mockClear();t.stopAndReopen()
    await t.recovery.resume(['task-0'])
    expect(byUser()).toEqual([['task-0',false]])
  })
  it('resumes once after an update restart, only the conversations that update interrupted',async()=>{
    const t=setup()
    t.setActive(['task-3']);t.recovery.sync();t.stopAndReopen() // older interruption, left for a person
    t.setActive(['task-0','task-1']);t.recovery.sync()
    t.recovery.prepareQuit('0.5.200');t.setActive([])
    const restored=new Store(t.store.dir)
    expect(restored.state.recoveryAfterUpdate).toMatchObject({version:'0.5.200',ids:['task-0','task-1']})
    restored.flush()
    const reopened=new InterruptedWork(t.deps)
    expect(t.send).not.toHaveBeenCalled()
    expect(await reopened.resumeAfterUpdate()).toMatchObject({started:2,failed:0})
    expect(t.send.mock.calls.map(call=>call[0]).sort()).toEqual(['task-0','task-1'])
    expect(t.send.mock.calls[0][1]).toBe(RESUME_INTERRUPTED_PROMPT)
    expect(reopened.view().conversations.map(entry=>entry.id)).toContain('task-3')
    expect(reopened.resumeAfterUpdate()).toBeUndefined()
    expect(t.store.state.recoveryAfterUpdate).toBeUndefined()
    expect(t.send).toHaveBeenCalledTimes(2)
  })
  it('never resumes after a plain quit, an old marker or an excluded account',()=>{
    const t=setup()
    expect(t.recovery.resumeAfterUpdate()).toBeUndefined() // cold start: nothing recorded
    t.setActive(['task-0','task-2']);t.recovery.sync();t.recovery.prepareQuit();t.setActive([])
    expect(t.store.state.recoveryAfterUpdate).toBeUndefined()
    const reopened=new InterruptedWork(t.deps)
    expect(reopened.resumeAfterUpdate()).toBeUndefined()
    t.store.state.recoveryAfterUpdate={version:'0.5.200',ids:['task-0'],at:Date.now()-31*60_000}
    expect(reopened.resumeAfterUpdate()).toBeUndefined()
    expect(t.store.state.recoveryAfterUpdate).toBeUndefined()
    t.store.state.recoveryAfterUpdate={version:'0.5.200',ids:['task-0','task-2'],at:Date.now()}
    expect(reopened.resumeAfterUpdate(()=>false)).toBeUndefined()
    expect(reopened.resumeAfterUpdate(undefined,Date.now()-31*60_000)).toBeUndefined() // stale "updating" heartbeat
    expect(t.send).not.toHaveBeenCalled()
    expect(reopened.view().conversations.map(entry=>entry.status)).toEqual(['pending','pending'])
  })
  it('without a marker, resumes only what the old version interrupted at its "updating" quit',async()=>{
    const t=setup()
    t.setActive(['task-3']);t.recovery.sync();t.recovery.prepareQuit();t.setActive([])
    t.store.state.recovery!['task-3'].at=Date.now()-10*60_000 // interrupted earlier, by something else
    const before=new InterruptedWork(t.deps)
    t.setActive(['task-0']);before.sync()
    const quitAt=Date.now();before.prepareQuit();t.setActive([]) // an old version: no marker written
    expect(t.store.state.recoveryAfterUpdate).toBeUndefined()
    const reopened=new InterruptedWork(t.deps)
    expect(await reopened.resumeAfterUpdate(undefined,quitAt)).toMatchObject({started:1})
    expect(t.send.mock.calls.map(call=>call[0])).toEqual(['task-0'])
  })
  it('recovers working markers after an unexpected close and treats in-flight dispatch as uncertain',()=>{
    const t=setup(2)
    const now=Date.now()
    t.store.state.recovery={'task-0':{...t.contexts.get('task-0')!,phase:'working',at:now},'task-1':{...t.contexts.get('task-1')!,phase:'resuming',at:now}}
    const reopened=new InterruptedWork(t.deps)
    expect(reopened.view().conversations.map(entry=>entry.uncertain)).toEqual([false,true])
    expect(reopened.view().conversations.map(entry=>entry.status)).toEqual(['pending','uncertain'])
    expect(reopened.view().conversations[1].reasonCode).toBe('unconfirmed_before_quit')
    expect(t.send).not.toHaveBeenCalled()
  })
  it('coalesces one-click requests from multiple windows and resumes each native conversation once',async()=>{
    const t=setup()
    t.setActive([...t.contexts.keys()]);t.recovery.sync();t.stopAndReopen()
    let concurrent=0,peak=0
    t.send.mockImplementation(async(id:string)=>{
      concurrent++;peak=Math.max(peak,concurrent)
      // The intent is already on disk (snapshot plus change journal) before any engine receives it.
      expect(new Store(t.store.dir).state.recovery?.[id].phase).toBe('resuming')
      await new Promise(resolve=>setTimeout(resolve,5));concurrent--
      t.deps.active().push(t.contexts.get(id)!)
    })
    const [a,b]=await Promise.all([t.recovery.resume(),t.recovery.resume()])
    expect(a).toEqual({started:5,failed:0,uncertain:0});expect(b).toEqual(a)
    expect(t.send).toHaveBeenCalledTimes(5);expect(peak).toBe(2)
    expect(t.send.mock.calls.every(([,prompt])=>prompt===RESUME_INTERRUPTED_PROMPT)).toBe(true)
    expect(t.recovery.view().conversations).toEqual([])
    await t.recovery.resume();expect(t.send).toHaveBeenCalledTimes(5)
  })
  it('does not cross accounts/native threads or dispatch to missing, offline, busy or held conversations',async()=>{
    const t=setup()
    t.setActive([...t.contexts.keys()]);t.recovery.sync();t.stopAndReopen()
    t.contexts.set('task-0',{...t.contexts.get('task-0')!,accountId:'another-account'})
    t.contexts.set('task-1',{...t.contexts.get('task-1')!,nativeId:'another-thread'})
    t.contexts.delete('task-2')
    t.blocked.set('task-3','Reconnect this account')
    t.blocked.set('task-4','Held by another app')
    expect(await t.recovery.resume()).toEqual({started:0,failed:5,uncertain:0})
    expect(t.send).not.toHaveBeenCalled()
    expect(t.recovery.view().conversations.every(entry=>entry.error)).toBe(true)
  })
  it('recovers Google on its own native session together with Claude and Codex in a single batch',async()=>{
    const t=setup(2),id='task-1'
    t.contexts.set(id,{...t.contexts.get(id)!,provider:'antigravity'})
    t.setActive([...t.contexts.keys()]);t.recovery.sync();t.stopAndReopen()
    const restored=new Store(t.store.dir)
    expect(restored.state.recovery?.[id]).toMatchObject({phase:'pending',provider:'antigravity',nativeId:'native-1'})
    restored.flush()
    const [r]=await Promise.all([t.recovery.resume(),t.recovery.resume()])
    expect(r).toEqual({started:2,failed:0,uncertain:0})
    expect(t.send.mock.calls.map(([k])=>k)).toEqual(['task-0',id])
    expect(t.send).toHaveBeenLastCalledWith(id,RESUME_INTERRUPTED_PROMPT,expect.any(Function),true,expect.any(String))
    expect(t.recovery.view().conversations).toEqual([])
    expect(t.send).toHaveBeenCalledTimes(2)
  })
  it('requires an explicit open Google thread to resume a pre-tracking session, preserving uncertain sends',async()=>{
    const t=setup(1),id='task-0'
    t.contexts.set(id,{...t.contexts.get(id)!,provider:'antigravity'})
    await expect(t.recovery.resume(id)).rejects.toThrow()
    t.send.mockImplementation(async(_id,_prompt,_valid,_interactive,receiptId)=>{
      t.recovery.googleReceipt(id,receiptId!,'submitted')
      throw Error('lost')
    })
    expect(await t.recovery.resume(id,true)).toMatchObject({uncertain:1})
    await expect(t.recovery.resume(id,true)).rejects.toThrow()
    expect(t.send).toHaveBeenCalledTimes(1)
  })
  it('keeps a Google setup failure retryable and never creates a replacement native session',async()=>{
    const t=setup(1),id='task-0'
    t.contexts.set(id,{...t.contexts.get(id)!,provider:'antigravity'})
    t.setActive([id]);t.recovery.sync();t.stopAndReopen()
    t.send.mockRejectedValueOnce(Error('Original folder is unavailable'))
    expect(await t.recovery.resume()).toEqual({started:0,failed:1,uncertain:0})
    expect(t.recovery.view().conversations[0]).toMatchObject({uncertain:false,error:'Original folder is unavailable'})
    delete t.store.state.recovery![id].nativeId
    expect(await t.recovery.resume()).toMatchObject({failed:1})
    expect(t.send).toHaveBeenCalledTimes(1)
  })
  it('retains interrupted connections before quit and does not replay a Google launch interrupted before dispatch',async()=>{
    const t=setup(3)
    for(const [id,context] of t.contexts)t.contexts.set(id,{...context,provider:'antigravity',preparing:id==='task-2'})
    t.setActive([...t.contexts.keys()]);t.recovery.sync()
    t.setActive(['task-2'])
    t.recovery.googleConnectionLost('task-0',true)
    t.recovery.googleConnectionLost('task-1',false)
    t.recovery.sync();t.stopAndReopen()
    expect(t.recovery.view().conversations.map(c=>[c.id,c.uncertain])).toEqual([['task-0',false],['task-1',true],['task-2',true]])
    expect(await t.recovery.resume()).toEqual({started:1,failed:0,uncertain:0})
    expect(t.send.mock.calls.map(([id])=>id)).toEqual(['task-0'])
  })
  it('preserves a submitted Google receipt across sync and restart without replaying it',async()=>{
    const t=setup(1),id='task-0'
    t.contexts.set(id,{...t.contexts.get(id)!,provider:'antigravity'})
    t.setActive([id]);t.recovery.sync();t.stopAndReopen()
    t.send.mockImplementation(async(_id,_text,_valid,_interactive,receiptId)=>{
      t.setActive([id]);t.recovery.googleReceipt(id,receiptId!,'submitted')
    })
    expect(await t.recovery.resume()).toEqual({started:0,failed:0,uncertain:0,awaiting:1})
    t.recovery.sync();t.recovery.dismiss()
    expect(t.recovery.view().conversations[0].confirming).toBe(true)
    await t.recovery.resume()
    t.store.flush()
    const restored=new Store(t.store.dir)
    const reopened=new InterruptedWork({...t.deps,store:restored})
    expect(reopened.view().conversations[0].uncertain).toBe(true)
    await reopened.resume()
    expect(t.send).toHaveBeenCalledTimes(1)
    restored.flush()
  })
  it('never blindly retries an uncertain dispatch, including after a restart',async()=>{
    const t=setup(1)
    t.setActive(['task-0']);t.recovery.sync();t.stopAndReopen()
    t.send.mockRejectedValue(Error('Transport lost after delivery'))
    expect(await t.recovery.resume()).toEqual({started:0,failed:0,uncertain:1})
    expect(t.recovery.view().conversations[0].uncertain).toBe(true)
    await t.recovery.resume()
    const reopened=new InterruptedWork(t.deps)
    await reopened.resume()
    expect(t.send).toHaveBeenCalledTimes(1)
  })
  it('does not send if the durable dispatch marker cannot be saved',async()=>{
    const t=setup(1)
    t.setActive(['task-0']);t.recovery.sync();t.stopAndReopen()
    const flush=vi.spyOn(t.store,'flush').mockImplementationOnce(()=>{throw Error('Disk unavailable')})
    expect(await t.recovery.resume()).toEqual({started:0,failed:1,uncertain:0})
    expect(t.send).not.toHaveBeenCalled()
    expect(t.recovery.view().conversations[0].uncertain).toBe(false)
    flush.mockRestore()
  })
  it('removes shutdown work that actually completed and permits dismissing reminders without deleting sessions',()=>{
    const t=setup(2)
    t.setActive(['task-0','task-1']);t.recovery.sync();t.recovery.prepareQuit()
    t.setActive(['task-1']);t.recovery.completed('task-0')
    expect(t.recovery.view().conversations.map(entry=>entry.id)).toEqual(['task-1'])
    const reopened=new InterruptedWork(t.deps)
    t.store.patchSession('task-1',{title:'Retained conversation'})
    reopened.dismiss()
    expect(reopened.view().conversations).toEqual([])
    expect(t.store.session('task-1').title).toBe('Retained conversation')
    expect(t.store.session('task-1').deleted).toBeUndefined()
  })
  it('clears a pending reminder when the person resumes manually and removes deleted entries',()=>{
    const t=setup(2)
    t.setActive(['task-0','task-1']);t.recovery.sync();t.stopAndReopen()
    t.setActive(['task-0']);t.recovery.sync()
    expect(t.recovery.view().conversations.map(entry=>entry.id)).toEqual(['task-1'])
    t.recovery.forget('task-1')
    expect(t.recovery.view().conversations).toEqual([])
  })
  it('loads only known bounded metadata fields from saved state',()=>{
    const valid={id:'a',title:'Task',provider:'claude',accountId:'account',phase:'pending',at:1}
    expect(recoveryRecords({a:{...valid,secret:'must not survive'},b:{...valid,id:'wrong'},c:null})).toEqual({a:valid})
    expect(recoveryRecords([])).toEqual({})
    expect(recoveryRecords(null)).toEqual({})
  })
  it('clears pending and uncertain records at runtime on clean completion and manual continuation across provider switch',async()=>{
    const t=setup(3)
    t.contexts.set('task-0',{...t.contexts.get('task-0')!,provider:'antigravity'})
    t.setActive(['task-0','task-1','task-2']);t.recovery.sync();t.stopAndReopen()
    // Make task-0 uncertain with a receiptId
    t.send.mockImplementationOnce(async(_id,_prompt,_valid,_interactive,receiptId)=>{
      t.recovery.googleReceipt('task-0',receiptId!,'submitted')
      throw Error('lost')
    })
    expect(await t.recovery.resume('task-0')).toMatchObject({uncertain:1})
    expect(t.store.state.recovery!['task-0'].receiptId).toBeTruthy()
    // Switch task-0 to Claude and manually continue it
    t.contexts.set('task-0',{...t.contexts.get('task-0')!,provider:'claude',nativeId:'claude-0'})
    t.setActive(['task-0'])
    t.recovery.markManualContinuation('task-0')
    expect(t.store.state.recovery!['task-0']).toMatchObject({phase:'working',provider:'claude'})
    expect(t.store.state.recovery!['task-0'].receiptId).toBeUndefined()
    // Clean runtime completion clears pending task-1 and uncertain task-2 (when not closing!)
    t.store.state.recovery!['task-2'].phase='uncertain'
    t.recovery.completed('task-1')
    t.recovery.completed('task-2')
    expect(t.recovery.view().conversations).toEqual([])
  })
  it('proactively prunes deleted, archived and >7d records, marks >24h stale, and projects blocked with reasonCode',()=>{
    let clock=Date.UTC(2026,11,10,12,0)
    const store=new Store(mkdtempSync(join(tmpdir(),'apex-recovery-reconcile-')));stores.push(store)
    const contexts=new Map<string,RecoveryContext>([
      ['fresh',{id:'fresh',title:'Fresh',accountId:'a',provider:'claude',nativeId:'n0'}],
      ['stale',{id:'stale',title:'Stale',accountId:'a',provider:'claude',nativeId:'n1'}],
      ['expired',{id:'expired',title:'Expired',accountId:'a',provider:'claude',nativeId:'n2'}],
      ['archived',{id:'archived',title:'Archived',accountId:'a',provider:'claude',nativeId:'n3',archived:true}],
      ['deleted',{id:'deleted',title:'Deleted',accountId:'a',provider:'claude',nativeId:'n4'}],
      ['rerouted',{id:'rerouted',title:'Rerouted',accountId:'a',provider:'claude',nativeId:'n5'}],
      ['limited',{id:'limited',title:'Limited',accountId:'a',provider:'claude',nativeId:'n6'}]
    ])
    store.state.recovery={
      fresh:{...contexts.get('fresh')!,phase:'pending',at:clock-60_000},
      stale:{...contexts.get('stale')!,phase:'pending',at:clock-25*3600_000},
      expired:{...contexts.get('expired')!,phase:'pending',at:clock-8*86_400_000},
      archived:{...contexts.get('archived')!,phase:'pending',at:clock-60_000},
      deleted:{...contexts.get('deleted')!,phase:'pending',at:clock-60_000},
      rerouted:{...contexts.get('rerouted')!,phase:'pending',at:clock-60_000},
      limited:{...contexts.get('limited')!,phase:'pending',at:clock-60_000}
    }
    contexts.delete('deleted')
    contexts.set('rerouted',{...contexts.get('rerouted')!,accountId:'b'})
    const recovery=new InterruptedWork({
      store,
      active:()=>[],
      context:id=>contexts.get(id),
      unavailable:id=>id==='limited'?{code:'account_limited'}:undefined,
      send:vi.fn(async()=>{}),
      changed:()=>{},
      now:()=>clock
    })
    const view=recovery.view().conversations
    expect(view.map(c=>c.id)).toEqual(['fresh','stale','rerouted','limited'])
    expect(view.find(c=>c.id==='fresh')).toMatchObject({status:'pending',stale:false,accountId:'a'})
    expect(view.find(c=>c.id==='stale')).toMatchObject({status:'pending',stale:true})
    expect(view.find(c=>c.id==='rerouted')).toMatchObject({status:'blocked',reasonCode:'route_changed'})
    expect(view.find(c=>c.id==='limited')).toMatchObject({status:'blocked',reasonCode:'account_limited'})
    recovery.dismiss('stale')
    expect(recovery.view().conversations.map(c=>c.id)).toEqual(['fresh','rerouted','limited'])
    recovery.dismiss('blocked')
    expect(recovery.view().conversations.map(c=>c.id)).toEqual(['fresh'])
  })
  it('supports selective resume, live resuming/batchProgress projection, and cancelling remaining items',async()=>{
    const t=setup(4)
    t.setActive(['task-0','task-1','task-2','task-3']);t.recovery.sync();t.stopAndReopen()
    const releases:Array<()=>void>=[]
    const observedProgress:Array<{resuming:boolean;done?:number;total?:number;active?:string[];statuses:string[]}>=[]
    t.deps.changed=view=>observedProgress.push({
      resuming:view.resuming,
      done:view.batchProgress?.done,
      total:view.batchProgress?.total,
      active:view.batchProgress?.activeIds,
      statuses:view.conversations.map(c=>`${c.id}:${c.status}`)
    })
    t.send.mockImplementation(async(id:string)=>{
      await new Promise<void>(resolve=>releases.push(()=>{t.deps.active().push(t.contexts.get(id)!);resolve()}))
    })
    const batch=t.recovery.resume(['task-0','task-1','task-2'])
    await vi.waitFor(()=>expect(releases).toHaveLength(2))
    expect(t.recovery.view().batchProgress).toMatchObject({total:3,done:0})
    expect(t.recovery.view().conversations.filter(c=>c.status==='resuming').map(c=>c.id)).toEqual(['task-0','task-1'])
    t.recovery.cancel()
    releases.forEach(fn=>fn())
    const result=await batch
    expect(result).toEqual({started:2,failed:0,uncertain:0,cancelled:1})
    expect(t.send).toHaveBeenCalledTimes(2)
    // task-2 (cancelled) and task-3 (unselected) stay pending
    expect(t.recovery.view().conversations.map(c=>c.id)).toEqual(['task-2','task-3'])
    expect(observedProgress.some(p=>p.resuming && p.total===3)).toBe(true)
  })
  it('deduplicates RecoveryView broadcasts during normal working lifecycle',()=>{
    const t=setup(2)
    t.views.length=0
    t.setActive(['task-0']);t.recovery.sync()
    t.contexts.set('task-0',{...t.contexts.get('task-0')!,title:'Updated title'})
    t.setActive(['task-0','task-1']);t.recovery.sync()
    t.setActive([]);t.recovery.sync()
    expect(t.views).toHaveLength(0)
  })
})

describe('One resume queue',()=>{
  /** Interrupted by an update; each send waits for `release`. */
  function interrupted(...ids:string[]) {
    const t=setup(),gates=new Map<string,()=>void>()
    t.setActive(ids);t.recovery.sync();t.recovery.prepareQuit('0.5.200');t.setActive([])
    const recovery=new InterruptedWork(t.deps),plain=t.send.getMockImplementation()!
    t.send.mockImplementation(async(id,...rest)=>{await new Promise<void>(resolve=>gates.set(id,resolve));return plain(id,...rest)})
    const release=async(id:string)=>{await vi.waitFor(()=>expect(gates.has(id)).toBe(true));gates.get(id)!()}
    return {...t,recovery,release,sent:()=>t.send.mock.calls.map(call=>call[0])}
  }
  it('spends the update marker only once another batch has ended, and resumes each conversation once',async()=>{
    const t=interrupted('task-0','task-1','task-2')
    const router=t.recovery.resume('task-0'),update=t.recovery.resumeAfterUpdate()
    expect(t.store.state.recoveryAfterUpdate?.ids).toEqual(['task-0','task-1','task-2'])
    await t.release('task-0');await router
    await t.release('task-1');await t.release('task-2')
    expect(await update).toMatchObject({started:2})
    expect(t.sent()).toEqual(['task-0','task-1','task-2'])
    expect(t.store.state.recoveryAfterUpdate).toBeUndefined()
  })
  it('keeps the update marker when Apex quits before its turn, and leaves the rest to the user after a cancel',async()=>{
    const quit=interrupted('task-0','task-1'),first=quit.recovery.resume('task-0'),after=quit.recovery.resumeAfterUpdate()
    quit.recovery.prepareQuit();await quit.release('task-0');await first;await after
    expect(quit.sent()).toEqual(['task-0']);expect(quit.store.state.recoveryAfterUpdate?.ids).toContain('task-1')
    const stop=interrupted('task-0','task-1','task-2'),batch=stop.recovery.resume('task-0'),update=stop.recovery.resumeAfterUpdate(),agent=stop.recovery.resumeNext(['task-1'])
    stop.recovery.cancel();await stop.release('task-0');await batch
    expect(await update).toBeUndefined();expect(await agent).toMatchObject({started:0,cancelled:1})
    expect(stop.sent()).toEqual(['task-0']);expect(stop.recovery.phase('task-1')).toBe('pending')
  })
  it('makes automatic callers wait for a running batch and tells them what it did, while a second click is still refused',async()=>{
    const t=interrupted('task-0','task-1')
    const batch=t.recovery.resume(['task-0'])
    const same=t.recovery.resumeNext(['task-0']),other=t.recovery.resumeNext(['task-1'])
    await expect(t.recovery.resume('task-1')).rejects.toThrow('already running')
    await t.release('task-0');await t.release('task-1')
    expect(await batch).toMatchObject({started:1})
    expect(await same).toEqual({started:1,failed:0,uncertain:0});expect(await other).toEqual({started:1,failed:0,uncertain:0})
    expect(await t.recovery.resumeNext([])).toEqual({started:0,failed:0,uncertain:0})
    expect(t.sent()).toEqual(['task-0','task-1'])
  })
  it.each([[['chat','update','launch']],[['update','launch','chat']],[['launch','chat','update']]])('sends one prompt per conversation whatever starts first: %s',async order=>{
    const t=interrupted('task-0','task-1','task-2')
    for(const id of ['task-0','task-1','task-3'])t.store.patchSession(id,{launchRelaunch:{addedAt:1}})
    const launched=vi.fn(async()=>undefined)
    const launch=new LaunchRelaunch({store:t.store,unavailable:()=>undefined,apiBilled:()=>false,rank:()=>0,recoveryPhase:id=>t.recovery.phase(id),resumeRecovery:ids=>t.recovery.resumeNext(ids),
      send:launched,notice:()=>{},unread:()=>{},changed:()=>{},alive:()=>true,sleep:async()=>{}})
    const starts={chat:()=>t.recovery.resumeNext(['task-0']),update:()=>t.recovery.resumeAfterUpdate(),launch:()=>launch.start()}
    const running=order.map(name=>starts[name as keyof typeof starts]())
    for(const id of ['task-0','task-1','task-2'])await t.release(id)
    await Promise.all(running)
    expect(t.sent().sort()).toEqual(['task-0','task-1','task-2'])
    expect(launched.mock.calls.map(call=>(call as unknown[])[0])).toEqual(['task-3'])
    expect(t.recovery.view().conversations).toEqual([])
  })
  it('relaunches the other conversations while Recovery is stuck on one',async()=>{
    const t=interrupted('task-0','task-1')
    for(const id of ['task-1','task-3'])t.store.patchSession(id,{launchRelaunch:{addedAt:1}})
    const launched=vi.fn(async()=>undefined),stuck=t.recovery.resume('task-0')
    const launch=new LaunchRelaunch({store:t.store,unavailable:()=>undefined,apiBilled:()=>false,rank:()=>0,recoveryPhase:id=>t.recovery.phase(id),resumeRecovery:ids=>t.recovery.resumeNext(ids),
      send:launched,notice:()=>{},unread:()=>{},changed:()=>{},alive:()=>true,sleep:async()=>{}}).start()
    await vi.waitFor(()=>expect(launched).toHaveBeenCalledTimes(1))
    await t.release('task-0');await stuck;await t.release('task-1');await launch
    expect(t.store.state.launchRelaunch).toMatchObject({'task-1':{phase:'resumed'},'task-3':{phase:'sent'}})
  })
  it('keeps an unconfirmed resume for the user: nothing sends that conversation another prompt by itself',async()=>{
    const t=setup();t.setActive(['task-1']);t.recovery.sync();t.stopAndReopen()
    t.store.patchSession('task-1',{launchRelaunch:{addedAt:1}})
    t.send.mockImplementation(async()=>'unconfirmed')
    expect(await t.recovery.resume(['task-1'])).toEqual({started:0,failed:0,uncertain:1})
    expect(t.recovery.view().conversations).toMatchObject([{id:'task-1',status:'uncertain',reasonCode:'send_unconfirmed'}])
    const launched=vi.fn(async()=>undefined)
    await new LaunchRelaunch({store:t.store,unavailable:()=>undefined,apiBilled:()=>false,rank:()=>0,recoveryPhase:id=>t.recovery.phase(id),resumeRecovery:ids=>t.recovery.resumeNext(ids),
      send:launched,notice:()=>{},unread:()=>{},changed:()=>{},alive:()=>true,sleep:async()=>{}}).start()
    await t.recovery.resumeNext(['task-1']);await t.recovery.resume()
    expect(launched).not.toHaveBeenCalled();expect(t.send).toHaveBeenCalledTimes(1)
  })
})

describe('Relaunch at each Apex launch',()=>{
  function relauncher(store:Store,options:{launchId?:string;now?:number;recovery?:()=>InterruptedWork;blocked?:Map<string,string>;apiBilled?:(id:string)=>boolean;rank?:(id:string)=>number|undefined;send?:(id:string,prompt:string)=>Promise<void>}={}) {
    const send=vi.fn(options.send ?? (async(_id:string,_prompt:string)=>undefined)),notice=vi.fn(),unread=vi.fn()
    const relaunch=new LaunchRelaunch({store,
      unavailable:id=>{const code=options.blocked?.get(id);return code?{code:code as RecoveryReasonCode}:undefined},
      apiBilled:options.apiBilled ?? (()=>false),rank:options.rank ?? (()=>0),
      recoveryPhase:id=>options.recovery?.().phase(id),
      resumeRecovery:ids=>options.recovery?options.recovery().resumeNext(ids):Promise.reject(Error('none')),
      send:(id,prompt)=>send(id,prompt),notice,unread,changed:()=>{},alive:()=>true,now:()=>options.now ?? 1_000_000_000,sleep:async()=>{}},options.launchId)
    return {relaunch,send,notice,unread}
  }
  const enable=(store:Store,...ids:string[])=>ids.forEach((id,index)=>store.patchSession(id,{launchRelaunch:{addedAt:index+1}}))

  it('does nothing from a cold state and sends once per process, whatever the number of boots',async()=>{
    const t=setup()
    const cold=relauncher(t.store)
    await cold.relaunch.start()
    expect(cold.send).not.toHaveBeenCalled()
    expect(t.store.state.launchRelaunch).toEqual({})
    enable(t.store,'task-2','task-3')
    const launch=relauncher(t.store,{launchId:'launch-1'})
    await Promise.all([launch.relaunch.start(),launch.relaunch.start()])
    await launch.relaunch.start()
    expect(launch.send.mock.calls).toEqual([['task-2',LAUNCH_RELAUNCH_PROMPT],['task-3',LAUNCH_RELAUNCH_PROMPT]])
    expect(new Store(t.store.dir).state.launchRelaunch?.['task-2']).toMatchObject({launchId:'launch-1',phase:'sent'})
    // A later real launch sends again; one less than 2 minutes after the last is a restart loop and is skipped, visibly.
    const next=relauncher(t.store,{launchId:'launch-2',now:1_000_000_000+3*60_000})
    await next.relaunch.start()
    expect(next.send).toHaveBeenCalledTimes(2)
    const loop=relauncher(t.store,{launchId:'launch-3',now:1_000_000_000+3*60_000+30_000})
    await loop.relaunch.start()
    expect(loop.send).not.toHaveBeenCalled()
    expect(t.store.state.launchRelaunch?.['task-2']).toMatchObject({phase:'skipped',reason:'sent_recently'})
    expect(loop.notice).toHaveBeenCalledTimes(2)
  })

  it('persists the sending marker first and never resends blindly after a crash mid-send',async()=>{
    const t=setup();enable(t.store,'task-0')
    let seen:string|undefined
    const crashed=relauncher(t.store,{launchId:'crash',send:async id=>{seen=new Store(t.store.dir).state.launchRelaunch?.[id]?.phase;await new Promise(()=>undefined)}})
    void crashed.relaunch.start()
    await vi.waitFor(()=>expect(crashed.send).toHaveBeenCalledTimes(1))
    expect(seen).toBe('sending')
    // Next process: Apex closed during that send, so this launch skips it and says so.
    const reopened=new Store(t.store.dir)
    const after=relauncher(reopened,{launchId:'after',now:1_000_000_000+10*60_000})
    await after.relaunch.start()
    expect(after.send).not.toHaveBeenCalled()
    expect(reopened.state.launchRelaunch?.['task-0']).toMatchObject({launchId:'after',phase:'skipped',reason:'closed_during_send'})
    expect(after.notice.mock.calls[0][1]).toContain('Apex')
    expect(after.unread).toHaveBeenCalledWith('task-0')
    // The launch after that sends normally again.
    const third=relauncher(reopened,{launchId:'third',now:1_000_000_000+20*60_000})
    await third.relaunch.start()
    expect(third.send).toHaveBeenCalledTimes(1)
  })

  it('skips unavailable, API-billed and unconfirmed sends with a saved reason, never silently',async()=>{
    const t=setup();enable(t.store,'task-0','task-1','task-2','task-3')
    const blocked=new Map([['task-0','archived'],['task-1','account_signed_out']])
    const launch=relauncher(t.store,{blocked,apiBilled:id=>id==='task-2',send:async()=>{throw Error('engine refused')}})
    await launch.relaunch.start()
    expect(launch.send.mock.calls.map(call=>call[0])).toEqual(['task-3'])
    const outcomes=new Store(t.store.dir).state.launchRelaunch!
    expect(Object.fromEntries(Object.entries(outcomes).map(([id,item])=>[id,[item.phase,item.reason]]))).toEqual({
      'task-0':['skipped','archived'],'task-1':['skipped','account_signed_out'],'task-2':['skipped','api_billed'],'task-3':['uncertain','send_unconfirmed']})
    expect(launch.notice).toHaveBeenCalledTimes(4)
    expect(launch.unread.mock.calls.map(call=>call[0])).toEqual(['task-1','task-2','task-3'])
  })

  it('never reports as sent a prompt the quota refused, and sends it once that clears',async()=>{
    const t=setup();enable(t.store,'task-0');let refused=0
    const launch=relauncher(t.store,{send:async()=>{if(!refused++)throw new QuotaHeldError()}})
    await launch.relaunch.start()
    expect(launch.notice.mock.calls[0][1]).toContain(RECOVERY_REASON_LABELS.account_limited[0])
    await vi.waitFor(()=>expect(t.store.state.launchRelaunch?.['task-0']?.phase).toBe('sent'))
    expect(launch.send).toHaveBeenCalledTimes(2);expect(launch.notice).toHaveBeenCalledTimes(1)
  })

  it('tries again once a quota or sign-in problem at launch clears, with a single notice',async()=>{
    const t=setup();enable(t.store,'task-0','task-1')
    const blocked=new Map([['task-0','account_limited'],['task-1','archived']]);let checks=0
    const launch=relauncher(t.store,{blocked:{get:(id:string)=>{if(id==='task-0' && ++checks>3)blocked.delete(id);return blocked.get(id)}} as Map<string,string>})
    await launch.relaunch.start();expect(launch.send).not.toHaveBeenCalled()
    await vi.waitFor(()=>expect(launch.send).toHaveBeenCalledTimes(1))
    expect(launch.send.mock.calls[0][0]).toBe('task-0');expect(launch.notice).toHaveBeenCalledTimes(2)
    // Resumed by hand meanwhile: nothing left to relaunch hours later.
    const other=setup();enable(other.store,'task-0');const later=relauncher(other.store,{blocked:new Map([['task-0','account_limited']])})
    Object.assign((later.relaunch as any).deps,{lastActivity:()=>1_000_000_000+5*60_000});await later.relaunch.start();await new Promise(resolve=>setTimeout(resolve,5));expect(later.send).not.toHaveBeenCalled()
    expect(launchViews(t.store,id=>id)).toMatchObject([{id:'task-0',health:'ok'},{id:'task-1',health:'bad',note:expect.any(String)}])
  })
  it('does not send a conversation given wider permissions the prompt set before, and says why',async()=>{
    const t=setup(),ranks:Record<string,number|undefined>={'task-0':4,'task-1':0,'task-2':4,'task-3':undefined}
    t.store.patchSession('task-0',{launchRelaunch:{addedAt:1,prompt:'Planted in Plan mode.',rank:0}})
    t.store.patchSession('task-1',{launchRelaunch:{addedAt:2,rank:4}})
    // Saved by an earlier version: taken as set with the permissions of today, once.
    t.store.patchSession('task-2',{launchRelaunch:{addedAt:3,prompt:'Watch the deploy.'}})
    t.store.patchSession('task-3',{launchRelaunch:{addedAt:4}})
    const rank=(id:string)=>ranks[id]
    const first=relauncher(t.store,{launchId:'first',rank});await first.relaunch.start()
    expect(first.send.mock.calls.map(call=>call[0])).toEqual(['task-1','task-2','task-3'])
    expect(new Store(t.store.dir).state.launchRelaunch?.['task-0']).toMatchObject({phase:'skipped',reason:'permissions_widened'})
    expect(first.notice.mock.calls).toEqual([['task-0',expect.stringContaining('permissions')]]);expect(first.unread).toHaveBeenCalledWith('task-0')
    expect(launchViews(t.store,id=>id)[0]).toMatchObject({id:'task-0',health:'bad',note:expect.stringContaining('permissions')})
    const saved=new Store(t.store.dir)
    expect(['task-2','task-3'].map(id=>saved.session(id).launchRelaunch)).toEqual([{addedAt:3,prompt:'Watch the deploy.',rank:4},{addedAt:4}])
    // Next launch: narrower permissions are fine, wider ones are not, and the earlier version's row is no longer an exception.
    ranks['task-0']=0;ranks['task-1']=2;saved.patchSession('task-2',{launchRelaunch:{...saved.session('task-2').launchRelaunch!,rank:1}})
    const next=relauncher(saved,{launchId:'next',now:1_000_000_000+3*60_000,rank});await next.relaunch.start()
    expect(next.send.mock.calls.map(call=>call[0])).toEqual(['task-0','task-1','task-3'])
    expect(saved.state.launchRelaunch?.['task-2']).toMatchObject({phase:'skipped',reason:'permissions_widened'})
  })
  it('resumes interrupted work through Recovery instead of sending a second prompt',async()=>{
    const t=setup()
    t.setActive(['task-0','task-1']);t.recovery.sync();t.stopAndReopen()
    t.recovery.markManualContinuation('task-1')
    expect([t.recovery.phase('task-0'),t.recovery.phase('task-1')]).toEqual(['pending',undefined])
    enable(t.store,'task-0','task-2')
    const launch=relauncher(t.store,{recovery:()=>t.recovery})
    await launch.relaunch.start()
    expect(t.send.mock.calls.map(call=>[call[0],call[1]])).toEqual([['task-0',RESUME_INTERRUPTED_PROMPT]])
    expect(launch.send.mock.calls).toEqual([['task-2',LAUNCH_RELAUNCH_PROMPT]])
    expect(t.store.state.launchRelaunch?.['task-0']).toMatchObject({phase:'resumed'})
    // Neither a later Resume all nor another boot in this process sends it again.
    await t.recovery.resume()
    await launch.relaunch.start()
    expect(t.send).toHaveBeenCalledTimes(1)
    expect(launch.send).toHaveBeenCalledTimes(1)
  })

  it('keeps only valid saved settings and outcomes',()=>{
    const t=setup()
    t.store.patchSession('task-0',{launchRelaunch:{addedAt:5,prompt:'  go  '}})
    t.store.patchSession('task-1',{launchRelaunch:{addedAt:-1} as any})
    t.store.patchSession('task-2',{deleted:true,launchRelaunch:{addedAt:3}})
    t.store.state.launchRelaunch={'task-0':{launchId:'l',phase:'sent',at:1},'task-1':{launchId:'l',phase:'bogus',at:1} as any}
    t.store.flush()
    const restored=new Store(t.store.dir)
    expect([restored.session('task-0').launchRelaunch,restored.session('task-1').launchRelaunch,restored.session('task-2').launchRelaunch]).toEqual([{addedAt:5,prompt:'go'},undefined,undefined])
    expect(Object.keys(restored.state.launchRelaunch!)).toEqual(['task-0'])
  })
  it('continues through Recovery a relaunch interrupted after its turn started, unless that was moments ago',async()=>{
    const t=setup();enable(t.store,'task-0')
    t.setActive(['task-0']);t.recovery.sync();t.stopAndReopen()
    t.store.state.launchRelaunch={'task-0':{launchId:'old',phase:'sending',at:1_000_000_000-30_000}}
    const soon=relauncher(t.store,{recovery:()=>t.recovery})
    await soon.relaunch.start()
    expect(t.send).not.toHaveBeenCalled()
    expect(t.store.state.launchRelaunch?.['task-0']).toMatchObject({phase:'skipped',reason:'sent_recently'})
    t.store.state.launchRelaunch={'task-0':{launchId:'old',phase:'sending',at:1}}
    const later=relauncher(t.store,{recovery:()=>t.recovery,launchId:'later'})
    await later.relaunch.start()
    expect(t.send.mock.calls.map(call=>call[1])).toEqual([RESUME_INTERRUPTED_PROMPT])
    expect(later.send).not.toHaveBeenCalled()
  })
  it('leaves a resume Recovery is already confirming alone',async()=>{
    const t=setup();enable(t.store,'task-0')
    t.store.state.recovery={'task-0':{...t.contexts.get('task-0')!,phase:'uncertain',at:1,reasonCode:'send_unconfirmed'}}
    const launch=relauncher(t.store,{recovery:()=>t.recovery})
    await launch.relaunch.start()
    expect(launch.send).not.toHaveBeenCalled();expect(t.send).not.toHaveBeenCalled()
    expect(t.store.state.launchRelaunch?.['task-0']).toMatchObject({phase:'skipped',reason:'recovery_active'})
  })
})
