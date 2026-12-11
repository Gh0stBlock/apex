import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {afterEach,describe,expect,it,vi} from 'vitest'
import {ensureWatchdog,MainHeartbeat,rescueAuthorizedKey,rescueScript,takeWatchdogRestart,WATCHDOG_LABEL,WATCHDOG_SCRIPT,watchdogPlist} from '../src/main/watchdog'
import {cleanWatchdogFixtures,temp} from './watchdogFixture'

// The zsh agent and rescue run for real in watchdogAgent.test.ts and watchdogRescue.test.ts (one file each, so
// they run in parallel); this file keeps the in-process parts.
afterEach(()=>{vi.useRealTimers();cleanWatchdogFixtures()})

describe('MainHeartbeat',()=>{
  it('beats from the event loop, then marks a clean quit once and stays quiet',()=>{
    vi.useFakeTimers()
    const writes:string[]=[];let now=1_000_000
    const beat=new MainHeartbeat('/hb.json',42,{write:(_path,text)=>{writes.push(text)}},()=>now)
    beat.start(10_000);beat.start(10_000)
    expect(writes.map(text=>JSON.parse(text))).toEqual([{pid:42,at:1000,state:'running'}])
    now+=10_000;vi.advanceTimersByTime(10_000)
    expect(JSON.parse(writes.at(-1)!)).toEqual({pid:42,at:1010,state:'running'})
    beat.stop();beat.stop();beat.start()
    vi.advanceTimersByTime(60_000)
    expect(writes.map(text=>JSON.parse(text).state)).toEqual(['running','running','stopped'])
  })
  it('never throws when the file cannot be written',()=>{
    const beat=new MainHeartbeat('/hb.json',1,{write:()=>{throw Error('disk full')}})
    expect(()=>{beat.start();beat.stop()}).not.toThrow()
  })
})

describe('ensureWatchdog',()=>{
  function fake(loaded:boolean,files:Record<string,string>={},bootstrapFails=0) {
    const calls:string[][]=[]
    const deps={uid:501,script:'/data/watchdog/apex-watchdog.zsh',rescue:'/data/watchdog/apex-rescue.zsh',plist:'/home/Library/LaunchAgents/x.plist',remoteDir:'/data/remote',app:'/Applications/Apex.app',
      read:(path:string)=>files[path],write:vi.fn((path:string,text:string)=>{files[path]=text}),wait:vi.fn(async()=>{}),
      launchctl:vi.fn(async(args:string[])=>{calls.push(args);if(args[0]==='print')return loaded?0:113;if(args[0]==='bootstrap'){if(bootstrapFails-->0)return 5;loaded=true}return 0})}
    return {deps,calls,files}
  }
  it('installs once, then leaves a current, loaded agent alone',async()=>{
    const t=fake(false)
    expect(await ensureWatchdog(t.deps)).toBe('installed')
    expect(t.deps.write).toHaveBeenCalledTimes(3)
    expect(t.files['/data/watchdog/apex-watchdog.zsh']).toBe(WATCHDOG_SCRIPT)
    expect(t.files['/data/watchdog/apex-rescue.zsh']).toContain("'/data/remote'")
    expect(t.calls).toEqual([['print',`gui/501/${WATCHDOG_LABEL}`],['bootstrap','gui/501','/home/Library/LaunchAgents/x.plist']])
    t.calls.length=0
    expect(await ensureWatchdog(t.deps)).toBe('unchanged')
    expect(t.calls).toEqual([['print',`gui/501/${WATCHDOG_LABEL}`]])
  })
  it('reloads a running agent whose script changed, retrying while launchd finishes the bootout',async()=>{
    const t=fake(true,{'/data/watchdog/apex-watchdog.zsh':'old'},2)
    t.files['/data/watchdog/apex-rescue.zsh']=rescueScript({remoteDir:t.deps.remoteDir,app:t.deps.app,plist:t.deps.plist})
    t.files['/home/Library/LaunchAgents/x.plist']=watchdogPlist({script:t.deps.script,remoteDir:t.deps.remoteDir,app:t.deps.app})
    expect(await ensureWatchdog(t.deps)).toBe('updated')
    expect(t.calls.map(args=>args[0])).toEqual(['print','bootout','bootstrap','bootstrap','bootstrap'])
    expect(t.deps.write).toHaveBeenCalledTimes(1)
  })
  it('refreshes the rescue script without restarting the running agent',async()=>{
    const t=fake(true,{'/data/watchdog/apex-watchdog.zsh':WATCHDOG_SCRIPT,'/data/watchdog/apex-rescue.zsh':'old'})
    t.files['/home/Library/LaunchAgents/x.plist']=watchdogPlist({script:t.deps.script,remoteDir:t.deps.remoteDir,app:t.deps.app})
    expect(await ensureWatchdog(t.deps)).toBe('updated')
    expect(t.calls.map(args=>args[0])).toEqual(['print'])
  })
  it('restarts a loaded agent that stopped checking, but not one that just needed a moment after a wake',async()=>{
    const current=()=>{
      const t=fake(true,{'/data/watchdog/apex-watchdog.zsh':WATCHDOG_SCRIPT})
      t.files['/data/watchdog/apex-rescue.zsh']=rescueScript({remoteDir:t.deps.remoteDir,app:t.deps.app,plist:t.deps.plist})
      t.files['/home/Library/LaunchAgents/x.plist']=watchdogPlist({script:t.deps.script,remoteDir:t.deps.remoteDir,app:t.deps.app})
      return t
    }
    const stuck=current();const ages=[300,300]
    expect(await ensureWatchdog({...stuck.deps,tickAge:()=>ages.shift()})).toBe('restarted')
    expect(stuck.calls).toContainEqual(['kickstart','-k',`gui/501/${WATCHDOG_LABEL}`])
    expect(stuck.deps.wait).toHaveBeenCalledWith(15_000)
    const woke=current();const after=[300,3]
    expect(await ensureWatchdog({...woke.deps,tickAge:()=>after.shift()})).toBe('unchanged')
    expect(woke.calls.map(args=>args[0])).toEqual(['print'])
    const fresh=current()
    expect(await ensureWatchdog({...fresh.deps,tickAge:()=>undefined})).toBe('unchanged')
    expect(fresh.deps.wait).not.toHaveBeenCalled()
  })
  it('reports an agent launchd refuses',async()=>{
    const t=fake(false,{},99)
    await expect(ensureWatchdog(t.deps)).rejects.toThrow('could not be loaded')
    expect(t.deps.wait).toHaveBeenCalledTimes(4)
  })
  it('escapes paths in the launchd plist',()=>{
    const plist=watchdogPlist({script:'/a&b/<s>.zsh',remoteDir:'/r',app:'/Applications/Apex.app'})
    expect(plist).toContain('<string>/a&amp;b/&lt;s&gt;.zsh</string>')
    expect(plist).toContain(`<string>${WATCHDOG_LABEL}</string>`)
    expect(plist).toContain('<key>KeepAlive</key><true/>')
  })
})

describe('takeWatchdogRestart',()=>{
  it('reads the restart note once',()=>{
    const dir=temp()
    expect(takeWatchdogRestart(dir)).toBeNull()
    writeFileSync(join(dir,'watchdog-restart.json'),'{"at":1700000000,"silentFor":240,"pid":9,"reason":"stalled"}')
    expect(takeWatchdogRestart(dir)).toEqual({at:1700000000,silentFor:240,reason:'stalled'})
    expect(takeWatchdogRestart(dir)).toBeNull()
    writeFileSync(join(dir,'watchdog-restart.json'),'nope')
    expect(takeWatchdogRestart(dir)).toBeNull()
  })
})

describe('rescueAuthorizedKey',()=>{
  const TS=['100.101.102.103','fd7a:115c:a1e0::1']
  it('pins the key to the rescue command, the iPhone addresses and zsh without startup files',()=>{
    const line=rescueAuthorizedKey('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample+/= iPhone','/Users/me/Library/Application Support/Relais/watchdog/apex-rescue.zsh',TS)
    expect(line).toBe(`from="100.101.102.103,fd7a:115c:a1e0::1",restrict,command="/bin/zsh -f '/Users/me/Library/Application Support/Relais/watchdog/apex-rescue.zsh'" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample+/= apex-rescue`)
  })
  it('refuses a script path the login shell could expand, and missing or odd source addresses',()=>{
    for(const path of ['/a/$(id).zsh','/a/`id`.zsh',"/a/it's.zsh",'/a/"x".zsh','/a/b\\c.zsh','relative.zsh'])expect(()=>rescueAuthorizedKey('ssh-ed25519 AAAA',path,TS)).toThrow()
    for(const from of [[],['*'],['100.64.0.0/10,0.0.0.0/0'],['host.example']])expect(()=>rescueAuthorizedKey('ssh-ed25519 AAAA','/r.zsh',from)).toThrow()
  })
  it('refuses anything that is not a public key',()=>{
    for(const bad of ['','hello','ssh-ed25519 AAAA\nssh-rsa BBBB','command="sh" ssh-ed25519 AAAA','-----BEGIN OPENSSH PRIVATE KEY-----'])expect(()=>rescueAuthorizedKey(bad,'/x.zsh',TS)).toThrow()
  })
})

it('marks an update quit so the watchdog can reopen Apex if the installer does not',()=>{
  const writes:string[]=[]
  const beat=new MainHeartbeat('/hb.json',7,{write:(_path,text)=>{writes.push(text)}},()=>5000)
  beat.start();beat.stop('updating')
  expect(writes.map(text=>JSON.parse(text).state)).toEqual(['running','updating'])
})
