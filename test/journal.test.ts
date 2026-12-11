import {appendFileSync,chmodSync,existsSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'

// Counts the filesystem calls the journal makes, to prove what no longer touches the disk.
const counts=vi.hoisted(()=>({} as Record<string,number>))
vi.mock('node:fs',async original=>{
  const actual=await original<typeof import('node:fs')>()
  const counted=<K extends 'existsSync'|'openSync'|'closeSync'|'mkdirSync'|'readFileSync'>(name:K)=>((...args:unknown[])=>{counts[name]=(counts[name] ?? 0)+1;return (actual[name] as (...values:unknown[])=>unknown)(...args)}) as typeof actual[K]
  return {...actual,existsSync:counted('existsSync'),openSync:counted('openSync'),closeSync:counted('closeSync'),mkdirSync:counted('mkdirSync'),readFileSync:counted('readFileSync')}
})
import {ConversationJournal} from '../src/main/journal'
import type {ItemPatch} from '../src/shared/types'

const roots:string[]=[]
beforeEach(()=>{for(const key of Object.keys(counts))delete counts[key]})
afterEach(()=>{for(const root of roots.splice(0)){try {chmodSync(join(root,'journal'),0o700)} catch { /* none */ } rmSync(root,{recursive:true,force:true})}})
const folder=()=>{const root=mkdtempSync(join(tmpdir(),'apex-journal-'));roots.push(root);return join(root,'journal')}
const text=(id:string,value:string):ItemPatch=>({id,kind:'text',text:value} as ItemPatch)
const texts=(journal:ConversationJournal,id:string)=>journal.read(id).map(item=>(item as {text?:string}).text)

describe('conversation journal',()=>{
  it('answers has() from memory after the first check, and writes each batch through one open descriptor',()=>{
    const dir=folder(),journal=new ConversationJournal(dir)
    expect(journal.has('a')).toBe(false)
    expect(journal.has('a')).toBe(false)
    expect(counts.existsSync).toBe(1)
    for(let i=0;i<5;i++)journal.append('a',[text(`t${i}`,`Batch ${i}`)])
    expect(journal.has('a')).toBe(true)
    expect(counts).toMatchObject({existsSync:1,openSync:1,mkdirSync:1})
    // On disk before append returned (a crash right after loses nothing): a fresh instance reads every batch.
    expect(readFileSync(journal.referencePath('a'),'utf8').trim().split('\n')).toHaveLength(5)
    expect(texts(new ConversationJournal(dir),'a')).toEqual(['Batch 0','Batch 1','Batch 2','Batch 3','Batch 4'])
  })
  it('appends to a timeline not in memory without loading it, and the next read sees the batch',()=>{
    const dir=folder()
    new ConversationJournal(dir).append('a',[text('one','One')])
    const journal=new ConversationJournal(dir)
    journal.append('a',[text('two','Two'),text('one','One, edited')])
    expect(counts.readFileSync ?? 0).toBe(0)
    expect(texts(journal,'a')).toEqual(['One, edited','Two'])
    journal.append('a',[text('three','Three')])
    expect(texts(journal,'a')).toEqual(['One, edited','Two','Three'])
    expect(counts.readFileSync).toBe(1)
  })
  it('keeps a bounded cache that never evicts a live timeline, and rereads an evicted one from disk',()=>{
    const dir=folder(),live=new Set(['a']),journal=new ConversationJournal(dir,{cache:2,live:id=>{if(id==='broken')throw Error('not ready');return live.has(id)}})
    for(const id of ['a','b','c','d','broken'])journal.append(id,[text(id,id.toUpperCase())])
    for(const id of ['a','broken','b','c','d'])journal.read(id)
    const reads=counts.readFileSync
    expect(texts(journal,'a')).toEqual(['A'])
    expect(texts(journal,'broken')).toEqual(['BROKEN'])
    expect(texts(journal,'d')).toEqual(['D'])
    expect(counts.readFileSync).toBe(reads)
    expect(texts(journal,'b')).toEqual(['B'])
    expect(counts.readFileSync).toBe(reads+1)
    // A live timeline that stops being live becomes evictable.
    live.clear();journal.read('c');journal.read('d')
    expect(texts(journal,'a')).toEqual(['A'])
    expect(counts.readFileSync).toBeGreaterThan(reads+1)
  })
  it('keeps at most eight descriptors open and reopens a closed one on its next write',()=>{
    const dir=folder(),journal=new ConversationJournal(dir)
    for(let i=0;i<10;i++)journal.append(`c${i}`,[text('x','X')])
    expect(counts).toMatchObject({openSync:10,closeSync:2})
    journal.append('c0',[text('y','Y')])
    expect(counts.openSync).toBe(11)
    expect(texts(new ConversationJournal(dir),'c0')).toEqual(['X','Y'])
  })
  it('starts on a new line after a torn last write, so the next batch stays readable',()=>{
    const dir=folder()
    const first=new ConversationJournal(dir);first.append('a',[text('one','One')])
    appendFileSync(first.referencePath('a'),'[{"id":"torn","kind":"te')
    const journal=new ConversationJournal(dir)
    journal.append('a',[text('two','Two')])
    expect(texts(new ConversationJournal(dir),'a')).toEqual(['One','Two'])
  })
  it('removes the file and its descriptor; a later append starts a new timeline',()=>{
    const dir=folder(),journal=new ConversationJournal(dir)
    journal.append('a',[text('one','One')]);journal.read('a')
    journal.remove('a')
    expect(journal.has('a')).toBe(false);expect(readdirSync(dir)).toEqual([])
    expect(()=>journal.remove('a')).not.toThrow()
    journal.append('a',[text('two','Two')])
    expect(texts(new ConversationJournal(dir),'a')).toEqual(['Two'])
  })
  it('reports a failed write without recording it, and writes again once the disk accepts it',()=>{
    const dir=folder(),journal=new ConversationJournal(dir)
    journal.append('a',[text('one','One')]);journal.read('a')
    rmSync(dir,{recursive:true});writeFileSync(dir,'not a folder')
    expect(()=>journal.append('b',[text('two','Two')])).toThrow()
    expect(journal.has('b')).toBe(false)
    rmSync(dir)
    journal.append('b',[text('two','Two')])
    expect(texts(new ConversationJournal(dir),'b')).toEqual(['Two'])
    // An unreadable file is reported as before, not taken for an empty timeline.
    chmodSync(journal.referencePath('b'),0o000)
    expect(()=>new ConversationJournal(dir).read('b')).toThrow()
    chmodSync(journal.referencePath('b'),0o600)
  })
  it('reads a timeline without a synchronous full read: cold, shared, appended meanwhile, then removed',async()=>{
    const dir=folder(),journal=new ConversationJournal(dir)
    // Cold: nothing ever written for this conversation.
    expect(await journal.readAsync('none')).toEqual([])
    expect(existsSync(dir)).toBe(false)
    for(let i=0;i<50;i++)new ConversationJournal(dir).append('a',[text(`t${i}`,`Batch ${i}`),{id:`t${Math.max(0,i-1)}`,text:`Edited ${i}`} as ItemPatch])
    const reader=new ConversationJournal(dir)
    counts.readFileSync=0
    const first=reader.readAsync('a'),second=reader.readAsync('a')
    // Written after the read started: applied once, after what the file held.
    reader.append('a',[text('late','Late')])
    const [items,same]=await Promise.all([first,second])
    expect(items).toBe(same)
    expect(counts.readFileSync).toBe(0)
    expect(items.map(item=>(item as {text?:string}).text)).toEqual(texts(new ConversationJournal(dir),'a'))
    expect(items.filter(item=>item.id==='late')).toHaveLength(1)
    expect(await reader.readAsync('a')).toBe(items)
    const removing=new ConversationJournal(dir),pending=removing.readAsync('a')
    removing.remove('a')
    expect(await pending).toEqual([])
  })
})
