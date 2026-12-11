import {existsSync,readdirSync,readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {afterAll,afterEach,describe,expect,it} from 'vitest'
import {APP,cleanWatchdogFixtures,opened,removeFakeBin,stuckApex,world} from './watchdogFixture'

afterEach(cleanWatchdogFixtures)
afterAll(removeFakeBin)

describe.skipIf(!existsSync('/bin/zsh'))('watchdog script',()=>{
  it('samples, stops and relaunches an Apex whose main process has been silent for 3 minutes, then ends the restart once it beats',async()=>{
    const apex=stuckApex()
    const w=world({pid:apex.pid,age:400})
    await w.run()
    expect(await apex.exited).toBe('SIGTERM')
    expect(w.calls()).toContain(`sample ${apex.pid} 3 -file ${w.remote}/stall-`)
    expect(opened(w.calls())).toBe(`open -g -a ${APP}`)
    expect(JSON.parse(w.marker())).toMatchObject({pid:apex.pid,reason:'stalled'})
    expect(JSON.parse(w.marker()).silentFor).toBeGreaterThanOrEqual(400)
    expect(w.log()).toContain(`restarting Apex: main process ${apex.pid} silent for`)
    expect(w.restarting()).toBe(true)
    await w.run()
    expect(w.restarting()).toBe(false)
    expect(opened(w.calls())).toBe(`open -g -a ${APP}`)
  })

  it('kills an Apex that ignores TERM, and the helpers that could keep the iPhone port',async()=>{
    const apex=stuckApex(true),helper=stuckApex()
    const w=world({pid:apex.pid,age:400,helpers:[helper.pid]})
    await w.run()
    expect(await apex.exited).toBe('SIGKILL')
    expect(await helper.exited).toBe('SIGKILL')
    expect(w.log()).toContain('ignored TERM: killing')
    expect(opened(w.calls())).toBe(`open -g -a ${APP}`)
  },30_000)

  it('relaunches an Apex that disappeared without quitting',async()=>{
    const w=world({pid:999999,age:60})
    await w.run()
    expect(opened(w.calls())).toBe(`open -g -a ${APP}`)
    expect(JSON.parse(w.marker()).reason).toBe('gone')
  })

  it('relaunches a crashed Apex whose pid now belongs to another program, leaving that program alone',async()=>{
    const other=stuckApex()
    const w=world({pid:other.pid,age:60,command:'/usr/bin/something-else',apexPids:[]})
    await w.run()
    expect(opened(w.calls())).toBe(`open -g -a ${APP}`)
    expect(JSON.parse(w.marker()).reason).toBe('gone')
    expect(process.kill(other.pid,0)).toBe(true)
  })

  it('keeps reopening Apex until the new one beats (open failed), but drops a restart left by a reboot',async()=>{
    const w=world({pid:999999,age:60})
    w.setOpen('fail')
    await w.run()
    expect(w.log()).toContain('relaunch failed')
    expect(w.restarting()).toBe(true)
    w.setOpen('apex')
    await w.run()
    expect(w.log()).toContain('not back after a restart')
    expect(opened(w.calls()).split('\n')).toHaveLength(2)
    await w.run()
    expect(w.restarting()).toBe(false)
    const old=world({state:'stopped',pid:999999,age:4000,apexPids:[],marker:1000});await old.run()
    expect(opened(old.calls())).toBe('');expect(old.restarting()).toBe(false)
    const updating=world({state:'stopped',pid:999999,age:60,apexPids:[],marker:40,installer:true});await updating.run()
    expect(opened(updating.calls())).toBe('')
  })

  it('ends a restart when the new Apex is quit right away (Cmd+Q), but not on the stopped Apex\'s own last heartbeat',async()=>{
    const w=world({pid:999999,age:60})
    await w.run()
    const fresh=w.beat()
    process.kill(fresh.pid,'SIGKILL')
    writeFileSync(join(w.remote,'heartbeat.json'),JSON.stringify({pid:fresh.pid,at:fresh.at,state:'stopped'}))
    await w.run()
    expect(w.restarting()).toBe(false)
    expect(opened(w.calls()).split('\n')).toHaveLength(1)
    // Only the Apex that was stopped wrote "stopped" (on TERM): the restart is not over, Apex is reopened.
    const old=world({pid:999999,age:0,state:'stopped',apexPids:[],marker:10})
    await old.run()
    expect(opened(old.calls())).toBe(`open -g -a ${APP}`)
  })

  it('remembers between checks: no second reopen within 30 s of the first',async()=>{
    const w=world({pid:999999,age:60})
    w.setOpen('fail')
    await w.run({APEX_WATCHDOG_ONCE:'',APEX_TICKS:'3',APEX_TICK:'0'})
    expect(opened(w.calls()).split('\n')).toHaveLength(1)
    expect(w.restarting()).toBe(true)
  })

  it('reopens Apex when an update closed it and nothing relaunched it, not too early, not over a running installer',async()=>{
    const late=world({pid:999999,age:400,state:'updating'});await late.run()
    expect(opened(late.calls())).toBe(`open -g -a ${APP}`)
    expect(JSON.parse(late.marker()).reason).toBe('update')
    for(const o of [{age:100},{age:400,installer:true},{age:400,awakeFor:20}]){
      const w=world({pid:999999,state:'updating',...o});await w.run()
      expect(opened(w.calls())).toBe('')
    }
    // An installer stuck for 15 min no longer holds Apex closed.
    const stuck=world({pid:999999,age:1000,state:'updating',installer:true});await stuck.run()
    expect(opened(stuck.calls())).toBe(`open -g -a ${APP}`)
  })

  it('stops an Apex stuck closing for an update (the installer gave up waiting) and reopens it',async()=>{
    const apex=stuckApex()
    const w=world({pid:apex.pid,age:400,state:'updating'})
    await w.run()
    expect(await apex.exited).toBe('SIGTERM')
    expect(opened(w.calls())).toBe(`open -g -a ${APP}`)
  })

  it('ends an Apex stuck closing after a quit and its helpers, without reopening what the user closed',async()=>{
    const apex=stuckApex(),helper=stuckApex()
    const w=world({pid:apex.pid,age:400,state:'stopped',helpers:[helper.pid]})
    await w.run()
    expect(await apex.exited).toBe('SIGTERM')
    expect(await helper.exited).toBe('SIGKILL')
    expect(opened(w.calls())).toBe('')
    expect(w.log()).toContain('has been closing for')
  })

  it('restarts at once on request, even with a fresh heartbeat and iPhone access off, without sampling',async()=>{
    const apex=stuckApex()
    const w=world({pid:apex.pid,age:2,status:'off',awakeFor:0,request:true})
    await w.run()
    expect(await apex.exited).toBe('SIGTERM')
    expect(w.request()).toBe(false);expect(w.answer()).toBe('accepted')
    expect(w.calls()).not.toContain('sample')
    expect(JSON.parse(w.marker()).reason).toBe('requested')
  })

  it('answers "recent" to a request right after a restart, and a clock that went back does not block requests',async()=>{
    const recent=world({age:2,request:true,restartedAgo:10});await recent.run()
    expect(recent.answer()).toBe('recent');expect(opened(recent.calls())).toBe('')
    // Restarted 2 min before the clock went back 10 min: the request must still be accepted.
    const back=world({pid:999999,age:2,request:true,restartedAgo:-480,clockBack:600});await back.run()
    expect(back.answer()).toBe('accepted');expect(opened(back.calls())).toBe(`open -g -a ${APP}`)
  })

  it('keeps the Mac awake while iPhone access is on, not when it is off nor after a normal quit',async()=>{
    const on=world({age:5});await on.run()
    expect(on.calls()).toMatch(/^caffeinate -i -w$/m)
    const off=world({age:5,status:'off'});await off.run()
    expect(off.calls()).toBe('')
    const quit=world({state:'stopped',pid:999999,age:4000,apexPids:[],tailscale:false,tick:30});await quit.run()
    expect(quit.calls()).toBe('')
  })

  it('reopens Tailscale when its network extension is gone',async()=>{
    const w=world({age:5,tailscale:false,tick:30})
    await w.run()
    expect(opened(w.calls())).toBe('open -g -a Tailscale')
    expect(w.log()).toContain('Tailscale network extension missing')
  })

  it.each([
    ['iPhone access is off',{status:'off'}],
    ['Apex is closing after a quit',{state:'stopped',age:60}],
    ['the heartbeat is fresh',{age:20}],
    ['the Mac has just woken up',{awakeFor:30}],
    ['iPhone access has been starting for less than 10 min',{age:5,status:'starting',statusAge:100}],
    ['an old "starting" was left by a previous Apex',{age:5,status:'starting',statusAge:700,statusPid:4242}]
  ])('does not restart Apex when %s',async(_name,o)=>{
    const apex=stuckApex()
    const w=world({pid:apex.pid,...o})
    await w.run()
    expect(opened(w.calls())).toBe('');expect(w.marker()).toBe('')
    expect(process.kill(apex.pid,0)).toBe(true)
  })

  it('restarts a beating Apex whose iPhone access has been stuck starting for 10 min',async()=>{
    const apex=stuckApex()
    const w=world({pid:apex.pid,age:5,status:'starting',statusAge:700})
    await w.run()
    expect(await apex.exited).toBe('SIGTERM')
    expect(JSON.parse(w.marker()).reason).toBe('access')
  })

  it('waits for another Apex instance to start, then restarts one that never beats (also after a quit), never on a full disk',async()=>{
    const stray=stuckApex()
    const starting=world({pid:999999,age:400,apexPids:[stray.pid]});await starting.run()
    expect(opened(starting.calls())).toBe('');expect(process.kill(stray.pid,0)).toBe(true)
    const frozen=world({pid:999999,age:400,apexPids:[stray.pid],strangerFor:200});await frozen.run()
    expect(await stray.exited).toBe('SIGTERM')
    expect(opened(frozen.calls())).toBe(`open -g -a ${APP}`)
    expect(frozen.log()).toContain('never wrote a heartbeat')
    expect(JSON.parse(frozen.marker()).silentFor).toBeLessThan(400)
    const relaunched=stuckApex()
    const login=world({pid:999999,age:4000,state:'stopped',apexPids:[relaunched.pid],strangerFor:200});await login.run()
    expect(await relaunched.exited).toBe('SIGTERM')
    const healthy=stuckApex()
    const full=world({pid:999999,age:4000,state:'stopped',apexPids:[healthy.pid],strangerFor:200,diskFull:true});await full.run()
    expect(opened(full.calls())).toBe('');expect(process.kill(healthy.pid,0)).toBe(true)
  },30_000)

  it('does not restart a frozen-looking Apex when the disk is full (the heartbeat file is what failed)',async()=>{
    const apex=stuckApex()
    const w=world({pid:apex.pid,age:400,diskFull:true})
    await w.run()
    expect(opened(w.calls())).toBe('');expect(process.kill(apex.pid,0)).toBe(true)
    expect(w.log()).toContain('disk is full')
  })

  it('still helps while Apex reports "waiting-tailscale" or "error": access is read from config.json',async()=>{
    const w=world({age:5,status:'waiting-tailscale',tailscale:false,tick:30})
    await w.run()
    expect(w.calls()).toMatch(/^caffeinate -i -w$/m)
    expect(opened(w.calls())).toBe('open -g -a Tailscale')
  })

  it('ignores a restart request while an update is being installed, and says so',async()=>{
    for(const o of [{age:20},{age:400,installer:true}]){
      const w=world({pid:999999,state:'updating',request:true,...o})
      await w.run()
      expect(opened(w.calls())).toBe('');expect(w.request()).toBe(false)
      expect(w.log()).toContain('an update is being installed')
      expect(w.answer()).toBe('updating')
    }
  })

  it('keeps only the five latest stall samples and trims an oversized log',async()=>{
    const apex=stuckApex()
    const w=world({pid:apex.pid,age:400})
    for(let i=0;i<8;i++)writeFileSync(join(w.remote,`stall-2026010${i}-000000.txt`),'x')
    writeFileSync(join(w.remote,'watchdog.log'),'old line\n'.repeat(70_000))
    await w.run()
    expect(readdirSync(w.remote).filter(name=>name.startsWith('stall-'))).toHaveLength(5)
    expect(readFileSync(join(w.remote,'watchdog.log'),'utf8').split('\n').length).toBeLessThanOrEqual(2001)
  })
})
