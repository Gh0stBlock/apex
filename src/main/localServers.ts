import {lstatSync,readFileSync,writeFileSync,renameSync} from 'node:fs'
import {open,realpath,stat} from 'node:fs/promises'
import {join} from 'node:path'
import {localServerPorts,type LocalServer,type LocalServerSnapshot} from '../shared/localServers'
import {transcriptReferenceTexts} from '../shared/pullRequests'
import {completeLines} from './transcripts'
import {readLocalServerSystem,serverProcessOwner,type LocalServerSystem} from './localServerSystem'

interface Source {cwd:string;title:string;paths:string[];texts:string[]}
interface Known {port:number;pid:number;started:string;command:string;cwd:string;association:'process'|'reference';lastSeenAt:number}
interface Deps {dir:string;source:(id:string)=>Source|undefined;related?:(id:string)=>string[];processOwners?:()=>ReadonlyMap<number,string>;readSystem?:()=>Promise<LocalServerSystem>;now?:()=>number}
const MAX_SESSIONS=512,MAX_SERVERS=8,MAX_GROUP=100,TTL=10_000
const serverCommand=(command:string)=>/^(?:node|nodejs|next-server|npm|pnpm|yarn|bun|deno|python[\d.]*|ruby|php[\d.]*|java|go|uvicorn|gunicorn|http-server|vite|dotnet)(?:\b|$)/i.test(command)

/** Bounded local listener observations, independent of model work. Unknown never becomes stopped on a failed read. */
export class LocalServers {
  private known=new Map<string,Known[]>()
  private files=new Map<string,{stamp:string;ports:number[]}>()
  private fileReads=new Map<string,Promise<number[]>>()
  private observed=new Map<string,number[]>()
  private system?:{at:number;value?:LocalServerSystem}
  private reading?:Promise<{at:number;value?:LocalServerSystem}>
  private now:()=>number
  private file:string
  constructor(private deps:Deps) {
    this.now=deps.now ?? Date.now;this.file=join(deps.dir,'local-server-observations.v1.json')
    try {
      const info=lstatSync(this.file)
      if(!info.isFile() || info.isSymbolicLink() || info.size>1024*1024)return
      const saved=JSON.parse(readFileSync(this.file,'utf8'))
      if(saved?.version!==1 || !Array.isArray(saved.entries))return
      for(const [id,records] of saved.entries.slice(-MAX_SESSIONS)) {
        if(typeof id!=='string' || id.length>256 || !Array.isArray(records))continue
        const valid:Known[]=records.filter((entry:any)=>entry && Number.isInteger(entry.port) && entry.port>0 && entry.port<=65535 && Number.isInteger(entry.pid) && entry.pid>0 && typeof entry.started==='string' && entry.started.length<=64 && typeof entry.command==='string' && entry.command.length<=80 && typeof entry.cwd==='string' && entry.cwd.startsWith('/') && entry.cwd.length<=4096 && ['process','reference'].includes(entry.association) && Number.isFinite(entry.lastSeenAt)).slice(-MAX_SERVERS).map((entry:Known)=>({port:entry.port,pid:entry.pid,started:entry.started,command:entry.command,cwd:entry.cwd,association:entry.association,lastSeenAt:entry.lastSeenAt}))
        if(valid.length)this.known.set(id,valid)
      }
    }catch { /* Absent or malformed diagnostic cache is not a conversation failure. */ }
  }
  private bounded<K,V>(map:Map<K,V>,key:K,value:V):void {map.delete(key);map.set(key,value);while(map.size>MAX_SESSIONS)map.delete(map.keys().next().value!)}
  private persist():void {
    try {const temp=this.file+'.tmp';writeFileSync(temp,JSON.stringify({version:1,entries:[...this.known]}),{mode:0o600});renameSync(temp,this.file)}catch { /* Observation persistence is optional. */ }
  }
  observe(id:string,texts:string[]):void {
    const ports=[...new Set([...(this.observed.get(id) ?? []),...texts.flatMap(localServerPorts)])].slice(-MAX_SERVERS)
    if(ports.length)this.bounded(this.observed,id,ports)
  }
  forget(id:string):void {this.observed.delete(id);if(this.known.delete(id))this.persist()}
  private readSystem():Promise<{at:number;value?:LocalServerSystem}> {
    if(this.reading)return this.reading
    if(this.system && this.now()-this.system.at<TTL)return Promise.resolve(this.system)
    const task=(async()=>{
      const at=this.now()
      try {return this.system={at,value:await (this.deps.readSystem ?? readLocalServerSystem)()}}
      catch {return this.system={at}}
    })().finally(()=>{if(this.reading===task)this.reading=undefined})
    this.reading=task;return task
  }
  private ports(path:string):Promise<number[]> {
    const pending=this.fileReads.get(path);if(pending)return pending
    const task=(async()=>{
      try {
        const info=await stat(path),stamp=`${info.size}:${info.mtimeMs}:${info.ctimeMs}`
        const cached=this.files.get(path);if(cached?.stamp===stamp)return cached.ports
        if(!info.isFile())return []
        const file=await open(path,'r'),ports:number[]=[]
        try {
          const length=Math.min(info.size,256*1024),start=info.size-length,buffer=Buffer.alloc(length)
          const {bytesRead}=await file.read(buffer,0,length,start)
          for(const line of completeLines(buffer.subarray(0,bytesRead).toString('utf8'),start===0,true)) {
            try {ports.push(...transcriptReferenceTexts(JSON.parse(line)).flatMap(localServerPorts))}catch { /* Incomplete native writes are ignored. */ }
          }
        }finally{await file.close()}
        const unique=[...new Set(ports)].slice(-MAX_SERVERS);this.bounded(this.files,path,{stamp,ports:unique});return unique
      }catch{return this.files.get(path)?.ports ?? []}
    })().finally(()=>{if(this.fileReads.get(path)===task)this.fileReads.delete(path)})
    this.fileReads.set(path,task);return task
  }
  private ids(id:string):string[] {return [...new Set([id,...(this.deps.related?.(id) ?? [])])]}
  async get(id:string):Promise<LocalServerSnapshot> {
    if(!this.deps.source(id))throw Error('Conversation introuvable')
    const ids=this.ids(id),sources=new Map<string,{source:Source;ports:number[];cwd:string}>()
    const initialOwners=this.deps.processOwners?.() ?? new Map<number,string>()
    const ownedMembers=new Set(initialOwners.values())
    let needsSystem=false
    // Sequential source reads bound IO for folded groups; skip OS polling completely when idle with 0 known servers/ports.
    for(const member of ids.slice(0,MAX_GROUP)) {
      const source=this.deps.source(member);if(!source)continue
      const filePorts:number[]=[]
      for(const path of [...new Set(source.paths)].slice(-6))filePorts.push(...await this.ports(path))
      const ports=[...new Set([...source.texts.flatMap(localServerPorts),...filePorts,...(this.observed.get(member) ?? [])])].slice(-MAX_SERVERS)
      let cwd=''
      if(ports.length) {
        try{cwd=await realpath(source.cwd)}catch { /* Missing workspace cannot establish a new reference association. */ }
      }
      sources.set(member,{source,cwd,ports})
      if((this.known.get(member)?.length ?? 0)>0 || ports.length>0 || ownedMembers.has(member)) needsSystem=true
    }
    if(!needsSystem) {
      return {servers:[],checkedAt:this.now(),unavailable:false,truncated:ids.length>MAX_GROUP}
    }
    const system=await this.readSystem()
    if(!this.deps.source(id))throw Error('Conversation introuvable')
    const allowed=new Set(this.ids(id)),owners=this.deps.processOwners?.() ?? new Map<number,string>()
    const result=new Map<string,LocalServer>();let changed=false
    for(const [member,context] of sources) {
      const current=this.deps.source(member);if(!allowed.has(member) || !current || current.cwd!==context.source.cwd)continue
      const previous=this.known.get(member) ?? [],byPort=new Map(previous.map(entry=>[entry.port,entry]))
      if(system.value)for(const listener of system.value.listeners) {
        const process=system.value.processes.get(listener.pid)
        if(!process || !serverCommand(process.command) || !listener.cwd)continue
        const old=byPort.get(listener.port),owner=serverProcessOwner(listener.pid,system.value.processes,owners)
        // Exact cwd plus a concrete loopback reference establishes relevance, never launch ownership.
        const remembered=old?.pid===listener.pid && old.started===process.started
        const launched=owner===member
        const referenced=context.ports.includes(listener.port) && context.cwd===listener.cwd
        if(!remembered && !launched && !referenced)continue
        byPort.set(listener.port,{port:listener.port,pid:listener.pid,started:process.started,command:process.command,cwd:listener.cwd,association:launched?'process':remembered?old!.association:'reference',lastSeenAt:system.at})
      }
      const records=[...byPort.values()].sort((a,b)=>a.lastSeenAt-b.lastSeenAt).slice(-MAX_SERVERS)
      if(JSON.stringify(previous)!==JSON.stringify(records)){this.bounded(this.known,member,records);changed=true}
      for(const record of records) {
        const process=system.value?.processes.get(record.pid)
        const listener=system.value?.listeners.find(listener=>listener.pid===record.pid && listener.port===record.port)
        const listening=listener && process?.started===record.started && !!listener.cwd
        const incomplete=listener && (!process || (process.started===record.started && !listener.cwd))
        const state=!system.value || incomplete?'unknown':listening?'listening':'stopped'
        const key=`${record.pid}:${record.started}:${record.port}`,known=result.get(key)
        const conversation={id:member,title:current.title.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,' ').slice(0,160),association:record.association}
        if(known)known.conversations.push(conversation)
        else result.set(key,{port:record.port,pid:record.pid,command:record.command,state,conversations:[conversation],lastSeenAt:record.lastSeenAt})
      }
    }
    if(changed)this.persist()
    return {servers:[...result.values()].sort((a,b)=>Number(b.state==='listening')-Number(a.state==='listening') || b.lastSeenAt-a.lastSeenAt).slice(0,24),checkedAt:system.at,unavailable:!system.value,truncated:ids.length>MAX_GROUP || result.size>24}
  }
}
