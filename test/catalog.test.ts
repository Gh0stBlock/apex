import {appendFileSync,chmodSync,existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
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
  it('writes transcript-index.json atomically without following a planted .tmp symlink',async()=>{
    const w=world(),catalog=w.create(),canary=join(w.root,'canary.txt')
    writeFileSync(canary,'untouched')
    symlinkSync(canary,`${w.index}.tmp`)
    await catalog.scan()
    await catalog.saveIndex()
    expect(readFileSync(canary,'utf8')).toBe('untouched')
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
  it('parses the index only once at launch even when read synchronously before the async read finishes',async()=>{
    const w=world(),first=w.create()
    await first.scan();first.flushIndex()
    const parseSpy=vi.spyOn(JSON,'parse')
    const early=w.create()
    expect(early.transcriptFiles()).toHaveLength(1)
    // Wait for the background readFile promise launched in constructor to settle.
    await early.scan()
    const indexParses=parseSpy.mock.calls.filter(([text])=>typeof text==='string' && text.includes('native-1'))
    parseSpy.mockRestore()
    expect(indexParses).toHaveLength(1)
  })
  it('stores searchText in transcript-search.json loaded lazily on first use, migrates legacy inline files, and omits searchText from transcript-index.json',async()=>{
    const w=world(),searchFile=join(w.root,'data/transcript-search.json')
    // Cold state: nothing saved yet.
    const cold=w.create()
    expect(cold.searchText('native-1')).toBe('')
    await cold.scan()
    cold.flushIndex()
    const savedIndex=JSON.parse(readFileSync(w.index,'utf8')) as Record<string,unknown>[]
    expect(savedIndex).toHaveLength(1)
    expect(savedIndex[0]).not.toHaveProperty('searchText')
    expect(existsSync(searchFile)).toBe(true)
    expect(JSON.parse(readFileSync(searchFile,'utf8'))['native-1']).toContain('First prompt')

    // Reload: launch does NOT read transcript-search.json until searchText() is called.
    const parseSpy=vi.spyOn(JSON,'parse')
    const reloaded=w.create()
    expect(await reloaded.scan()).toBe(false)
    expect(reloaded.summaries().map(s=>s.id)).toEqual(['native-1'])
    expect(parseSpy.mock.calls.some(([text])=>typeof text==='string' && text.includes('First prompt') && text.startsWith('{'))).toBe(false)
    expect(reloaded.searchText('native-1')).toContain('First prompt')
    expect(parseSpy.mock.calls.filter(([text])=>typeof text==='string' && text.includes('First prompt') && text.startsWith('{'))).toHaveLength(1)
    // Second searchText() call uses the in-memory cache.
    expect(reloaded.searchText('native-1')).toContain('First prompt')
    expect(parseSpy.mock.calls.filter(([text])=>typeof text==='string' && text.includes('First prompt') && text.startsWith('{'))).toHaveLength(1)
    parseSpy.mockRestore()

    // Legacy 0.5.178 index with inline searchText and no transcript-search.json is migrated on load.
    rmSync(searchFile)
    const legacy=[{...savedIndex[0],searchText:'Legacy inline text'}]
    writeFileSync(w.index,JSON.stringify(legacy))
    const migrated=w.create()
    expect(migrated.searchText('native-1')).toBe('Legacy inline text')
    expect(await migrated.scan()).toBe(false)
    await migrated.saveIndex()
    const afterIndex=JSON.parse(readFileSync(w.index,'utf8')) as Record<string,unknown>[]
    expect(afterIndex[0]).not.toHaveProperty('searchText')
    expect(JSON.parse(readFileSync(searchFile,'utf8'))['native-1']).toBe('Legacy inline text')

    // Missing transcript-search.json beside new metadata-only index does not crash and rebuilds on scan.
    rmSync(searchFile)
    const missingSearch=w.create()
    expect(missingSearch.searchText('native-1')).toBe('')
    expect(await missingSearch.scan()).toBe(true)
    expect(missingSearch.searchText('native-1')).toContain('First prompt')
    missingSearch.flushIndex()
    expect(existsSync(searchFile)).toBe(true)

    // Changing one transcript reuses cached JSON for untouched entries instead of stringifying the whole array.
    const secondTranscript=join(w.root,'projects/-work/native-2.jsonl')
    writeFileSync(secondTranscript,JSON.stringify({type:'user',cwd:'/work',message:{content:'Second convo'}})+'\n')
    await missingSearch.scan();missingSearch.flushIndex()
    w.grow('Delta')
    await missingSearch.scan()
    const stringifySpy=vi.spyOn(JSON,'stringify')
    await missingSearch.saveIndex()
    const stringifiedValues=stringifySpy.mock.calls.map(([value])=>value)
    stringifySpy.mockRestore()
    expect(stringifiedValues.some(value=>Array.isArray(value))).toBe(false)
    expect(stringifiedValues.filter(value=>!!value && typeof value==='object' && (value as {id?:string}).id==='native-2')).toHaveLength(0)
    expect(stringifiedValues.filter(value=>!!value && typeof value==='object' && (value as {id?:string}).id==='native-1')).toHaveLength(1)
  })
  it('re-reads new and updated transcripts after a crash between a 5-minute index save and an hourly search save',async()=>{
    const w=world(),first=w.create()
    await first.scan();first.flushIndex()
    // Simulate steady state: transcript-search.json exists on disk, then a brand-new transcript arrives and an existing one grows.
    const secondTranscript=join(w.root,'projects/-work/native-2.jsonl')
    writeFileSync(secondTranscript,JSON.stringify({type:'user',cwd:'/work',message:{content:'Brand new search needle'}})+'\n')
    w.grow('Updated search needle')
    await first.scan()
    // 5-minute index save runs, WITHOUT saving transcript-search.json (no flushIndex: simulated crash).
    await first.saveIndex()
    const afterCrash=w.create()
    expect(await afterCrash.scan()).toBe(true)
    expect(afterCrash.searchText('native-2')).toContain('Brand new search needle')
    expect(afterCrash.searchText('native-1')).toContain('Updated search needle')
    // Clean quit writes transcript-search.json and clears searchPending, so the next start does zero re-reads.
    afterCrash.flushIndex()
    const cleanRestart=w.create()
    expect(await cleanRestart.scan()).toBe(false)
    expect(cleanRestart.searchText('native-2')).toContain('Brand new search needle')
    expect(cleanRestart.searchText('native-1')).toContain('Updated search needle')
  })
  it('lets go of the text of a removed transcript, even when Apex stopped between the two saves',async()=>{
    const w=world(),file=join(w.root,'projects/-work/native-2.jsonl'),saved=()=>readFileSync(join(w.root,'data/transcript-search.json'),'utf8')
    writeFileSync(file,JSON.stringify({type:'user',cwd:'/work',message:{content:'Removed needle'}})+'\n')
    const first=w.create()
    await first.scan();first.flushIndex()
    expect(saved()).toContain('Removed needle')
    rmSync(file)
    await first.scan()
    // The index is saved without it, then Apex stops before the hourly save of the search text.
    await first.saveIndex()
    const next=w.create()
    await next.scan()
    expect(next.searchText('native-2')).toBe('')
    expect(next.searchText('native-1')).toContain('First prompt')
    next.flushIndex()
    expect(saved()).not.toContain('Removed needle');expect(saved()).toContain('First prompt')
  })
  it('reads again every transcript a damaged search file no longer holds, never saving over them for good',async()=>{
    const w=world(),searchFile=join(w.root,'data/transcript-search.json')
    const add=(id:string,content:string)=>writeFileSync(join(w.root,`projects/-work/${id}.jsonl`),JSON.stringify({type:'user',cwd:'/work',message:{content}})+'\n')
    add('native-2','Second needle')
    const first=w.create()
    await first.scan();first.flushIndex()
    writeFileSync(searchFile,'{"native-1":"Fir')
    add('native-3','Third needle')
    const damaged=w.create()
    await damaged.scan();damaged.flushIndex()
    const next=w.create()
    expect(await next.scan()).toBe(true)
    expect(next.searchText('native-1')).toContain('First prompt')
    expect(next.searchText('native-2')).toContain('Second needle')
    expect(next.searchText('native-3')).toContain('Third needle')
    next.flushIndex()
    expect(await w.create().scan()).toBe(false)
  })
  it('keeps an hourly save due for a text read while the previous one was being written',async()=>{
    const w=world(),searchFile=join(w.root,'data/transcript-search.json'),hour=60*60_000+1000
    const catalog=w.create(),inner=catalog as any
    let now=Date.now()
    const clock=vi.spyOn(Date,'now').mockImplementation(()=>now)
    try{
      await catalog.scan()
      now+=hour
      const saving=catalog.saveIndex()
      while(!inner.searchWriting)await Promise.resolve()
      // What a scan does with a transcript it reads.
      inner.pendingSearch.set('native-1','Late needle');inner.unsavedSearch.set('native-1',++inner.searchSeq);inner.markSearchDirty()
      await saving
      await catalog.saveIndex()
      now+=hour
      await catalog.saveIndex()
      expect(readFileSync(searchFile,'utf8')).toContain('Late needle')
    }finally{clock.mockRestore();catalog.flushIndex()}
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
  it('reads at start whatever the spacing, once a refresh begun before the accounts were known is over, without a list reset',async()=>{
    let known=false,finish!:()=>void
    const reset=vi.fn(),seen:boolean[]=[],slow=new Promise<void>(resolve=>{finish=resolve})
    const scans=vi.fn(()=>{seen.push(known);return [seen.length===1?slow.then(()=>false):Promise.resolve(true)]})
    const rescan=catalogRescan({scans,held:async()=>false,reset,changed:vi.fn(),after:()=>undefined,now:()=>100_000})
    const focus=rescan()
    known=true
    const start=rescan('start')
    await Promise.resolve();expect(seen).toEqual([false])
    finish();await Promise.all([focus,start])
    expect(seen).toEqual([false,true]);expect(reset).not.toHaveBeenCalled()
  })
  it('resets the summary list only on manual forced refresh, never on periodic or debounced scans',async()=>{
    let now=100_000
    const reset=vi.fn(),changed=vi.fn(),scans=vi.fn(()=>[Promise.resolve(false)])
    const rescan=catalogRescan({scans,held:async()=>false,reset,changed,after:()=>undefined,now:()=>now})
    await rescan(false)
    now+=1000;await rescan(false)
    now+=10_000;await rescan(false)
    expect(reset).not.toHaveBeenCalled()
    expect(changed).not.toHaveBeenCalled()
    await rescan(true)
    expect(reset).toHaveBeenCalledTimes(1)
    expect(changed).toHaveBeenCalledTimes(1)
  })
})
