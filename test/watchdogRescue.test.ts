import {existsSync} from 'node:fs'
import {afterAll,afterEach,describe,expect,it} from 'vitest'
import {cleanWatchdogFixtures,opened,removeFakeBin,stuckApex,until,world} from './watchdogFixture'

afterEach(cleanWatchdogFixtures)
afterAll(removeFakeBin)

describe.skipIf(!existsSync('/bin/zsh'))('watchdog rescue',()=>{
  it('rescue: reports a live, a frozen and a closed Apex in plain words',async()=>{
    const apex=stuckApex()
    expect(await world({pid:apex.pid,age:3}).rescue('status')).toMatch(/Apex répond \(signe de vie il y a \d s\)\.\nAccès iPhone : on\nGardien : actif/)
    expect(await world({pid:apex.pid,age:400}).rescue('status')).toContain('Apex ne répond plus depuis 6 min')
    expect(await world({state:'stopped'}).rescue('anything else')).toContain('Apex est fermé')
    expect(await world({beat:false}).rescue('status')).toContain("Apex n'est pas lancé")
    expect(await world({beat:false,watchdog:'absent'}).rescue('status')).toContain('Gardien : absent')
  })

  it('rescue: "restart" asks the watchdog, which restarts Apex, and confirms the new process',async()=>{
    const apex=stuckApex()
    // A long consume window (60 polls, the happy path ends at the first one that sees the request gone).
    const w=world({pid:apex.pid,age:3,consume:60})
    const answer=w.rescue('restart')
    await until(()=>w.request(),'the restart request')
    expect(w.request()).toBe(true)
    await w.run()
    const out=await answer
    expect(out).toContain('Relance demandée au gardien')
    expect(out).toMatch(/Apex relancé \(process \d+\), accès iPhone revenu\./)
    expect(await apex.exited).toBe('SIGTERM')
  })

  it('rescue: restarts Apex itself when the watchdog never picks the request up',async()=>{
    const apex=stuckApex()
    const w=world({pid:apex.pid,age:3,watchdog:'stuck'})
    const out=await w.rescue('  Restart\n')
    expect(out).toContain('Gardien indisponible : relance directe.')
    expect(out).toMatch(/Apex relancé \(process \d+\), accès iPhone revenu\./)
    expect(w.calls()).toContain('launchctl kickstart -k')
    expect(w.request()).toBe(false)
    expect(await apex.exited).toBe('SIGTERM')
  },30_000)

  it('rescue: restarts Apex itself when the watchdog is not loaded and cannot be',async()=>{
    const apex=stuckApex()
    const w=world({pid:apex.pid,age:3,watchdog:'absent'})
    const out=await w.rescue('restart')
    expect(w.calls()).toContain('launchctl bootstrap')
    expect(out).toContain('Gardien indisponible : relance directe.')
    expect(out).toMatch(/Apex relancé \(process \d+\)/)
  },30_000)

  it('rescue: waits for a restart the watchdog is already doing, but not for one left by a dead watchdog',async()=>{
    const busy=stuckApex()
    const w=world({pid:busy.pid,age:3,watchdog:'stuck',marker:5})
    const answer=w.rescue('restart')
    // Third "launchctl print": the "already restarting" branch, after the request went unconsumed.
    await until(()=>w.calls().split('\n').filter(line=>line.startsWith('launchctl print')).length>=3 && !w.request(),'the rescue to give up on its request')
    // The busy watchdog finishes its own restart; no request may be left behind for a later watchdog.
    expect(w.request()).toBe(false)
    process.kill(busy.pid,'SIGTERM');await w.openApex()
    const out=await answer
    expect(out).toContain('Le gardien relance déjà Apex')
    expect(w.calls()).not.toContain('kickstart')
    expect(out).toMatch(/Apex relancé \(process \d+\)/)
    const stale=stuckApex()
    const dead=world({pid:stale.pid,age:3,watchdog:'stuck',marker:300})
    const out2=await dead.rescue('restart')
    expect(dead.calls()).toContain('kickstart -k')
    expect(out2).toContain('Gardien indisponible : relance directe.')
  },40_000)

  it('rescue: never opens a second Apex while the watchdog is still restarting one',async()=>{
    const w=world({pid:999999,age:3,watchdog:'stuck',marker:5,apexPids:[],budget:3})
    const out=await w.rescue('restart')
    expect(out).toContain('Le gardien relance déjà Apex')
    expect(opened(w.calls())).toBe('')
    expect(out).toContain("Apex n'est pas encore revenu")
  },30_000)

  it('rescue: refuses a restart while an update may still be installing, even past 5 min',async()=>{
    const w=world({pid:999999,age:400,state:'updating',installer:true,watchdog:'absent'})
    expect(await w.rescue('restart')).toContain("Mise à jour d'Apex en cours")
    expect(opened(w.calls())).toBe('')
  })

  it('rescue: never confirms iPhone access from a status left by the previous Apex',async()=>{
    const apex=stuckApex()
    const w=world({pid:apex.pid,age:3,watchdog:'stuck',opensAccess:false,budget:3})
    const out=await w.rescue('restart')
    expect(out).toMatch(/Apex relancé \(process \d+\), accès iPhone pas encore prêt\./)
  },30_000)

  it('rescue: refuses to interrupt an update, and says so',async()=>{
    const w=world({pid:999999,age:20,state:'updating'})
    const out=await w.rescue('restart')
    expect(out).toContain("Mise à jour d'Apex en cours")
    expect(w.request()).toBe(false);expect(opened(w.calls())).toBe('')
  })
})
