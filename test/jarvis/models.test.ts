// Speech model install flow with a fake helper: progress, success, checksum failure, cancel, delete.
import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import {mkdirSync,mkdtempSync,existsSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import type {ChildProcessWithoutNullStreams} from 'node:child_process'
import {afterEach,describe,expect,it,vi} from 'vitest'
import {ModelInstaller,modelsPresent,removeModels} from '../../src/main/jarvis/models'

const dirs:string[]=[]
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})})
function fake() {
  const child=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stdin:new PassThrough(),stderr:new PassThrough(),kill:vi.fn()})
  const spawn=vi.fn(()=>child as unknown as ChildProcessWithoutNullStreams)
  return {child,spawn}
}

describe('Jarvis speech model install',()=>{
  it('spawns --install-models into the voice-models folder and relays progress then success',()=>{
    const {child,spawn}=fake()
    const installer=new ModelInstaller(()=>'/apex-voice','/Library/Application Support/Apex/voice-models',spawn)
    const events:unknown[]=[];const exit=vi.fn()
    installer.start(event=>events.push(event),exit)
    expect(spawn.mock.calls[0]).toEqual(expect.arrayContaining(['/apex-voice',['--install-models','/Library/Application Support/Apex/voice-models']]))
    child.stdout.write('{"type":"installProgress","bytes":10,"total":100}\n{"type":"transcript","text":"x"}\n{"type":"installDone","ok":true}\n')
    child.emit('exit',0)
    expect(events).toEqual([{type:'installProgress',bytes:10,total:100},{type:'installDone',ok:true}])
    expect(exit).toHaveBeenCalledWith(true)
    expect(installer.running).toBe(false)
  })
  it('a checksum failure or a crash is a failure',()=>{
    const {child,spawn}=fake()
    const installer=new ModelInstaller(()=>'/apex-voice','/m',spawn)
    const exit=vi.fn()
    installer.start(()=>undefined,exit)
    child.stdout.write('{"type":"installDone","ok":false,"detail":"hash mismatch"}\n')
    child.emit('exit',1)
    expect(exit).toHaveBeenCalledWith(false)
  })
  it('cancel sends SIGTERM (the helper deletes its staging folder)',()=>{
    const {child,spawn}=fake()
    const installer=new ModelInstaller(()=>'/apex-voice','/m',spawn)
    installer.start(()=>undefined,()=>undefined)
    installer.cancel()
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
    expect(installer.running).toBe(false)
  })
  it('the models count as present only when both folders exist; delete removes everything',()=>{
    const dir=mkdtempSync(join(tmpdir(),'apex-voice-models-'));dirs.push(dir)
    expect(modelsPresent(dir)).toBe(false)
    mkdirSync(join(dir,'parakeet-ultra'))
    expect(modelsPresent(dir)).toBe(false)
    mkdirSync(join(dir,'silero-vad'))
    expect(modelsPresent(dir)).toBe(true)
    removeModels(dir)
    expect(existsSync(dir)).toBe(false)
  })
  it('keeps the separate natural voice when speech recognition models are removed',()=>{
    const dir=mkdtempSync(join(tmpdir(),'apex-voice-models-'));dirs.push(dir)
    mkdirSync(join(dir,'parakeet-ultra'));mkdirSync(join(dir,'silero-vad'));mkdirSync(join(dir,'supertonic-3'))
    removeModels(dir)
    expect(modelsPresent(dir)).toBe(false)
    expect(existsSync(join(dir,'supertonic-3'))).toBe(true)
  })
})
