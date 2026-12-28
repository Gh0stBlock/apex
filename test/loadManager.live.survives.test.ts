import {afterAll,describe,expect,vi} from 'vitest'
import {alive,pause,removeBundle,until} from './loadManagerFixture'
import {away,clean,HERE,live,LOST_FOR_GOOD,peak} from './loadManagerLiveHelper'

vi.setConfig({testTimeout:120_000,maxConcurrency:16})
afterAll(removeBundle)

describe('what survives what',()=>{
  live('queue killed: running commands go on and still count, waiting ones keep their place',away(),async it=>{
    const running=it.vitest('running',{ms:16_000,exit:5},HERE),names=['a','b','c','d','e'],waiting=[]
    await until('the first one starts',()=>it.starts('running')[0])
    const far=it.tsc('far',{ms:3500,exit:6})
    await until('the remote one starts',()=>it.starts('far')[0]?.where==='m1')
    for(const [i,name] of names.entries()) {
      waiting.push(it.tsc(name,{ms:300},{env:HERE}))
      await until('it is in the line',()=>it.view().jobs.length>i+2 || it.starts(name)[0])
    }
    await until('a second one starts beside it',()=>it.starts('a')[0])
    await it.queueKill()
    // The remote command ends while nobody listens: its result must not depend on it.
    expect(await far.done).toMatchObject({code:6,signal:null,err:''})
    await it.queueUp()
    await until('the running command is known again',()=>it.view().jobs.some(job=>job.state==='running' && job.kind==='tests'))
    for(const run of waiting)clean(await run.done)
    clean(await running.done,5)
    expect(it.starts().filter(line=>names.includes(line.name)).map(line=>line.name)).toEqual(names)
    expect(it.starts()).toHaveLength(7)
    expect(peak(it.log(),line=>line.name==='running'?6:2)).toBeLessThanOrEqual(8)
  })
  live('a queue that restarts hears the end of a command that ran on a machine',away(),async it=>{
    const far=it.tsc('far',{ms:4000,exit:6})
    await until('it starts there',()=>it.starts('far')[0])
    await it.queueKill();await it.queueUp()
    expect(it.view().jobs).toMatchObject([{state:'running',place:'machine:m1'}])
    clean(await far.done,6)
    await until('its end',()=>it.view().finished[0])
    expect(it.view()).toMatchObject({jobs:[],finished:[{place:'machine:m1',end:'seen',exit:6}]})
  })
  live('no queue any more: one at a time, at the size the project gives, and the next queue counts the one that runs',{busy:10,aloneAfter:2},async it=>{
    const waiting=['a','b','c'].map(name=>it.vitest(name,{ms:700}))
    // On a slow machine the first may already run alone.
    await until('all of them asked',()=>it.waiting()+it.starts().length>=3)
    await it.queueKill()
    for(const run of waiting)clean(await run.done)
    const late=it.vitest('late',{ms:5000})
    await until('one more starts',()=>it.starts('late')[0])
    expect(peak(it.log(),()=>1)).toBe(1)
    // Nobody read the configuration of the project: nothing is added that could win over it.
    for(const line of it.starts())expect(Object.keys(line.env).filter(name=>/^(?:VITEST|RUST|FOUNDRY)_/.test(name))).toEqual([])
    it.mac({busy:2})
    await it.queueUp()
    clean(await it.vitest('next').done);clean(await late.done)
    expect(Number(it.starts('next')[0].env.VITEST_MAX_THREADS)).toBeLessThanOrEqual(4)
  })
  live('a queue that hangs is the same as no queue',{busy:10,aloneAfter:2},async it=>{
    const run=it.tsc('a',{exit:3})
    await until('it waits',()=>it.waiting()===1)
    it.queueSignal('SIGSTOP')
    try{clean(await run.done,3);clean(await it.tsc('b').done)}finally{it.queueSignal('SIGCONT')}
  })
  live('a queue that hangs is replaced, and nobody loses its place',{busy:10,pulse:300},async it=>{
    const runs=[]
    for(const name of ['a','b','c']){runs.push(it.tsc(name));await until('it waits',()=>it.waiting()===runs.length)}
    const before=it.view().jobs.map(job=>job.id),old=it.queuePid
    it.queueSignal('SIGSTOP')
    await until('another one takes its place',()=>it.queuePid!==old && it.view().status==='on' && it.waiting()===3)
    expect(it.view().jobs.map(job=>job.id)).toEqual(before)
    expect(alive(old)).toBe(false)
    it.mac({busy:0})
    for(const run of runs)clean(await run.done)
  })
  for(const [engine,conversation] of [['its engine','conversation-1'],['the engine of several conversations','']]) {
    live(`Apex and ${engine} killed: what waited never runs`,{busy:2,aloneAfter:2},async it=>{
      const parent=it.engine(conversation,it.argv('vitest','one',{ms:60_000}),it.argv('vitest','two',{ms:60_000}))
      await until('one runs and one waits',()=>it.starts().length===1 && it.waiting()===1)
      const other=it.starts()[0].name==='one'?'two':'one'
      parent.kill('SIGKILL');await it.queueKill()
      await pause(6000)
      expect(it.starts(other)).toEqual([])
    })
    live(`Apex and ${engine} killed: what still runs is stopped at the next start, with its children`,{},async it=>{
      const parent=it.engine(conversation,it.argv('vitest','runs',{nested:['sleep','60']}))
      const job=(await until('it runs',()=>it.starts('runs')[0])).pid,child=await until('its child',()=>it.childOf(job))
      parent.kill('SIGKILL');await it.queueKill()
      await it.apex()
      await until('the leftovers stop',()=>!alive(job) && !alive(child))
      clean(await it.tsc('after').done)
    })
  }
  live('machine lost before the start: the next one takes it, and nothing is said',away({m1:['lost-before'],m2:['ok']}),async it=>{
    expect(await it.tsc('a',{ms:100,out:'x',exit:2}).done).toMatchObject({code:2,out:'x',err:''})
    expect(it.runs().map(call=>call.args[call.args.indexOf('--machine')+1])).toEqual(['m1','m2'])
    expect(it.starts().map(line=>line.where)).toEqual(['m2'])
  })
  for(const ending of ['lost-143','lost-255','no-answer'])live(`${ending} after the start is never a result: a harmless command runs once more, elsewhere, and says so`,away({m1:[ending],m2:['ok']}),async it=>{
    const ended=await it.tsc('a',{ms:1500,exit:1}).done
    expect(it.starts().map(line=>line.where)).toEqual(['m1','m2'])
    expect(ended.code).toBe(1)
    expect(ended.err).toMatch(/^\[apex\] [^\n]*lost[^\n]*\n$/)
  })
  live('lost twice: exit 76 and one clear sentence, never a third run',away({m1:['lost-143'],m2:['lost-255'],m3:['ok']}),async it=>{
    const ended=await it.tsc('a',{ms:1500}).done
    expect(it.starts().map(line=>line.where)).toEqual(['m1','m2'])
    expect(ended.code).toBe(76)
    expect(ended.err.endsWith(LOST_FOR_GOOD)).toBe(true)
    await until('the view says that the end is unknown',()=>it.view().finished[0])
    expect(it.view().finished).toMatchObject([{end:'unknown',exit:null}])
  })
  live('a command that writes is not run again: exit 76 and the same sentence',away({m1:['lost-143'],m2:['ok']}),async it=>{
    expect(await it.lintFix('a',{ms:1500}).done).toMatchObject({code:76,err:LOST_FOR_GOOD})
    expect(it.starts().map(line=>line.where)).toEqual(['m1'])
  })
  live('a silent machine gets nothing new and is never stopped',{allowed:true,machines:{machines:[{id:'m1',state:'silent',places:8}]}},async it=>{
    clean(await it.tsc('a').done)
    expect(it.starts()[0].where).toBe('mac')
    expect(it.calls().filter(call=>call.verb!=='info')).toEqual([])
  })
})
