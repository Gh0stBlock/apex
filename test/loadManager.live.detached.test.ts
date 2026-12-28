import {afterAll,describe,expect,vi} from 'vitest'
import {alive,LoadRig,pause,removeBundle,until} from './loadManagerFixture'
import {live} from './loadManagerLiveHelper'

vi.setConfig({testTimeout:120_000,maxConcurrency:6})
afterAll(removeBundle)

describe('a command detached from its conversation, whose engine Apex stops because it is idle',()=>{
  /** `nohup <command> > out.log 2>&1 &`, then the turn ends, and five minutes later the engine: here a few seconds. */
  async function detached(it:LoadRig,name:string,ms:number,ready:()=>unknown):Promise<void> {
    const engine=it.engine('conversation-1',['sh','-c',`nohup ${it.argv('vitest',name,{ms}).map(arg=>`'${arg}'`).join(' ')} > out.log 2>&1 & sleep 2`])
    await until('the queue knows it',ready)
    await pause(8500)
    await it.idleStop(engine)
  }
  for(const [what,change] of [['the queue is replaced',async it=>{await it.queueKill();await it.queueUp()}],['the module is switched off, then on',async it=>{await it.switchOff();await it.apex()}]] as [string,(it:LoadRig)=>Promise<void>][])
    live(`${what}: it goes on`,{},async it=>{
      await detached(it,'long',60_000,()=>it.starts('long')[0])
      const [{pid}]=it.starts('long')
      expect(alive(pid)).toBe(true)
      await change(it);await pause(2500)
      expect(alive(pid)).toBe(true)
    })
  live('it was still waiting: it runs later',{busy:10},async it=>{
    await detached(it,'later',50,()=>it.waiting()===1)
    await pause(2500)
    expect(it.waiting()).toBe(1)
    it.mac({busy:0})
    await until('it runs to its end',()=>it.log('later').find(line=>line.ev==='end'))
  })
})
