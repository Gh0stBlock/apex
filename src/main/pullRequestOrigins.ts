// Which local conversation created each GitHub pull request. Native transcripts are read append-only,
// from their last indexed offset, and only lines that create a PR (or answer one) are parsed.
import {open,stat} from 'node:fs/promises'
import {join} from 'node:path'
import {PullRequestCreationTracker,transcriptPullRequestCreations} from '../shared/coordination'
import {pullRequestRef} from '../shared/pullRequests'
import type {ItemPatch} from '../shared/types'
import {readJsonFile,writeJsonAtomic,writeJsonAtomicAsync} from './atomicFile'

interface FileState {size:number;mtimeMs:number;offset:number;pending:string[];pendingAt:number}
interface Origin {owner:string;at:number}
interface Deps {dir:string;transcripts:()=>{id:string;path:string}[];changed?:()=>void;now?:()=>number;saveMs?:number}

const NEEDLE=Buffer.from('gh pr create')
const CHUNK=4*1024*1024
const MAX_LINE=32*1024*1024
const PENDING_WINDOW=8*1024*1024
const MAX_ORIGINS=5000
/** Saved at most once per window while transcripts grow, and synchronously on quit. */
export const ORIGINS_SAVE_MS=5*60_000

export class PullRequestOrigins {
  private origins=new Map<string,Origin>()
  private files=new Map<string,FileState>()
  private trackers=new Map<string,PullRequestCreationTracker>()
  private running:Promise<boolean> | null=null
  /** Moves when a pull request gets a creator, which can group conversations. */
  version=0
  private file:string
  private now:()=>number
  private dirty=false
  private saveTimer:ReturnType<typeof setTimeout> | null=null
  private saveWrite:Promise<void>=Promise.resolve()
  private saveWriting=false
  private saveGeneration=0
  constructor(private deps:Deps) {
    this.file=join(deps.dir,'pull-request-origins.json')
    this.now=deps.now ?? Date.now
    const saved=readJsonFile(this.file) as {version?:unknown;origins?:unknown;files?:unknown}|undefined
    if(saved?.version!==1) return
    for(const row of Array.isArray(saved.origins)?saved.origins:[]) {
      const ref=typeof row?.[0]==='string'?pullRequestRef(row[0]):undefined
      if(ref && typeof row[1]==='string' && row[1].length<=256 && Number.isFinite(row[2])) this.origins.set(ref.url.toLowerCase(),{owner:row[1],at:row[2]})
    }
    for(const row of Array.isArray(saved.files)?saved.files:[]) {
      if(typeof row?.[0]!=='string' || ![1,2,3,5].every(index=>Number.isFinite(row[index])) || !Array.isArray(row[4])) continue
      this.files.set(row[0],{size:row[1],mtimeMs:row[2],offset:row[3],pending:row[4].filter((id:unknown):id is string=>typeof id==='string').slice(-32),pendingAt:row[5]})
    }
  }

  /** The conversation (Apex id) or native transcript id that first created this PR. */
  owner(url:string):string|undefined {const ref=pullRequestRef(url);return ref?this.origins.get(ref.url.toLowerCase())?.owner:undefined}

  createdBy(owners:ReadonlySet<string>):string[] {
    return [...this.origins].filter(([,origin])=>owners.has(origin.owner)).map(([url])=>url)
  }

  /** Live events cover both engines, including Codex threads whose rollouts are not scanned. */
  observe(conversationId:string,patches:readonly ItemPatch[]):void {
    let tracker=this.trackers.get(conversationId)
    if(!tracker) {
      tracker=new PullRequestCreationTracker();this.trackers.set(conversationId,tracker)
      while(this.trackers.size>256) this.trackers.delete(this.trackers.keys().next().value!)
    }
    let changed=false
    for(const url of tracker.observe(patches)) changed=this.record(url,conversationId,this.now()) || changed
    if(changed) {this.markDirty();this.deps.changed?.()}
  }
  forget(conversationId:string):void {this.trackers.delete(conversationId)}

  /** Coalesced, sequential and incremental. Resolves true when a new origin was learned. */
  refresh():Promise<boolean> {
    if(!this.running) this.running=this.scan().finally(()=>{this.running=null})
    return this.running
  }

  private record(url:string,owner:string,at:number):boolean {
    const ref=pullRequestRef(url)
    if(!ref) return false
    const key=ref.url.toLowerCase(),known=this.origins.get(key)
    if(known && known.at<=at) return false
    this.origins.set(key,{owner,at});this.version++
    if(this.origins.size>MAX_ORIGINS) {
      const oldest=[...this.origins].sort((a,b)=>a[1].at-b[1].at).slice(0,this.origins.size-MAX_ORIGINS)
      for(const [old] of oldest) this.origins.delete(old)
    }
    return true
  }

  private async scan():Promise<boolean> {
    let changed=false
    let dirty=false
    const present=new Set<string>()
    for(const transcript of this.deps.transcripts()) {
      present.add(transcript.path)
      const before=this.files.get(transcript.path)
      try {changed=await this.scanFile(transcript.path,transcript.id) || changed;dirty ||= this.files.get(transcript.path)!==before}
      catch { /* A transcript being moved or rewritten is retried on the next refresh. */ }
      await new Promise(resolve=>setImmediate(resolve))
    }
    for(const path of this.files.keys()) if(!present.has(path)){this.files.delete(path);dirty=true}
    if(dirty || changed)this.markDirty()
    if(changed) this.deps.changed?.()
    return changed
  }

  private async scanFile(path:string,owner:string):Promise<boolean> {
    const info=await stat(path)
    if(!info.isFile()) return false
    let state=this.files.get(path)
    if(state && state.size===info.size && state.mtimeMs===info.mtimeMs) return false
    // A native transcript only grows. A smaller file was replaced: read it again from the start.
    if(!state || info.size<state.offset) state={size:0,mtimeMs:0,offset:0,pending:[],pendingAt:0}
    const pending=new Set(state.pending)
    let pendingAt=state.pendingAt,position=state.offset,carry=Buffer.alloc(0),changed=false
    const file=await open(path,'r')
    try {
      while(position<info.size) {
        const buffer=Buffer.alloc(Math.min(CHUNK,info.size-position))
        const {bytesRead}=await file.read(buffer,0,buffer.length,position)
        if(!bytesRead) break
        const start=position-carry.length
        position+=bytesRead
        const data=carry.length?Buffer.concat([carry,buffer.subarray(0,bytesRead)]):buffer.subarray(0,bytesRead)
        const end=data.lastIndexOf(10)
        if(end<0) {carry=data.length>MAX_LINE?Buffer.alloc(0):data;continue}
        const complete=data.subarray(0,end+1)
        carry=data.subarray(end+1)
        if(pending.size && start-pendingAt>PENDING_WINDOW) pending.clear()
        if(!pending.size && complete.indexOf(NEEDLE)<0) continue
        for(const line of complete.toString('utf8').split('\n')) {
          if(!line.includes('gh pr create') && ![...pending].some(id=>line.includes(id))) continue
          let entry:unknown
          try {entry=JSON.parse(line)} catch {continue}
          const before=pending.size
          for(const created of transcriptPullRequestCreations(entry,pending)) changed=this.record(created.url,owner,created.at ?? info.mtimeMs) || changed
          if(pending.size>before) pendingAt=start
        }
      }
    } finally {await file.close()}
    this.files.set(path,{size:info.size,mtimeMs:info.mtimeMs,offset:position-carry.length,pending:[...pending].slice(-32),pendingAt})
    return changed
  }

  private payload() {
    return {version:1,origins:[...this.origins].map(([url,origin])=>[url,origin.owner,origin.at]),files:[...this.files].map(([path,state])=>[path,state.size,state.mtimeMs,state.offset,state.pending,state.pendingAt])}
  }

  private markDirty():void {
    this.dirty=true
    if(this.saveTimer) return
    this.saveTimer=setTimeout(()=>{
      this.saveTimer=null
      void this.saveAsync()
    },this.deps.saveMs ?? ORIGINS_SAVE_MS)
    this.saveTimer.unref?.()
  }

  saveAsync():Promise<void> {
    this.saveWrite=this.saveWrite.then(async()=>{
      if(!this.dirty) return
      this.dirty=false
      this.saveWriting=true
      const generation=++this.saveGeneration
      try {
        await writeJsonAtomicAsync(this.file,this.payload(),{shouldCommit:()=>generation===this.saveGeneration})
      } catch {
        this.dirty=true
      } finally {
        this.saveWriting=false
      }
    })
    return this.saveWrite
  }

  /** On quit: save pending offset/origin updates synchronously and cancel any older async write. */
  flush():void {
    if(this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer=null
    }
    if(!this.dirty && !this.saveWriting) return
    this.dirty=false
    ++this.saveGeneration
    this.save()
  }

  private save():void {
    try {
      writeJsonAtomic(this.file,this.payload())
    } catch { /* The index is optional and can be rebuilt. */ }
  }
}
