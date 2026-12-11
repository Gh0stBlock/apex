import {appendFileSync,chmodSync,existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,describe,expect,it,vi} from 'vitest'

// Every path the catalog reads or writes points into a temporary folder: never the real transcripts or data.
const fixture=vi.hoisted(()=>({root:'',writes:0,hold:undefined as Promise<void> | undefined,syncIndexReads:0}))
vi.mock('../src/main/env',async original=>({...await original<typeof import('../src/main/env')>(),dataDir:()=>`${fixture.root}/data`,projectsDir:()=>`${fixture.root}/projects`,desktopSessionsDir:()=>`${fixture.root}/desktop`}))
// The async index write can be held mid-flight, to race it against a save on quit.
vi.mock('node:fs/promises',async original=>{
  const actual=await original<typeof import('node:fs/promises')>()
  return {...actual,writeFile:async(...args:Parameters<typeof actual.writeFile>)=>{fixture.writes++;await fixture.hold;return actual.writeFile(...args)}}
})
// Counts synchronous reads of the index (this file's own helpers never read it that way in the load tests).
vi.mock('node:fs',async original=>{
  const actual=await original<typeof import('node:fs')>()
  return {...actual,readFileSync:((...args:Parameters<typeof actual.readFileSync>)=>{if(String(args[0]).endsWith('transcript-index.json'))fixture.syncIndexReads++;return actual.readFileSync(...args)}) as typeof actual.readFileSync}
})
import {Catalog,INDEX_SAVE_MS} from '../src/main/catalog'
import {catalogRescan} from '../src/main/rescan'
import {Store} from '../src/main/store'

const roots:string[]=[]
afterEach(()=>{vi.useRealTimers();fixture.hold=undefined;fixture.writes=0;fixture.syncIndexReads=0;for(const root of roots.splice(0)){try {chmodSync(join(root,'data'),0o700)} catch { /* none */ } rmSync(root,{recursive:true,force:true})}})

function world() {
  const root=mkdtempSync(join(tmpdir(),'apex-catalog-'));roots.push(root);fixture.root=root
  for(const dir of ['data','projects/-work','desktop'])mkdirSync(join(root,dir),{recursive:true})
  const transcript=join(root,'projects/-work/native-1.jsonl'),index=join(root,'data/transcript-index.json')
  writeFileSync(transcript,JSON.stringify({type:'user',cwd:'/work',message:{content:'First prompt'}})+'\n')
  const store=new Store(join(root,'data'))
  const create=()=>new Catalog({store,accountForUuid:()=>undefined,accountExists:()=>false,defaultAccountId:()=>null,statusOf:()=> 'idle',isHeld:()=>false})
  const grow=(text:string)=>appendFileSync(transcript,JSON.stringify({type:'assistant',message:{content:[{type:'text',text}]}})+'\n')
  const saved=()=>(JSON.parse(readFileSync(index,'utf8')) as {id:string;size:number}[]).find(entry=>entry.id==='native-1')?.size
  const size=()=>readFileSync(transcript).length
  return {root,index,store,create,grow,saved,size}
}

describe('transcript index',()=>{
  it('is saved once per window while transcripts change, not pushed back by each change, and on quit',async()=>{
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})
    const w=world(),catalog=w.create()
    await catalog.scan()
    expect(existsSync(w.index)).toBe(false)
    vi.advanceTimersByTime(INDEX_SAVE_MS-1)
    w.grow('Second');await catalog.scan()
    vi.advanceTimersByTime(1)
    await catalog.saveIndex()
    expect(w.saved()).toBe(w.size())
    expect(vi.getTimerCount()).toBe(0)
    // Nothing changed: no rewrite.
    await catalog.scan();await catalog.saveIndex()
    expect(fixture.writes).toBe(1)
    w.grow('Third');await catalog.scan()
    catalog.flushIndex()
    expect(w.saved()).toBe(w.size())
    expect(vi.getTimerCount()).toBe(0)
    expect(readdirSync(join(w.root,'data')).filter(name=>name.startsWith('transcript-index'))).toEqual(['transcript-index.json'])
    // Next start: the saved index is what a cold catalog lists, before any scan.
    expect(w.create().summaries().map(summary=>summary.id)).toEqual(['native-1'])
  })
  it('lets a save on quit win over an older async write still in flight',async()=>{
    const w=world(),catalog=w.create()
    let release=()=>{};fixture.hold=new Promise(resolve=>{release=resolve})
    await catalog.scan()
    const pending=catalog.saveIndex()
    await vi.waitFor(()=>expect(fixture.writes).toBe(1))
    w.grow('Newer');await catalog.scan()
    catalog.flushIndex()
    release();await pending
    expect(w.saved()).toBe(w.size())
    expect(readdirSync(join(w.root,'data')).filter(name=>name.startsWith('transcript-index'))).toEqual(['transcript-index.json'])
  })
  it('keeps a failed write pending without throwing, and saves it on quit',async()=>{
    const w=world(),catalog=w.create()
    await catalog.scan()
    chmodSync(join(w.root,'data'),0o500)
    await expect(catalog.saveIndex()).resolves.toBeUndefined()
    expect(existsSync(w.index)).toBe(false)
    chmodSync(join(w.root,'data'),0o700)
    // A write that fails after the temporary copy exists leaves no copy behind.
    mkdirSync(join(w.index,'busy'),{recursive:true})
    await expect(catalog.saveIndex()).resolves.toBeUndefined()
    expect(readdirSync(join(w.root,'data')).filter(name=>name.startsWith('transcript-index'))).toEqual(['transcript-index.json'])
    rmSync(w.index,{recursive:true})
    catalog.flushIndex()
    expect(w.saved()).toBe(w.size())
  })
})

describe('transcript index load',()=>{
  it('is read off the startup path, and at once by a reader that comes before it',async()=>{
    const w=world(),first=w.create()
    await first.scan();first.flushIndex()
    fixture.syncIndexReads=0
    const lazy=w.create()
    // The scan waits for the saved index: nothing to reindex.
    expect(await lazy.scan()).toBe(false)
    expect(lazy.summaries().map(summary=>summary.id)).toEqual(['native-1'])
    expect(fixture.syncIndexReads).toBe(0)
    const early=w.create()
    expect(early.summary('native-1')?.hasTranscript).toBe(true)
    expect(fixture.syncIndexReads).toBe(1)
    expect(await early.scan()).toBe(false)
    expect(early.transcriptFiles()).toEqual([{id:'native-1',path:join(w.root,'projects/-work/native-1.jsonl')}])
    expect(fixture.syncIndexReads).toBe(1)
  })
  it('starts empty from a missing or damaged index and rebuilds it at the first scan',async()=>{
    const w=world(),fresh=w.create()
    expect(fresh.summaries()).toEqual([])
    expect(await fresh.scan()).toBe(true)
    writeFileSync(w.index,'{damaged')
    const damaged=w.create()
    expect(await damaged.scan()).toBe(true)
    expect(damaged.summaries().map(summary=>summary.id)).toEqual(['native-1'])
    fresh.flushIndex();damaged.flushIndex()
  })
})

describe('catalog scan',()=>{
  it('reports a change only when a transcript or the official app metadata changed',async()=>{
    const w=world(),catalog=w.create()
    expect(await catalog.scan()).toBe(true)
    expect(await catalog.scan()).toBe(false)
    w.grow('More');expect(await catalog.scan()).toBe(true)
    const meta=join(w.root,'desktop/account/org/local_1.json')
    mkdirSync(join(w.root,'desktop/account/org'),{recursive:true});writeFileSync(meta,JSON.stringify({cliSessionId:'native-1',title:'Desktop title'}))
    expect(await catalog.scan()).toBe(true)
    expect(await catalog.scan()).toBe(false)
    rmSync(meta);expect(await catalog.scan()).toBe(true)
    rmSync(join(w.root,'projects/-work/native-1.jsonl'));expect(await catalog.scan()).toBe(true)
    expect(catalog.summaries()).toEqual([])
    // Unreadable folders change nothing.
    rmSync(join(w.root,'projects'),{recursive:true});rmSync(join(w.root,'desktop'),{recursive:true})
    expect(await catalog.scan()).toBe(false)
    catalog.flushIndex()
  })
})

describe('catalog rescan',()=>{
  it('broadcasts only when a scan or the held set changed, or when asked, and keeps its 8 s spacing',async()=>{
    let now=100_000,results=[false,false],held=false
    const changed=vi.fn(),after=vi.fn(),scans=vi.fn(()=>results.map(value=>Promise.resolve(value)))
    const rescan=catalogRescan({scans,held:async()=>held,changed,after,now:()=>now})
    await rescan()
    expect(scans).toHaveBeenCalledTimes(1);expect(changed).not.toHaveBeenCalled();expect(after).toHaveBeenCalledTimes(1)
    now+=1000;results=[false,true];await rescan()
    expect(scans).toHaveBeenCalledTimes(1)
    await rescan(true)
    expect(changed).toHaveBeenCalledTimes(1)
    now+=8000;await rescan();expect(changed).toHaveBeenCalledTimes(2)
    now+=8000;results=[false,false];held=true;await rescan();expect(changed).toHaveBeenCalledTimes(3)
    now+=8000;held=false;await rescan();expect(changed).toHaveBeenCalledTimes(3)
    expect(after).toHaveBeenCalledTimes(5)
  })
  it('keeps broadcasting while a conversation works, so its last signal and queued count stay fresh',async()=>{
    let now=100_000,busy=false
    const changed=vi.fn()
    const rescan=catalogRescan({scans:()=>[Promise.resolve(false)],held:async()=>false,changed,active:()=>busy,after:()=>undefined,now:()=>now})
    await rescan();expect(changed).not.toHaveBeenCalled()
    now+=8000;busy=true;await rescan();expect(changed).toHaveBeenCalledTimes(1)
    now+=8000;busy=false;await rescan();expect(changed).toHaveBeenCalledTimes(1)
  })
  it('does not broadcast when a scan fails, as before',async()=>{
    const changed=vi.fn()
    const rescan=catalogRescan({scans:()=>[Promise.reject(Error('disk')),Promise.resolve(true)],held:async()=>false,changed,after:()=>undefined})
    await expect(rescan(true)).rejects.toThrow('disk')
    expect(changed).not.toHaveBeenCalled()
  })
})
