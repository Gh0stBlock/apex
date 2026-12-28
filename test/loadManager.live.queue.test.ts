import {afterAll,describe,expect,vi} from 'vitest'
import {pause,removeBundle,until} from './loadManagerFixture'
import {clean,live,peak} from './loadManagerLiveHelper'

vi.setConfig({testTimeout:120_000,maxConcurrency:8})
afterAll(removeBundle)

describe('the queue of this Mac',()=>{
  live('twenty commands in the same second never pass together',{},async it=>{
    for(const one of await Promise.all(Array.from({length:20},(_,i)=>it.tsc(`t${i}`,{ms:400}).done)))clean(one)
    expect(it.starts()).toHaveLength(20)
    // Ten cores, two always free, two for each: four together, and the room is really used.
    expect(peak(it.log())).toBe(8)
  })
  live('what others use is not given: one at a time, and a test suite starts smaller',{busy:5},async it=>{
    for(const one of await Promise.all(['a','b','c'].map(name=>it.tsc(name,{ms:300}).done)))clean(one)
    expect(peak(it.log())).toBe(2)
    it.mac({busy:3})
    await until('the reading follows',()=>Math.abs((it.view().mac.busy ?? 0)-3)<0.01)
    clean(await it.vitest('suite').done)
    expect(it.starts('suite')[0].env).toMatchObject({VITEST_MAX_THREADS:'5',VITEST_MAX_FORKS:'5'})
  })
  live('a full Mac starts nothing new, says so once, and goes on by itself',{busy:10,tellAfter:1},async it=>{
    const run=it.tsc('a',{out:'done'})
    await until('the wrapper says that it waits',()=>run.err().includes('\n'))
    await pause(1500)
    expect(it.starts()).toEqual([])
    it.mac({busy:0})
    const ended=await run.done
    expect(ended).toMatchObject({code:0,out:'done'})
    expect(ended.err).toMatch(/^\[apex\] Waiting for room \([^\n]+\)\. It starts by itself, do not start it again\.\n$/)
  })
  live('first come, first served',{},async it=>{
    const runs=[it.vitest('big',{ms:2500})],names=['a','b','c','d','e']
    await until('the first one starts',()=>it.starts('big')[0])
    for(const [i,name] of names.entries()) {
      runs.push(it.tsc(name,{ms:300}))
      await until('it is in the line',()=>it.view().jobs.length>i+1 || it.starts(name)[0])
    }
    for(const run of runs)clean(await run.done)
    expect(it.starts().map(line=>line.name)).toEqual(['big',...names])
  })
  live('a command that waits for its own heavy command never blocks, even when it hides its environment',{busy:6},async it=>{
    clean(await it.tsc('outer',{nested:it.argv('tsc','inner',{ms:50})}).done)
    clean(await it.tsc('outer2',{bare:true,nested:it.argv('tsc','inner2',{ms:50,exit:4})}).done,4)
    expect(it.starts().map(line=>line.name)).toEqual(['outer','inner','outer2','inner2'])
  })
  live('a waiting command that is stopped leaves the line, a process left behind holds nothing',{busy:4},async it=>{
    const holder=it.vitest('holder',{ms:4000})
    await until('the first one starts',()=>it.starts('holder')[0])
    const stopped=([['SIGTERM',143],['SIGINT',130],['SIGKILL',137]] as const).map(([signal,code])=>({signal,code,run:it.vitest(signal)}))
    const last=it.vitest('last',{leaves:true})
    await until('all of them wait',()=>it.waiting()===4)
    for(const {signal,code,run} of stopped) {
      run.child.kill(signal)
      const ended=await run.done
      expect(ended.signal===signal || ended.code===code,`${signal} gave ${ended.code} ${ended.signal}`).toBe(true)
    }
    await until('one is left in the line',()=>it.waiting()===1)
    clean(await holder.done);clean(await last.done)
    expect(it.starts().map(line=>line.name)).toEqual(['holder','last'])
    await until('nothing holds a place',()=>it.view().jobs.length===0)
    clean(await it.vitest('after').done)
  })
})
