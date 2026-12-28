import {execFile} from 'node:child_process'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {readdir} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,expect,it,vi} from 'vitest'
import {foreignHolders} from '../src/main/liveRegistry'

const state=vi.hoisted(()=>({home:''}))
vi.mock('../src/main/env',()=>({claudeHome:()=>state.home}))
vi.mock('node:child_process',()=>({execFile:vi.fn()}))
vi.mock('node:fs/promises',async importOriginal=>{const fs=await importOriginal<typeof import('node:fs/promises')>();return {...fs,readdir:vi.fn(fs.readdir)}})
const dirs:string[]=[]
let killMock:ReturnType<typeof vi.spyOn>|undefined
afterEach(()=>{killMock?.mockRestore();killMock=undefined;for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});vi.mocked(execFile).mockReset()})
function fixture(){state.home=mkdtempSync(join(tmpdir(),'apex-native-registry-'));dirs.push(state.home);mkdirSync(join(state.home,'sessions'));writeFileSync(join(state.home,'sessions','123.json'),JSON.stringify({sessionId:'foreign'}));killMock=vi.spyOn(process,'kill').mockImplementation(()=>true);vi.mocked(execFile).mockImplementation(((_bin:any,_args:any,_opts:any,done:any)=>{done(null,'123 claude\n456 ps\n');return {}}) as any)}

it('does not turn a failed or unreadable process observation into permission to write a native conversation',async()=>{
  fixture();expect((await foreignHolders(new Set(),0)).has('foreign')).toBe(true)
  vi.mocked(execFile).mockImplementationOnce(((_bin:any,_args:any,_opts:any,done:any)=>{done(Error('ps unavailable'),'');return {}}) as any)
  await expect(foreignHolders(new Set(),0)).rejects.toThrow('vérifier')
  vi.mocked(readdir).mockRejectedValueOnce(Object.assign(Error('Permission denied'),{code:'EACCES'}))
  await expect(foreignHolders(new Set(),0)).rejects.toThrow('sessions natives')
})
it('retries incomplete active metadata without treating a disappeared or own process as foreign',async()=>{
  fixture();writeFileSync(join(state.home,'sessions','123.json'),'{incomplete')
  await expect(foreignHolders(new Set(),0)).rejects.toThrow('session native active')
  expect((await foreignHolders(new Set([123]),0)).size).toBe(0)
  rmSync(join(state.home,'sessions','123.json'))
  expect((await foreignHolders(new Set(),0)).size).toBe(0)
})
it('skips ps when every live session file belongs to Apex, and stays fail-closed on EPERM or foreign processes',async()=>{
  // Cold state: no sessions folder yet.
  state.home=mkdtempSync(join(tmpdir(),'apex-native-registry-'));dirs.push(state.home)
  expect((await foreignHolders(new Set([process.pid]),0)).size).toBe(0)
  expect(execFile).not.toHaveBeenCalled()

  // Own live session + stale dead foreign session (ESRCH): no ps call.
  mkdirSync(join(state.home,'sessions'))
  writeFileSync(join(state.home,'sessions',`${process.pid}.json`),JSON.stringify({sessionId:'own'}))
  writeFileSync(join(state.home,'sessions','999999.json'),JSON.stringify({sessionId:'stale'}))
  const killSpy=vi.spyOn(process,'kill').mockImplementation((pid:number)=>{
    if(pid===999999)throw Object.assign(new Error('ESRCH'),{code:'ESRCH'})
    if(pid===4242)throw Object.assign(new Error('EPERM'),{code:'EPERM'})
    return true
  })
  try{
    expect((await foreignHolders(new Set([process.pid]),0)).size).toBe(0)
    expect(execFile).not.toHaveBeenCalled()

    // Foreign process with EPERM cannot be proven dead: ps runs and detects claude (or refuses when ps fails).
    writeFileSync(join(state.home,'sessions','4242.json'),JSON.stringify({sessionId:'root-claude'}))
    vi.mocked(execFile).mockImplementationOnce(((_bin:any,_args:any,_opts:any,done:any)=>{done(null,'4242 claude\n');return {}}) as any)
    expect((await foreignHolders(new Set([process.pid]),0)).has('root-claude')).toBe(true)
    expect(execFile).toHaveBeenCalledTimes(1)

    vi.mocked(execFile).mockImplementationOnce(((_bin:any,_args:any,_opts:any,done:any)=>{done(new Error('ps failed'),'');return {}}) as any)
    await expect(foreignHolders(new Set([process.pid]),0)).rejects.toThrow('vérifier')

    // Unreadable sessions folder still refuses without trusting empty results.
    vi.mocked(readdir).mockRejectedValueOnce(Object.assign(new Error('EPERM'),{code:'EPERM'}))
    await expect(foreignHolders(new Set([process.pid]),0)).rejects.toThrow('sessions natives')
  }finally{killSpy.mockRestore()}
})
