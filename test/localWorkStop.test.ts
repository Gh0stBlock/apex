import {expect,it,vi} from 'vitest'
import {localWorkFixture} from './localWorkFixture'

it('keeps background tasks such as a dev server running on a response Stop, as before',async()=>{
  const t=localWorkFixture()
  try{
    const proc=await t.background()
    await t.engines.interrupt('main')
    expect(proc.requests.some(call=>call.subtype==='stop_task')).toBe(false)
    expect(proc.alive).toBe(true);expect(proc.stopCalls).toBe(0)
    expect(t.engines.summary('main')?.background).toMatchObject({count:1})
    await expect(t.engines.update('main',{accountId:'b'})).rejects.toThrow('Arrêter le travail local')
  }finally{await t.dispose()}
})
it('does not announce pending settings for a conversation that uses the default effort',async()=>{
  const t=localWorkFixture()
  try{
    await t.background()
    expect(t.store.session('main').effort).toBeUndefined();expect(t.engines.summary('main')?.pendingConfiguration).toBe(false)
    t.store.patchSession('main',{effort:'low'});expect(t.engines.summary('main')?.pendingConfiguration).toBe(true)
  }finally{await t.dispose()}
})
it('stops background-only local work and then permits switching account without resending a prompt',async()=>{
  const t=localWorkFixture()
  try{
    const proc=await t.background(),other=await t.background('other')
    expect(t.engines.summary('main')).toMatchObject({status:'idle',background:{count:1}})
    await expect(t.engines.update('main',{accountId:'b'})).rejects.toThrow('Attends la fin')
    await t.engines.interrupt('main','local')
    expect(proc.requests.some(call=>call.subtype==='stop_task' && call.extra.task_id==='background-main')).toBe(true)
    expect(proc.alive).toBe(false);expect(other.alive).toBe(true)
    await t.engines.update('main',{accountId:'b'})
    expect(t.engines.summary('main')?.accountId).toBe('b')
    expect(proc.sent).toHaveLength(1);expect(other.sent).toHaveLength(1)
  }finally{await t.dispose()}
})
it('coalesces local stops, lets a local stop supersede a response Stop, and waits for exit before changing account',async()=>{
  const t=localWorkFixture();let release!:()=>void
  try{
    const proc=await t.background();proc.stopBarrier=new Promise(resolve=>{release=resolve})
    const response=t.engines.interrupt('main'),first=t.engines.interrupt('main','local'),second=t.engines.interrupt('main','local'),third=t.engines.interrupt('main')
    expect(first).toBe(second);expect(third).toBe(first);expect(response).not.toBe(first)
    await vi.waitFor(()=>expect(proc.stopCalls).toBe(1))
    const changing=t.engines.update('main',{accountId:'b'});await Promise.resolve()
    expect(t.store.session('main').accountId).toBe('a')
    release();await response;await first;await changing
    expect(t.store.session('main').accountId).toBe('b');expect(proc.stopCalls).toBe(1)
  }finally{release?.();await t.dispose()}
})
it('allows a new account after query exit but keeps tasks unconfirmed when cancellation was not acknowledged',async()=>{
  const t=localWorkFixture()
  try{
    const proc=await t.background();proc.failTaskStop=true
    await t.engines.interrupt('main','local')
    expect(proc.alive).toBe(false)
    expect(t.engines.summary('main')?.background).toMatchObject({count:1,unconfirmed:true})
    await t.engines.update('main',{accountId:'b'})
    expect(t.store.session('main').accountId).toBe('b');expect(proc.sent).toHaveLength(1)
  }finally{await t.dispose()}
})
it('does not claim a successful stop or permit account switching when neither task cancellation nor process exit succeeds',async()=>{
  const t=localWorkFixture()
  try{
    const proc=await t.background();proc.failTaskStop=true;proc.failStop=true
    await expect(t.engines.interrupt('main','local')).rejects.toThrow('Process exit not acknowledged')
    expect(proc.alive).toBe(true);expect(t.engines.summary('main')?.background?.count).toBe(1);expect(t.engines.summary('main')?.background?.unconfirmed).not.toBe(true)
    await expect(t.engines.update('main',{accountId:'b'})).rejects.toThrow('travail local')
    expect(t.store.session('main').accountId).toBe('a')
    proc.failStop=false;await t.engines.interrupt('main','local')
    await t.engines.update('main',{accountId:'b'});expect(t.store.session('main').accountId).toBe('b')
  }finally{await t.dispose()}
})
it('does not make an unrelated setting wait for, or fail with, a failed local stop',async()=>{
  const t=localWorkFixture()
  try{
    const proc=await t.background();proc.failTaskStop=true;proc.failStop=true
    const stopping=t.engines.interrupt('main','local'),failed=expect(stopping).rejects.toThrow('Process exit not acknowledged')
    await t.engines.update('main',{permissionMode:'plan'});await failed
    expect(t.store.session('main').permissionMode).toBe('plan')
  }finally{await t.dispose()}
})
it('reports a bounded Stop timeout without clearing still-live work',async()=>{
  const t=localWorkFixture();let release!:()=>void
  try{
    const proc=await t.background();proc.failTaskStop=true;proc.stopBarrier=new Promise(resolve=>{release=resolve})
    vi.useFakeTimers()
    const stopping=expect(t.engines.interrupt('main','local')).rejects.toThrow('Arrêt local non confirmé')
    await vi.advanceTimersByTimeAsync(6001);await stopping
    expect(proc.alive).toBe(true);expect(t.engines.summary('main')?.background?.count).toBe(1)
    release()
  }finally{vi.useRealTimers();release?.();await t.dispose()}
})
it('retains late task signals as unconfirmed and never forwards them to a new account',async()=>{
  const t=localWorkFixture();let release!:()=>void
  try{
    const proc=await t.background();proc.stopBarrier=new Promise(resolve=>{release=resolve})
    const stopped=t.engines.interrupt('main','local');await vi.waitFor(()=>expect(proc.stopCalls).toBe(1))
    proc.say({type:'system',subtype:'task_started',task_id:'late-task',description:'Late signal'})
    release();await stopped
    expect(t.engines.summary('main')?.background).toMatchObject({count:1,unconfirmed:true,tasks:[{id:'late-task'}]})
    await t.engines.update('main',{accountId:'b'})
    expect(t.procs).toHaveLength(1);expect(proc.sent).toHaveLength(1)
  }finally{release?.();await t.dispose()}
})
