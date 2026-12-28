import {createHash} from 'node:crypto'
import {chmodSync,mkdirSync,mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {afterEach,describe,expect,it,vi} from 'vitest'
import {LocalUpdates} from '../src/main/updates'
import {newerVersion,updateManifest} from '../src/shared/updates'
import {Store} from '../src/main/store'
import {InterruptedWork} from '../src/main/recovery'
import type {RecoveryContext} from '../src/shared/recovery'

const dirs:string[]=[]
afterEach(()=>{for(const dir of dirs.splice(0)) rmSync(dir,{recursive:true,force:true})})
function setup() {
  const dir=mkdtempSync(join(tmpdir(),'apex-update-'));dirs.push(dir)
  const resources=join(dir,'releases/0.5.6/Apex.app/Contents/Resources')
  mkdirSync(resources,{recursive:true,mode:0o700})
  writeFileSync(join(resources,'app.asar'),'fake packaged code',{mode:0o600})
  const manifest={version:'0.5.6',sha256:createHash('sha256').update('fake packaged code').digest('hex'),notes:['Next release']}
  const publish=()=>writeFileSync(join(dir,'latest.json'),JSON.stringify(manifest),{mode:0o600})
  publish()
  let busy=0
  const quit=vi.fn(),verify=vi.fn(async(_bundle:string,_version:string)=>undefined)
  const deps={dir,currentVersion:'0.5.5',canInstall:true,busy:()=>busy,quit,verify,changed:vi.fn()}
  const updates=new LocalUpdates(deps)
  return {dir,resources,manifest,publish,quit,verify,updates,deps,setBusy:(value:number)=>{busy=value}}
}
describe('Local explicit upgrades without app launches',()=>{
  it('broadcasts native verification phases in order and clears them when quit is cancelled',async()=>{
    const t=setup()
    t.verify.mockImplementation(async()=>{expect(t.updates.view().phase).toBe('signature')})
    await t.updates.install('0.5.6')
    const phases=t.deps.changed.mock.calls.map(([view])=>view.phase).filter(Boolean)
    expect(phases).toEqual(['consent','package','checksum','signature','restart'])
    expect(t.updates.view()).toMatchObject({phase:'restart',installing:true})
    t.updates.cancel();expect(t.updates.view().phase).toBeUndefined()
  })
  it('keeps the actual failed phase visible without completing later verification steps',async()=>{
    const t=setup();writeFileSync(join(t.resources,'app.asar'),'bad checksum')
    await expect(t.updates.install()).rejects.toThrow('a changé')
    expect(t.updates.view()).toMatchObject({phase:'checksum',installing:false,error:expect.stringContaining('a changé')})
    expect(t.quit).not.toHaveBeenCalled();expect(t.verify).not.toHaveBeenCalled()
  })
  it('compares release versions numerically and rejects untrusted manifests/paths',()=>{
    expect(newerVersion('0.5.10','0.5.9')).toBe(true)
    for(const version of ['0.5.5','0.4.9','../../1','0.5.6-beta']) expect(newerVersion(version,'0.5.5')).toBe(false)
    expect(()=>updateManifest({version:'../../1',sha256:'a'.repeat(64),notes:[]})).toThrow()
    expect(()=>updateManifest({version:'0.5.6',sha256:'invalid',notes:[]})).toThrow()
    expect(updateManifest({version:'0.5.6',sha256:'a'.repeat(64),notes:[],bundle:'/arbitrary/app'})).not.toHaveProperty('bundle')
  })
  it('marks a private installation without a local update source, instead of claiming an update check',async()=>{
    const t=setup();rmSync(t.dir,{recursive:true,force:true})
    expect(await t.updates.check()).toMatchObject({channel:false,installing:false});expect((await t.updates.check()).error).toBeUndefined()
    const staged=setup();expect(await staged.updates.check()).toMatchObject({channel:true,availableVersion:'0.5.6'})
  })
  it('shows the actually running version and staged availability without verifying/signing/quitting',async()=>{
    const t=setup()
    expect(await t.updates.check()).toMatchObject({currentVersion:'0.5.5',availableVersion:'0.5.6',installing:false,notes:['Next release']})
    expect(t.verify).not.toHaveBeenCalled();expect(t.quit).not.toHaveBeenCalled()
    t.manifest.version='0.5.5';t.publish()
    expect((await t.updates.check()).availableVersion).toBeUndefined()
  })
  it('only arms an explicit install after identity/checksum verification and coalesces duplicate clicks',async()=>{
    const t=setup()
    await Promise.all([t.updates.install(),t.updates.install()])
    expect(t.verify).toHaveBeenCalledTimes(1)
    expect(t.verify.mock.calls[0][1]).toBe('0.5.6')
    expect(t.quit).toHaveBeenCalledTimes(1)
    expect(t.updates.view().installing).toBe(true)
    t.updates.cancel()
    expect(t.updates.view().installing).toBe(false)
    // A cancelled quit must not leave an installer waiting to act later.
    await expect(t.updates.launchHelper('/nonexistent-script')).resolves.toBeUndefined()
  })
  it('never interrupts busy work, including a task starting during verification',async()=>{
    const t=setup();t.setBusy(1)
    await expect(t.updates.install()).rejects.toThrow('travaillent encore')
    expect(t.verify).not.toHaveBeenCalled();expect(t.quit).not.toHaveBeenCalled()
    t.setBusy(0);t.verify.mockImplementation(async()=>{t.setBusy(1)})
    await expect(t.updates.install()).rejects.toThrow('reporté')
    expect(t.quit).not.toHaveBeenCalled()
  })
  it('accepts one explicit pause/update confirmation for all work, including a new launch during verification',async()=>{
    const t=setup();t.setBusy(3)
    const confirm=vi.fn(async()=>true),updates=new LocalUpdates({...t.deps,confirm})
    t.verify.mockImplementation(async()=>{t.setBusy(4)})
    await updates.install('0.5.6')
    expect(confirm).toHaveBeenCalledExactlyOnceWith('0.5.6',3)
    expect(t.verify).toHaveBeenCalledTimes(1);expect(t.quit).toHaveBeenCalledTimes(1)
    expect(updates.hasPendingInstall()).toBe(true)
    updates.cancel();expect(updates.hasPendingInstall()).toBe(false)
  })
  it('leaves busy conversations untouched when the pause confirmation is cancelled, and permits another attempt',async()=>{
    const t=setup();t.setBusy(2)
    const confirm=vi.fn(async()=>false),updates=new LocalUpdates({...t.deps,confirm})
    await updates.install('0.5.6')
    expect(t.verify).not.toHaveBeenCalled();expect(t.quit).not.toHaveBeenCalled()
    expect(updates.view()).toMatchObject({installing:false});expect(updates.hasPendingInstall()).toBe(false)
    confirm.mockResolvedValue(true);await updates.install('0.5.6')
    expect(t.quit).toHaveBeenCalledTimes(1)
  })
  it.each(['confirmation','verification'] as const)('cannot arm a cancelled update while %s is still in flight',async stage=>{
    const t=setup();let finish!:()=>void
    const wait=new Promise<void>(resolve=>{finish=resolve})
    const confirm=vi.fn(async()=>{if(stage==='confirmation')await wait;return true})
    if(stage==='verification')t.verify.mockImplementation(async()=>{await wait})
    const updates=new LocalUpdates({...t.deps,confirm}),request=updates.install('0.5.6')
    await vi.waitFor(()=>expect(stage==='confirmation'?confirm:t.verify).toHaveBeenCalledTimes(1))
    updates.cancel();finish();await request
    expect(updates.hasPendingInstall()).toBe(false);expect(t.quit).not.toHaveBeenCalled()
    await expect(updates.launchHelper('/nonexistent-script')).resolves.toBeUndefined()
  })
  it('coalesces confirmation across windows and still refuses a different target or damaged package',async()=>{
    const t=setup();t.setBusy(2);let finish!:(allow:boolean)=>void
    const confirm=vi.fn(()=>new Promise<boolean>(resolve=>{finish=resolve})),updates=new LocalUpdates({...t.deps,confirm})
    const first=updates.install('0.5.6'),second=updates.install('0.5.6')
    expect(second).toBe(first)
    await expect(updates.install('0.5.7')).rejects.toThrow('autre mise à jour')
    await vi.waitFor(()=>expect(confirm).toHaveBeenCalledTimes(1))
    writeFileSync(join(t.resources,'app.asar'),'changed after consent')
    finish(true)
    await expect(first).rejects.toThrow('a changé')
    expect(t.quit).not.toHaveBeenCalled();expect(updates.hasPendingInstall()).toBe(false)
  })
  it('persists interrupted Claude/Codex work before global shutdown and offers resume after reopening, without dispatch',async()=>{
    const t=setup(),store=new Store(t.dir)
    const contexts:RecoveryContext[]=[{id:'claude-work',title:'Claude work',accountId:'gmail',provider:'claude',nativeId:'native-claude'},{id:'codex-work',title:'Codex work',accountId:'chatgpt',provider:'codex',nativeId:'native-codex'}]
    let active=contexts
    const send=vi.fn(async()=>{}),deps={store,active:()=>active,context:(id:string)=>contexts.find(context=>context.id===id),unavailable:()=>undefined,send,changed:vi.fn()}
    const recovery=new InterruptedWork(deps)
    t.setBusy(2);t.quit.mockImplementation(()=>{recovery.prepareQuit();active=[]})
    const updates=new LocalUpdates({...t.deps,confirm:async()=>true})
    await updates.install('0.5.6')
    const restored=new Store(t.dir),reopened=new InterruptedWork({...deps,store:restored})
    expect(reopened.view().conversations.map(entry=>entry.id)).toEqual(['claude-work','codex-work'])
    expect(restored.state.recovery?.['claude-work'].accountId).toBe('gmail')
    expect(restored.state.recovery?.['codex-work'].nativeId).toBe('native-codex')
    expect(send).not.toHaveBeenCalled()
    store.flush();restored.flush()
  })
  it('does not install a different version from the one shown on the clicked button',async()=>{
    const t=setup()
    await expect(t.updates.install('0.5.7')).rejects.toThrow('a changé')
    expect(t.verify).not.toHaveBeenCalled()
    expect(t.quit).not.toHaveBeenCalled()
    await t.updates.install('0.5.6')
    expect(t.quit).toHaveBeenCalledTimes(1)
  })
  it('rejects altered code and failed bundle verification before any quit',async()=>{
    const t=setup()
    writeFileSync(join(t.resources,'app.asar'),'changed code')
    await expect(t.updates.install()).rejects.toThrow('a changé')
    expect(t.quit).not.toHaveBeenCalled()
    writeFileSync(join(t.resources,'app.asar'),'fake packaged code')
    t.verify.mockRejectedValue(Error('Wrong bundle identity'))
    await expect(t.updates.install()).rejects.toThrow('Wrong bundle identity')
    expect(t.quit).not.toHaveBeenCalled()
  })
  it('rejects symlinked or writable staged roots and refuses installation from a preview',async()=>{
    const t=setup()
    const preview=new LocalUpdates({...t.deps,canInstall:false})
    await expect(preview.install()).rejects.toThrow('Applications')
    const bundle=join(t.dir,'releases/0.5.6/Apex.app'),elsewhere=join(t.dir,'elsewhere.app')
    mkdirSync(elsewhere);rmSync(bundle,{recursive:true});symlinkSync(elsewhere,bundle)
    await expect(t.updates.install()).rejects.toThrow('non fiable')
    chmodSync(t.dir,0o777)
    expect((await t.updates.check()).error).toContain('non fiable')
    expect(t.quit).not.toHaveBeenCalled()
  })
  it('validates build/release-notes.json against the 12-note and 300-character limits',()=>{
    const raw=JSON.parse(readFileSync(resolve(__dirname,'../build/release-notes.json'),'utf8'))
    expect(Array.isArray(raw)).toBe(true)
    expect(raw.length).toBeGreaterThan(0)
    expect(raw.length).toBeLessThanOrEqual(12)
    for(const note of raw){
      expect(typeof note).toBe('string')
      expect(note.trim().length).toBeGreaterThan(0)
      expect(note.length).toBeLessThanOrEqual(300)
      expect(note).not.toMatch(/[\u0000-\u001f\u007f]/)
    }
    expect(updateManifest({version:'0.5.179',sha256:'a'.repeat(64),notes:raw}).notes).toEqual(raw)
    expect(()=>updateManifest({version:'0.5.179',sha256:'a'.repeat(64),notes:Array.from({length:13},(_,i)=>`Note ${i}`)})).toThrow()
    expect(()=>updateManifest({version:'0.5.179',sha256:'a'.repeat(64),notes:['x'.repeat(301)]})).toThrow()
    expect(()=>updateManifest({version:'0.5.179',sha256:'a'.repeat(64),notes:['bad\nline']})).toThrow()
  })
})
