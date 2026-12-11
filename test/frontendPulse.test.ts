import {afterEach,expect,it,vi} from 'vitest'
import {FrontendPulse,terminate} from '../src/main/frontendPulse'

afterEach(()=>vi.useRealTimers())

function setup(){
  vi.useFakeTimers()
  const pings:number[]=[],stop=vi.fn()
  const pulse=new FrontendPulse({ping:nonce=>{pings.push(nonce)},stop},1000,3)
  return {pulse,pings,stop}
}

it('leaves a frontend that answers alone',()=>{
  const t=setup();t.pulse.start();t.pulse.start()
  for(let i=0;i<10;i++){vi.advanceTimersByTime(1000);t.pulse.pong(t.pings.at(-1))}
  expect(t.pings).toHaveLength(10);expect(t.stop).not.toHaveBeenCalled()
})

it('stops a frontend after three unanswered pings, once, and then stops pinging',()=>{
  const t=setup();t.pulse.start()
  vi.advanceTimersByTime(3000);expect(t.stop).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1000);expect(t.stop).toHaveBeenCalledTimes(1)
  vi.advanceTimersByTime(10_000);expect(t.stop).toHaveBeenCalledTimes(1);expect(t.pings).toEqual([1,2,3])
})

it('counts a late answer, ignores forged or unknown nonces, and survives a failing ping',()=>{
  const t=setup();t.pulse.start()
  vi.advanceTimersByTime(2000);t.pulse.pong(1)   // late but real: one miss left
  t.pulse.pong(99);t.pulse.pong('2')              // never sent / wrong type: ignored
  vi.advanceTimersByTime(2000);expect(t.stop).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1000);expect(t.stop).toHaveBeenCalledTimes(1)
  const broken=new FrontendPulse({ping:()=>{throw Error('gone')},stop:()=>{throw Error('gone')}},1000,1)
  broken.start();expect(()=>vi.advanceTimersByTime(5000)).not.toThrow()
})

it('dispose stops everything (frontend stopped on purpose)',()=>{
  const t=setup();t.pulse.start();t.pulse.dispose();vi.advanceTimersByTime(60_000)
  expect(t.pings).toEqual([]);expect(t.stop).not.toHaveBeenCalled()
})

it('counts a frontend that answers but is unhealthy (port closed, pool full) as silent',()=>{
  const t=setup();t.pulse.start()
  for(let i=0;i<4;i++){vi.advanceTimersByTime(1000);t.pulse.pong(t.pings.at(-1),false)}
  expect(t.stop).toHaveBeenCalledTimes(1)
  const fresh=setup();fresh.pulse.start()
  for(let i=0;i<6;i++){vi.advanceTimersByTime(1000);fresh.pulse.pong(fresh.pings.at(-1),true)}
  expect(fresh.stop).not.toHaveBeenCalled()
})

it('terminate: SIGTERM, then SIGKILL 5 s later only if the frontend has not exited',()=>{
  vi.useFakeTimers()
  const child=(pid?:number)=>{const on:Record<string,()=>void>={};return {pid,kill:vi.fn(()=>true),once:vi.fn((e:'exit'|'spawn',fn:()=>void)=>{on[e]=fn}),exit:()=>on.exit?.(),on}}
  const signal=vi.fn()
  const hung=child(41);terminate(hung,signal)
  expect(hung.kill).toHaveBeenCalledTimes(1);vi.advanceTimersByTime(4999);expect(signal).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1);expect(signal).toHaveBeenCalledWith(41,'SIGKILL')
  signal.mockClear()
  const clean=child(42);terminate(clean,signal);clean.exit();vi.advanceTimersByTime(10_000)
  expect(signal).not.toHaveBeenCalled()
  // Stopped before it spawned: killed again, with the SIGKILL fallback, once it has a pid.
  const early=child(undefined);terminate(early,signal);vi.advanceTimersByTime(10_000)
  expect(signal).not.toHaveBeenCalled()
  ;(early as {pid?:number}).pid=44;early.on.spawn?.()
  expect(early.kill).toHaveBeenCalledTimes(2);vi.advanceTimersByTime(5000);expect(signal).toHaveBeenCalledWith(44,'SIGKILL')
  signal.mockClear()
  const quick=child(undefined);terminate(quick,signal);quick.exit();(quick as {pid?:number}).pid=45;quick.on.spawn?.();vi.advanceTimersByTime(10_000)
  expect(signal).not.toHaveBeenCalled()
  const throwing={pid:43,kill:()=>{throw Error('gone')},once:()=>undefined}
  expect(()=>{terminate(throwing,()=>{throw Error('ESRCH')});vi.advanceTimersByTime(5000)}).not.toThrow()
})
