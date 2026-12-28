import {createHash,randomUUID} from 'node:crypto'
import {chmodSync,lstatSync,mkdirSync,readFileSync,rmSync,statSync} from 'node:fs'
import {connect,createServer,type Server,type Socket} from 'node:net'
import {cpus} from 'node:os'
import {basename,dirname,join} from 'node:path'
import type {LoadFinished,LoadHeat,LoadJob,LoadPlace,LoadReason,LoadSettings,LoadView} from '../../shared/loadManager'
import {LOAD_FINISHED_KEPT,emptyLoadView,loadMargin} from '../../shared/loadManager'
import {readJsonFile,writeJsonAtomic} from '../atomicFile'
import {admit,type MacReading,type QueueJob} from './admission'
import type {Connector,ConnectorInfo} from './connector'
import {LOAD_COMMAND_KINDS,loadCommand,loadLimit,otherRepository,outsideProject,secretArgument,secretVariables} from './kinds'
import {ancestor,shareUse,usedBetween,type Busy,type LoadProcess} from './macReading'
import {ownLimit} from './ownLimit'
import {projectAllowed,type LoadProject} from './project'
import {REQUEST_LIMIT,loadRequest,type LoadRequest} from './wire'
import {loadSocket} from './wrappers'

/** What the main process knows and this one cannot read. */
export interface DispatcherState {
  settings:LoadSettings
  /** Engine process to conversation, empty when it serves several. */
  owners:[number,string][]
  heat:LoadHeat
  /** Conversations answering now: with none and no command, the Mac is read less often. */
  active:number
}
export interface DispatcherReadings {
  processes():Promise<Map<number,LoadProcess>|null>
  memory():Promise<Pick<MacReading,'memory'|'freeMemory'>>
  disk():Promise<number|null>
  cores(now:number):Busy|null
  project(cwd:string):Promise<LoadProject|null>
  /** Top folder of the worktree, null outside a repository. */
  root(cwd:string):Promise<string|null>
  alive(pid:number):boolean
  /** Asks a process to stop. */
  stop(pid:number):void
}
export interface DispatcherOptions {
  dir:string
  readings:DispatcherReadings
  /** The connector of the settings, null when there is none. */
  connector(program:string):Connector
  /** Names of variables the user's own shell always sets: they say nothing about one command. */
  usual?:ReadonlySet<string>
  view(view:LoadView):void
  cores?:number
  now?:()=>number
  /** Tests shorten the second. */
  tick?:number
  /** Time before the first decision. */
  settle?:number
}
interface Client {socket:Socket;text:string;bytes:number;asked:boolean}
interface Job extends QueueJob {
  tool:string
  args:string[]
  names:string[]
  pid:number
  started?:string
  /** Engine process it belongs to: a waiting command goes when it goes. */
  owner?:number
  ownerStarted?:string
  conversationId?:string
  project:string
  folder?:string
  /** Where it was started. Never shown nor written: only the main process asks for it. */
  cwd?:string
  key:string
  secret:boolean
  outside:boolean
  /** A machine said it can never take this folder. */
  refused?:boolean
  known:LoadProject|null
  client?:Client
  again?:boolean
  reason?:LoadReason
  ahead?:number
  cause?:string
  told?:string
  idleSince?:number
  /** Processor seconds since the start, and what they were at each half minute. */
  work:number
  marks:{at:number;work:number}[]
}
interface Kept {id:string;pid:number;started?:string;engine?:{pid:number;started:string};kind:Job['kind'];place:LoadPlace;places:number;project:string;folder?:string;conversationId?:string;askedAt:number;startedAt:number;twice:boolean;again?:boolean}

const SECOND=1000,MINUTE=60_000
const PROCESSES_EVERY=5*SECOND,MEMORY_EVERY=5*SECOND,DISK_EVERY=MINUTE,INFO_EVERY=10*SECOND,INFO_IDLE=MINUTE,FIRST_INFO=10*SECOND,HEARTBEAT=10*SECOND
/** The first reading takes one second, and the wrappers of an earlier queue come back within one. */
const SETTLE=2*SECOND
const POSITION_KEPT=15*MINUTE,PROJECT_KEPT=5*SECOND,FADE=10*SECOND,AVOID=5*MINUTE
/** Threads a wrapper gives its command when no queue answers. */
const ALONE_PLACES=2
const IDLE_AFTER=5*MINUTE,IDLE_WORK=5
const WAIT_TEXT:Record<LoadReason,string>={
  'mac-busy':'this Mac is busy','mac-taken':'other programs are using this Mac',memory:'this Mac is short of memory',heat:'this Mac is too hot',disk:'the disk is almost full',
  'behind-others':'older commands go first','machines-full':'every machine is full','project-not-allowed':'this Mac is busy','kind-stays-here':'this Mac is busy','has-secret':'this Mac is busy','started-in-margin':'this Mac is busy'
}
export const signalStop=(pid:number):void=>{try{process.kill(pid,'SIGTERM')}catch{/* Already gone. */}}
export const signalAlive=(pid:number):boolean=>{try{process.kill(pid,0);return true}catch(error){return (error as NodeJS.ErrnoException).code==='EPERM'}}

/** Arguments the queue adds, always in one block, as `position argument`, so the wrapper never receives its own arguments back. */
function added(before:readonly string[],after:readonly string[]):string[] {
  let at=0
  while(at<before.length && before[at]===after[at])at++
  return after.slice(at,at+after.length-before.length).map((value,i)=>`${at+i} ${value}`)
}
/**
 * The queue. It answers the wrappers on a private socket, reads the Mac and the machines, and applies `admit`.
 * It never starts a command: a wrapper told to go becomes the command, so a crash here stops nothing. It stops only
 * what an Apex that died left running for an engine that died too.
 */
export class Dispatcher {
  private jobs=new Map<string,Job>()
  private finished:LoadFinished[]=[]
  private usual:Record<string,string>={}
  private state:DispatcherState={settings:{},owners:[],heat:'unknown',active:0}
  private server:Server|null=null
  private inode=0
  /** Another Apex owns the queue: this one shows what it says. */
  private observed:Socket|null=null
  private observedView:LoadView|null=null
  private clients=new Set<Client>()
  private watchers=new Set<Socket>()
  private timer?:ReturnType<typeof setTimeout>
  private stopped=false
  private owning=false
  private busy:Busy|null=null
  private busyAt:number|null=null
  private memory:Pick<MacReading,'memory'|'freeMemory'>={memory:'unknown',freeMemory:null}
  private disk:number|null=null
  private processes:{at:number;list:Map<number,LoadProcess>}|null=null
  private reading:Promise<Map<number,LoadProcess>|null>|null=null
  private outside:LoadView['outside']=[]
  private ended:{at:number;used:number}[]=[]
  private info:{at:number;value:ConnectorInfo}|null=null
  private infoError?:string
  private infoAt=0
  private asking:number|null=null
  private program?:string
  private connector:Connector|null=null
  private positions=new Map<string,{askedAt:number;until:number}>()
  private projects=new Map<string,{at:number;value:Promise<[LoadProject|null,string|null]>}>()
  private last={processes:0,memory:0,disk:0,heartbeat:0,view:0,socket:0}
  private shown=''
  private deciding=false
  private settled=false
  /** Last position given: two requests of the same millisecond keep their order. */
  private turn=0
  private readonly cores:number
  private readonly now:()=>number
  private readonly socket:string
  private readonly file:string

  constructor(private options:DispatcherOptions) {
    this.cores=options.cores ?? Math.max(1,cpus().length);this.now=options.now ?? Date.now
    this.socket=loadSocket(options.dir);this.file=join(options.dir,'running.json')
  }
  folder(job:string):string|null {return this.jobs.get(job)?.cwd ?? null}
  get listening():boolean {return !!this.observed || !!this.server?.listening}

  async start(state:DispatcherState):Promise<void> {
    mkdirSync(this.options.dir,{recursive:true,mode:0o700})
    this.set(state)
    await this.own()
    this.loop()
  }
  set(state:DispatcherState):void {
    this.state=state
    const program=state.settings.connector
    if(program!==this.program) {
      this.program=program;this.info=null;this.infoError=undefined;this.asking=null;this.infoAt=0
      this.connector=program?this.options.connector(program):null
    }
    if([...this.jobs.values()].some(job=>job.owner===undefined))void this.list()
    this.decide()
  }
  stop():void {
    this.stopped=true
    clearTimeout(this.timer)
    this.observed?.destroy()
    for(const socket of [...this.watchers,...[...this.clients].map(client=>client.socket)])socket.destroy()
    if(this.server) {
      // Only our own socket: a newer Apex may already listen on the same path.
      try{if(statSync(this.socket).ino===this.inode)rmSync(this.socket,{force:true})}catch{/* Already gone. */}
      this.server.close()
    }
  }

  // Ownership of the socket

  private async own():Promise<void> {
    if(this.owning)return
    this.owning=true
    try{await this.take()}finally{this.owning=false}
  }
  private async take():Promise<void> {
    const folder=dirname(this.socket)
    if(folder!==this.options.dir) {
      mkdirSync(folder,{recursive:true,mode:0o700})
      const found=lstatSync(folder)
      if(!found.isDirectory() || found.uid!==process.getuid?.())throw Error('The folder of the queue belongs to someone else.')
      chmodSync(folder,0o700)
    }
    if(await this.observe())return
    // Nobody answers there: what is left is the socket of a queue that died.
    rmSync(this.socket,{force:true})
    const server=createServer(socket=>this.accept(socket))
    await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(this.socket,()=>{server.off('error',reject);resolve()})})
    server.on('error',()=>undefined)
    if(this.stopped){server.close();return}
    chmodSync(this.socket,0o600)
    await this.restore()
    await this.alone()
    this.server=server;this.inode=statSync(this.socket).ino
    // Deciding now would let one command through on a Mac nobody has read, ahead of older ones still coming back.
    if(this.settled)this.decide()
    else setTimeout(()=>{this.settled=true;this.decide()},this.options.settle ?? SETTLE)
  }
  private observe():Promise<boolean> {
    return new Promise(resolve=>{
      const socket=connect(this.socket)
      let text='',settled=false
      const settle=(value:boolean):void=>{if(!settled){settled=true;clearTimeout(limit);resolve(value)}}
      // A queue that accepts and says nothing hangs: its own Apex replaces it within seconds.
      const limit=setTimeout(()=>{if(!this.observedView)socket.destroy()},10*SECOND)
      socket.setEncoding('utf8')
      socket.on('connect',()=>{this.observed=socket;socket.write('watch\n')})
      socket.on('data',(chunk:string)=>{
        settle(true)
        text+=chunk
        const lines=text.split('\n');text=lines.pop()!
        const line=lines.at(-1)
        if(line)try{this.observedView=JSON.parse(line) as LoadView;this.publish()}catch{/* The next one comes within seconds. */}
      })
      socket.on('error',()=>undefined)
      socket.on('close',()=>{
        // The clock takes the queue over within a second.
        if(this.observed===socket){this.observed=null;this.observedView=null}
        settle(false)
      })
    })
  }
  /** Commands started by an earlier queue: they went on, their wrappers will not say it again. */
  private async restore():Promise<void> {
    const kept=readJsonFile(this.file) as {jobs?:Kept[];finished?:LoadFinished[];usual?:Record<string,string>}|undefined
    if(Array.isArray(kept?.finished))this.finished=kept.finished.slice(0,LOAD_FINISHED_KEPT)
    if(kept?.usual && typeof kept.usual==='object')this.usual={...kept.usual}
    for(const job of Array.isArray(kept?.jobs)?kept.jobs:[]) {
      if(!job || typeof job.id!=='string' || !Number.isSafeInteger(job.pid) || this.jobs.has(job.id) || !this.options.readings.alive(job.pid))continue
      this.jobs.set(job.id,{...job,state:'running',granted:job.places,smallest:1,mayLeave:false,small:false,used:null,tool:'',args:[],names:[],key:'',secret:false,outside:false,known:null,work:0,marks:[],owner:job.engine?.pid,ownerStarted:job.engine?.started})
    }
    if(this.jobs.size)await this.leftovers()
  }
  /** Apex and its engines died, their commands went on for nobody: they stop, with their children. In doubt they stay. */
  private async leftovers():Promise<void> {
    const list=await this.list()
    if(!list)return
    for(const job of this.jobs.values()) {
      if(job.state!=='running' || job.owner===undefined || !job.ownerStarted || !job.started)continue
      const engine=list.get(job.owner),same=list.get(job.pid)?.started===job.started
      if(!same || (engine?engine.started===job.ownerStarted:this.options.readings.alive(job.owner)))continue
      // The wrapper of a remote command passes the signal on by itself, once: a second one could cut its cleaning short.
      const tree=job.place==='mac'?[...list.keys()].filter(pid=>ancestor(pid,list,new Set([job.pid]))!==undefined):[job.pid]
      for(const pid of tree)this.options.readings.stop(pid)
    }
  }
  /** While nobody answered, the wrappers ran one command at a time: the one that still runs counts too. */
  private async alone():Promise<void> {
    const file=join(this.options.dir,'alone')
    let text='',written=0
    try{text=readFileSync(file,'utf8');written=statSync(file).mtimeMs}catch{return}
    const request=loadRequest(text.split('\n').filter(line=>line!=='end')),known=LOAD_COMMAND_KINDS.find(kind=>kind===request?.kind)
    rmSync(file,{force:true})
    const process=request && (await this.list())?.get(request.pid)
    // Started after the file was written: another program that got the same number.
    if(!request || !process || !(Date.parse(`${process.started} UTC`)<=written+SECOND) || [...this.jobs.values()].some(job=>job.pid===request.pid))return
    const now=this.now(),job=this.job(request,now)
    this.jobs.set(job.id,{...job,kind:known ?? (request.tool==='forge'?'solidity':'other-build'),started:process.started,places:ALONE_PLACES,state:'running',place:'mac',granted:ALONE_PLACES,startedAt:now})
  }
  /** Before every answer: a queue that restarts must know what already runs. */
  private save():void {
    const jobs=[...this.jobs.values()].filter(job=>job.state==='running').map<Kept>(job=>({id:job.id,pid:job.pid,started:job.started,...(job.owner!==undefined && job.ownerStarted?{engine:{pid:job.owner,started:job.ownerStarted}}:{}),kind:job.kind,place:job.place!,places:job.granted ?? job.places,project:job.project,folder:job.folder,conversationId:job.conversationId,askedAt:job.askedAt,startedAt:job.startedAt!,twice:job.twice,again:job.again}))
    // A full disk must not hold a command back.
    try{writeJsonAtomic(this.file,{jobs,finished:this.finished,usual:this.usual})}catch{/* Written again at the next start or end. */}
  }

  // Wrappers

  private accept(socket:Socket):void {
    const client:Client={socket,text:'',bytes:0,asked:false}
    this.clients.add(client)
    socket.setEncoding('utf8')
    socket.on('error',()=>undefined)
    socket.on('data',(chunk:string)=>{
      client.bytes+=chunk.length;client.text+=chunk
      if(!client.asked && client.bytes>REQUEST_LIMIT){this.say(client,'direct');client.asked=true;client.text='';return}
      this.read(client)
    })
    socket.on('close',()=>{
      this.clients.delete(client);this.watchers.delete(socket)
      const job=this.jobOf(client)
      if(!job)return
      job.client=undefined
      // A running command closes it on purpose: it became the program, its process says when it ends.
      if(job.state==='waiting')this.drop(job)
    })
  }
  private jobOf(client:Client):Job|undefined {return [...this.jobs.values()].find(job=>job.client===client)}
  private say(client:Client|undefined,...lines:string[]):void {
    if(client && client.socket.writable)client.socket.write(lines.map(line=>`${line}\n`).join(''))
  }
  private read(client:Client):void {
    if(!client.asked) {
      if(client.text.startsWith('watch\n')){client.asked=true;client.text='';this.watchers.add(client.socket);client.socket.write(`${JSON.stringify(this.view())}\n`);return}
      const told=/^tell ([\w-]+) (.+)\n/.exec(client.text)
      if(told) {
        const job=this.jobs.get(told[1])
        client.asked=true;client.text=client.text.slice(told[0].length)
        if(!job){client.socket.destroy();return}
        job.client=client;this.report(job,told[2]);return
      }
      const end=client.text.startsWith('apex 1\n')?client.text.indexOf('\nend\n'):-1
      if(end<0) {
        if(client.text.length>10 && !/^(?:apex 1\n|tell )/.test(client.text))client.socket.destroy()
        return
      }
      const request=loadRequest(client.text.slice(0,end).split('\n'))
      client.asked=true;client.text=client.text.slice(end+5)
      if(!request){this.say(client,'direct');return}
      // In doubt the command runs now: a fault here never holds one back.
      void this.ask(client,request).catch(()=>this.say(client,'direct'))
      return
    }
    const lines=client.text.split('\n');client.text=lines.pop()!
    const job=this.jobOf(client)
    if(job)for(const line of lines)this.report(job,line)
  }
  private job(request:LoadRequest,now:number):Job {
    const conversationId=request.conversation ?? (request.thread?`codex:${request.thread}`:undefined)
    return {
      id:request.job?.id ?? randomUUID(),askedAt:request.job && request.job.askedAt<=now+MINUTE?request.job.askedAt:this.turn=Math.max(now,this.turn+1),again:request.job?.again,state:'waiting',
      kind:'remote',places:1,smallest:1,mayLeave:false,twice:false,small:false,tool:request.tool,args:request.args,names:request.names,pid:request.pid,conversationId,project:basename(request.cwd) || '/',cwd:request.cwd,
      key:createHash('sha256').update(JSON.stringify([conversationId,request.cwd,request.tool,request.args])).digest('hex'),
      macOnly:request.macOnly,secret:secretArgument(request.args) || secretVariables(request.names,this.options.usual ?? new Set()).length>0,outside:false,known:null,work:0,marks:[]
    }
  }
  private async ask(client:Client,request:LoadRequest):Promise<void> {
    const found=loadCommand(request.tool,request.args)
    if(!found)return this.say(client,'direct')
    const [processes,[known,root]]=await Promise.all([this.list(),this.project(request.cwd)])
    if(client.socket.destroyed)return
    // Without the list nobody can tell a command from the parent it would wait for.
    if(!processes)return this.say(client,'direct')
    const running=new Map([...this.jobs.values()].filter(job=>job.state==='running').map(job=>[job.pid,job]))
    running.delete(request.pid)
    if(ancestor(request.pid,processes,running)!==undefined)return this.say(client,'direct')
    const now=this.now(),owners=new Map(this.state.owners),job:Job={...this.job(request,now),...found}
    job.started=processes.get(request.pid)?.started
    job.owner=ancestor(request.pid,processes,owners)
    job.ownerStarted=job.owner===undefined?undefined:processes.get(job.owner)?.started
    job.conversationId??=job.owner===undefined?undefined:owners.get(job.owner) || undefined
    job.known=known;job.folder=known?.folder;job.usual=known?this.usual[known.folder]:undefined
    if(known)job.project=known.name
    // Without a repository there is nothing a machine could receive.
    job.outside=!root || otherRepository(request.names) || outsideProject(request.args,request.cwd,root)
    const place=this.positions.get(job.key)
    if(!request.job && place && place.until>now){job.askedAt=place.askedAt;this.positions.delete(job.key)}
    job.client=client
    this.jobs.set(job.id,job)
    this.say(client,`queued ${job.id} ${job.askedAt} ${job.owner ?? 0} ${job.kind}`)
    this.poll();this.decide()
  }
  /** What a wrapper says of a command it follows on a machine. */
  private report(job:Job,line:string):void {
    if(job.state!=='running' || !job.place || job.place==='mac')return
    const [what,value]=line.split(' '),machine=job.place.slice(8),now=this.now()
    if(what==='done'){if(job.folder)this.usual[job.folder]=machine;this.finish(job,'seen',Number(value) || 0);return}
    if(what==='lost'){this.finish(job,'unknown');return}
    if(what==='stopped'){this.finish(job,'unseen');return}
    if(what!=='back' && what!=='again')return
    // Read back after a restart, without its arguments: the wrapper connects again and gives them.
    if(!job.tool){this.jobs.delete(job.id);this.save();job.client?.socket.destroy();return}
    // Never started there, or safe to run twice: it waits again, at its old place in the line.
    job.state='waiting';job.place=undefined;job.granted=undefined;job.startedAt=undefined;job.told=undefined
    if(what==='again')job.again=true
    if(what==='back' && value==='2')job.refused=true
    else job.avoid={...job.avoid,[machine]:now+(what==='back' && value==='75'?INFO_EVERY:AVOID)}
    this.save();this.decide()
  }
  private drop(job:Job):void {
    this.jobs.delete(job.id)
    const now=this.now()
    for(const [key,place] of this.positions)if(place.until<=now)this.positions.delete(key)
    if(job.key)this.positions.set(job.key,{askedAt:job.askedAt,until:now+POSITION_KEPT})
    this.decide()
  }
  private finish(job:Job,end:LoadFinished['end'],exit:number|null=null):void {
    this.jobs.delete(job.id)
    const now=this.now(),startedAt=job.startedAt ?? now
    if(job.place==='mac' && job.used)this.ended.push({at:now,used:job.used})
    this.finished=[{id:job.id,kind:job.kind,project:job.project,...(job.conversationId?{conversationId:job.conversationId}:{}),place:job.place ?? 'mac',startedAt,finishedAt:now,end,exit:end==='seen'?exit:null,waitedMs:Math.max(0,startedAt-job.askedAt)},...this.finished].slice(0,LOAD_FINISHED_KEPT)
    this.save();this.decide()
  }

  // Readings

  private project(cwd:string):Promise<[LoadProject|null,string|null]> {
    const now=this.now(),kept=this.projects.get(cwd)
    if(kept && now-kept.at<PROJECT_KEPT)return kept.value
    if(this.projects.size>200)this.projects.clear()
    const value=Promise.all([this.options.readings.project(cwd).catch(()=>null),this.options.readings.root(cwd).catch(()=>null)])
    this.projects.set(cwd,{at:now,value})
    return value
  }
  /** Requests of the same instant share one reading. One already under way may have begun before the new process. */
  private async list():Promise<Map<number,LoadProcess>|null> {
    if(this.reading)await this.reading
    this.reading??=this.options.readings.processes().catch(()=>null).then(list=>{this.reading=null;if(list)this.seen(list);return list})
    return this.reading
  }
  /** Its engine may be known only after its first command: the main process says it every few seconds. */
  private owner(job:Job,list:ReadonlyMap<number,LoadProcess>):void {
    const owners=new Map(this.state.owners),pid=ancestor(job.pid,list,owners)
    if(pid===undefined)return
    job.owner=pid;job.ownerStarted=list.get(pid)?.started;job.conversationId??=owners.get(pid) || undefined
    if(job.state==='waiting')this.say(job.client,`engine ${pid}`)
    else this.save()
  }
  /** `nohup` or `&`: its shell ended and left it going on alone. As without Apex, the end of the engine is not its end. */
  private detach(job:Job):void {
    job.owner=undefined;job.ownerStarted=undefined
    if(job.state==='waiting')this.say(job.client,'engine 0')
    else this.save()
  }
  private seen(list:Map<number,LoadProcess>):void {
    const now=this.now(),before=this.processes
    this.last.processes=now
    const here=[...this.jobs.values()].filter(job=>job.state==='running' && job.place==='mac')
    for(const job of [...this.jobs.values()]) {
      const process=list.get(job.pid)
      // The same number with another start time is another program.
      if(job.state==='running' && job.started && (process?process.started!==job.started:!this.options.readings.alive(job.pid)))this.finish(job,'unseen')
      else if(!job.started && process)job.started=process.started
      if(!process)continue
      if(job.owner===undefined)this.owner(job,list)
      else if(job.ownerStarted && list.get(job.owner)?.started===job.ownerStarted && ancestor(job.pid,list,new Set([job.owner]))===undefined)this.detach(job)
    }
    // Two lists too close to each other say nothing about the use of the cores.
    if(before && now-before.at<2*SECOND)return
    this.processes={at:now,list}
    if(!before)return
    const elapsed=now-before.at,shared=shareUse(list,usedBetween(before.list,list,elapsed),new Set(here.map(job=>job.pid)),new Map(this.state.owners))
    this.outside=shared.outside.filter(item=>item.cores>=0.1).slice(0,20)
    for(const job of here) {
      job.used=shared.jobs.get(job.pid) ?? 0
      job.work+=job.used*elapsed/1000
      // The Mac slept: that time says nothing about the command.
      if(elapsed>MINUTE)for(const old of job.marks)old.at+=elapsed
      const mark=job.marks.at(-1)
      if(!mark || now-mark.at>=30*SECOND)job.marks.push({at:now,work:job.work})
      while(job.marks.length>1 && now-job.marks[1].at>=IDLE_AFTER)job.marks.shift()
      const idle=now-job.marks[0].at>=IDLE_AFTER && job.work-job.marks[0].work<IDLE_WORK
      if(idle!==!!job.idle){job.idle=idle;job.idleSince=idle?now:undefined}
    }
  }
  private mac():MacReading {
    const now=this.now()
    this.ended=this.ended.filter(job=>now-job.at<FADE)
    const queued=[...this.jobs.values()].reduce((sum,job)=>sum+(job.state==='running' && job.place==='mac'?job.used ?? 0:0),0)+this.ended.reduce((sum,job)=>sum+job.used*(1-(now-job.at)/FADE),0)
    const cause=this.outside.find(item=>item.cores>=0.5)?.name
    return {cores:this.cores,busy:this.busy?.busy ?? null,...(this.busy?.fast?{fast:this.busy.fast}:{}),measuredAt:this.busyAt,freeDiskBytes:this.disk,...this.memory,heat:this.state.heat,queued,...(cause?{cause}:{})}
  }
  private stay(job:Job):Job['stay'] {
    if(!this.connector || !job.mayLeave)return undefined
    return job.secret?'has-secret':job.outside || job.refused?'kind-stays-here':projectAllowed(job.known,this.state.settings)?undefined:'project-not-allowed'
  }
  /** Asks the connector once when it is new, then when a command could leave, and once a minute for the view while conversations work. */
  private poll():void {
    const connector=this.connector,now=this.now()
    if(!connector || this.asking)return
    const jobs=[...this.jobs.values()],wanted=jobs.some(job=>job.state==='waiting'?job.mayLeave && !job.macOnly && !this.stay(job):job.place!=='mac')
    // The first answer also says whether the connector works: the user looks at it before any command runs.
    if(this.infoAt && !wanted && !this.state.active && !jobs.length)return
    if(this.infoAt && now-this.infoAt<(wanted?INFO_EVERY:INFO_IDLE))return
    this.asking=this.infoAt=now
    void connector.info().then(value=>{if(this.connector===connector){this.info={at:now,value};this.infoError=undefined}},error=>{if(this.connector===connector){this.info=null;this.infoError=String(error?.message ?? error).slice(0,200)}})
      .finally(()=>{if(this.connector===connector)this.asking=null;this.decide()})
  }
  /** Free places of each machine, less those given since it was asked. */
  private machines():ConnectorInfo['machines'] {
    const info=this.info
    if(!info || this.now()-info.at>INFO_IDLE+FIRST_INFO)return []
    return info.value.machines.map(machine=>{
      const given=[...this.jobs.values()].reduce((sum,job)=>sum+(job.place===`machine:${machine.id}` && job.startedAt!>info.at-2*SECOND?job.granted ?? 0:0),0)
      return {...machine,free:Math.max(0,machine.free-given)}
    })
  }

  // Decisions

  private decide():void {
    if(this.deciding || !this.server || !this.settled)return
    this.deciding=true
    setImmediate(()=>{this.deciding=false;if(!this.stopped)try{this.apply()}catch{/* The next second decides again. */}})
  }
  private apply():void {
    const now=this.now(),jobs=[...this.jobs.values()]
    // What the machines said is too old and they are being asked: a few seconds decide better than a guess.
    const asking=this.asking!==null && !(this.info && now-this.info.at<2*INFO_EVERY)
    for(const job of jobs)job.stay=this.stay(job)
    const ready=jobs.filter(job=>!(asking && job.state==='waiting' && now-job.askedAt<FIRST_INFO && job.mayLeave && !job.macOnly && !job.stay))
    const {starts,waits}=admit({jobs:ready,mac:this.mac(),machines:this.machines(),settings:this.state.settings,now})
    for(const start of starts) {
      const job=this.jobs.get(start.id)!
      Object.assign(job,{state:'running',place:start.place,granted:start.places,startedAt:now,reason:start.reason,ahead:undefined,cause:undefined,used:null,work:0,marks:[]})
    }
    if(starts.length)this.save()
    for(const start of starts)this.go(this.jobs.get(start.id)!)
    for(const [id,wait] of waits) {
      const job=this.jobs.get(id)!
      job.reason=wait.reason;job.ahead=wait.ahead;job.cause=wait.cause
      this.wait(job)
    }
    this.publish()
  }
  private wait(job:Job,again=false):void {
    if(!job.reason)return
    const text=`wait ${job.ahead?`${job.ahead} ahead, `:''}${WAIT_TEXT[job.reason]}`
    if(text!==job.told || again){job.told=text;this.say(job.client,text)}
  }
  private go(job:Job):void {
    const places=job.granted!,limit=loadLimit(job.tool,job.args,job,places,new Set(job.names),tool=>!job.cwd || ownLimit(tool,job.args,job.cwd))
    const lines=[...Object.entries(limit.env).map(([name,value])=>`env ${name}=${value}`),...added(job.args,limit.args).map(line=>`add ${line}`)]
    if(job.place==='mac')this.say(job.client,...lines,'mac')
    else this.say(job.client,...lines,['remote',this.connector!.program,job.place!.slice(8),places,job.twice?1:0,join(this.options.dir,`${job.id}.result`)].join('\t'))
  }

  // Clock

  private loop():void {
    if(this.stopped)return
    try{this.tick()}catch{/* One bad second must not stop the clock. */}
    this.timer=setTimeout(()=>this.loop(),this.options.tick ?? SECOND)
  }
  private tick():void {
    if(!this.server){if(!this.observed)void this.own().catch(()=>undefined);return}
    const now=this.now(),jobs=[...this.jobs.values()],working=jobs.length>0 || this.state.active>0
    if(now-this.last.socket>=5*SECOND){this.last.socket=now;this.guard()}
    // With nothing to do the Mac is still read, for the view, but rarely.
    if(jobs.length || !this.busyAt || now-this.busyAt>=(working?2:5)*SECOND) {
      this.busy=this.options.readings.cores(now)
      this.busyAt=this.busy?now:null
    }
    for(const job of jobs) {
      if(job.state==='running' && !this.options.readings.alive(job.pid))this.finish(job,'unseen')
      else if(job.state==='waiting' && job.owner!==undefined && !this.options.readings.alive(job.owner)){this.say(job.client,'gone');this.drop(job)}
    }
    const due=(name:'processes'|'memory'|'disk',every:number):boolean=>now-this.last[name]>=every && !!(this.last[name]=now)
    if(working && due('processes',PROCESSES_EVERY))void this.list()
    if(due('memory',working?MEMORY_EVERY:MINUTE))void this.options.readings.memory().then(value=>{this.memory=value},()=>{this.memory={memory:'unknown',freeMemory:null}})
    if((working || this.disk===null) && due('disk',DISK_EVERY))void this.options.readings.disk().then(value=>{this.disk=value},()=>{this.disk=null})
    this.poll()
    const beat=now-this.last.heartbeat>=HEARTBEAT
    if(beat) {
      this.last.heartbeat=now
      for(const job of jobs)if(job.state==='waiting')if(job.reason)this.wait(job,true);else this.say(job.client,'here')
    }
    if(jobs.length)this.decide()
    else this.publish()
  }
  /** Someone cleaned the folder, or a newer Apex took the path: nobody can reach this queue any more. */
  private guard():void {
    let inode=0
    try{inode=statSync(this.socket).ino}catch{/* Gone. */}
    if(inode===this.inode)return
    this.server?.close();this.server=null
    // Taken by another queue: its wrappers must meet it. Only removed: those already connected stay.
    if(inode)for(const client of [...this.clients])client.socket.destroy()
  }

  // View

  /** What the connector says it has left and costs now, if it says so. */
  private spending():LoadView['spending'] {
    const info=this.machines().length?this.info?.value:undefined,rates=info?.machines.flatMap(machine=>machine.state==='gone' || machine.perHour===undefined?[]:[machine.perHour]) ?? []
    if(!info?.unit || (info.left===null && !rates.length))return undefined
    return {unit:info.unit,left:info.left,perHour:rates.length?rates.reduce((sum,rate)=>sum+rate,0):null}
  }
  view():LoadView {
    if(this.observedView)return {...this.observedView,mac:{...this.observedView.mac,margin:loadMargin(this.cores,this.state.settings)}}
    const {queued:_queued,freeMemory:_freeMemory,cause:_cause,...mac}=this.mac(),spending=this.spending(),state=this.connector?this.infoError?'failed':'ok':'none'
    const order={running:0,waiting:1}
    const jobs=[...this.jobs.values()].sort((a,b)=>order[a.state]-order[b.state] || a.askedAt-b.askedAt).map<LoadJob>(job=>({
      id:job.id,kind:job.kind,project:job.project,...(job.conversationId?{conversationId:job.conversationId}:{}),state:job.state==='waiting'?'waiting':job.idle?'idle':'running',
      ...(job.place?{place:job.place}:{}),places:job.granted ?? job.places,since:job.state==='waiting'?job.askedAt:job.idle?job.idleSince ?? job.startedAt!:job.startedAt!,
      ...(job.ahead===undefined?{}:{ahead:job.ahead}),...(job.reason?{reason:job.reason}:{}),...(job.cause?{cause:job.cause}:{}),...(job.again?{again:true}:{})
    }))
    return {
      ...emptyLoadView(this.cores,this.state.settings,this.server?'on':'starting'),mac:{...mac,margin:loadMargin(this.cores,this.state.settings)},jobs,finished:this.finished,machines:this.machines(),
      connector:{state,...(this.info?{name:this.info.value.name}:this.program?{name:basename(this.program)}:{}),...(this.infoError?{error:this.infoError}:{})},outside:this.outside,...(spending?{spending}:{})
    }
  }
  /** At most once a second, and only what changed. */
  private publish():void {
    const now=this.now()
    if(now-this.last.view<(this.options.tick ?? SECOND)-50)return
    const view=this.view()
    const key=JSON.stringify({...view,mac:{...view.mac,measuredAt:view.mac.measuredAt===null?null:0}})
    if(key===this.shown)return
    this.last.view=now;this.shown=key
    this.options.view(view)
    if(this.watchers.size){const text=JSON.stringify(view);for(const socket of this.watchers)if(socket.writableLength<REQUEST_LIMIT)socket.write(`${text}\n`)}
  }
}
