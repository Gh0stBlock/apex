// apex-voice process owner (spec 6.3): spawn, framing, validation, replies with timeouts, restart
// backoff, crash limit. Never stores stderr or transcript text.
import {spawn as nodeSpawn,type ChildProcessWithoutNullStreams} from 'node:child_process'
import {homedir,tmpdir} from 'node:os'
import {encodeRequest,MAX_LINE_BYTES,parseHelperLine,type HelperEvent,type HelperRequest} from '../../shared/jarvis/protocol'

export type SpawnHelper=(file:string,args:string[],options:{env:NodeJS.ProcessEnv;stdio:['pipe','pipe','pipe']})=>ChildProcessWithoutNullStreams
export interface Timers {
  setTimeout:(fn:()=>void,ms:number)=>unknown
  clearTimeout:(handle:unknown)=>void
  now:()=>number
}
export const realTimers:Timers={setTimeout:(fn,ms)=>setTimeout(fn,ms),clearTimeout:handle=>clearTimeout(handle as NodeJS.Timeout),now:()=>Date.now()}

/** The helper's environment is minimal: no proxy, registry or token variables reach it. */
export function helperEnv():NodeJS.ProcessEnv {return {PATH:'/usr/bin:/bin:/usr/sbin:/sbin',HOME:homedir(),TMPDIR:tmpdir(),LANG:'fr_FR.UTF-8'}}

export interface HelperCallbacks {
  event:(event:HelperEvent)=>void
  /** The helper exited unexpectedly; `restarting` false once the crash limit is reached. */
  crashed:(restarting:boolean)=>void
}

const RESTART_DELAYS=[1000,5000,30000]

export class VoiceHelper {
  private child:ChildProcessWithoutNullStreams|null=null
  private buffer=''
  private generation=0
  private crashes:number[]=[]
  private restartTimer:unknown=null
  private wanted=false
  private replies=new Map<string,{resolve:(value:HelperEvent|null)=>void;timer:unknown}>()
  private lastStart:HelperRequest|null=null

  constructor(private readonly path:()=>string,private readonly callbacks:HelperCallbacks,private readonly spawn:SpawnHelper=nodeSpawn as SpawnHelper,private readonly timers:Timers=realTimers) {}

  get running():boolean {return !!this.child}

  /** Starts the helper (if needed) and sends `start`. Resets the crash history (a user toggle). */
  start(request:Extract<HelperRequest,{type:'start'}>):void {
    this.wanted=true
    this.lastStart=request
    this.crashes=[]
    if(this.restartTimer!==null){this.timers.clearTimeout(this.restartTimer);this.restartTimer=null}
    if(!this.child)this.launch()
    this.send(request)
  }

  /** Kills the helper: microphone released. Pending replies resolve to null. */
  stop():void {
    this.wanted=false
    this.lastStart=null
    if(this.restartTimer!==null){this.timers.clearTimeout(this.restartTimer);this.restartTimer=null}
    this.kill()
  }

  send(request:HelperRequest):boolean {
    const child=this.child
    if(!child || child.stdin.destroyed || !child.stdin.writable)return false
    try{child.stdin.write(encodeRequest(request))}catch{return false}
    return true
  }

  /** Sends a request that expects a reply with the same id; resolves null on timeout or exit. */
  request(request:Extract<HelperRequest,{type:'summarize'|'interpret'}>,timeoutMs:number):Promise<HelperEvent|null> {
    return new Promise(resolve=>{
      if(!this.send(request)){resolve(null);return}
      const key=`${request.type}:${request.id}`
      const timer=this.timers.setTimeout(()=>{this.replies.delete(key);resolve(null)},timeoutMs)
      this.replies.set(key,{resolve:value=>{this.timers.clearTimeout(timer);resolve(value)},timer})
    })
  }

  private launch():void {
    const generation=++this.generation
    this.buffer=''
    let child:ChildProcessWithoutNullStreams
    try {child=this.spawn(this.path(),['--serve'],{env:helperEnv(),stdio:['pipe','pipe','pipe']})}
    catch {this.onExit(generation);return}
    this.child=child
    const current=()=>this.generation===generation && this.child===child
    child.stdout.setEncoding('utf8')
    child.stdout.on('data',(chunk:string)=>{
      if(!current())return
      this.buffer+=chunk
      for(;;) {
        const end=this.buffer.indexOf('\n')
        if(end<0)break
        const line=this.buffer.slice(0,end)
        this.buffer=this.buffer.slice(end+1)
        if(line.length<=MAX_LINE_BYTES)this.receive(line)
        if(!current())return
      }
      // An unterminated oversized line is dropped, not accumulated.
      if(this.buffer.length>MAX_LINE_BYTES)this.buffer=''
    })
    // Diagnostics are drained and discarded: they must never be stored.
    child.stderr.on('data',()=>undefined)
    const ignore=()=>undefined
    child.on('error',()=>{if(current())this.onExit(generation)})
    child.stdin.on('error',ignore)
    child.stdout.on('error',ignore)
    child.stderr.on('error',ignore)
    child.on('exit',()=>{if(current())this.onExit(generation)})
  }

  private receive(line:string):void {
    const event=parseHelperLine(line)
    if(!event)return
    if(event.type==='summary' || event.type==='interpretation') {
      const key=`${event.type==='summary'?'summarize':'interpret'}:${event.id}`
      const reply=this.replies.get(key)
      if(reply){this.replies.delete(key);reply.resolve(event)}
    }
    this.callbacks.event(event)
  }

  private kill():void {
    ++this.generation
    const child=this.child
    this.child=null
    this.buffer=''
    for(const reply of this.replies.values())reply.resolve(null)
    this.replies.clear()
    if(child) {
      try{child.stdin.end()}catch{/* already closed */}
      try{child.kill('SIGTERM')}catch{/* already exited */}
      const hard=this.timers.setTimeout(()=>{try{if(child.exitCode===null && child.signalCode===null)child.kill('SIGKILL')}catch{/* gone */}},1000)
      child.once('exit',()=>this.timers.clearTimeout(hard))
    }
  }

  private onExit(generation:number):void {
    if(generation!==this.generation)return
    this.kill()
    if(!this.wanted)return
    const now=this.timers.now()
    this.crashes=[...this.crashes.filter(at=>now-at<120_000),now]
    if(this.crashes.length>3){this.wanted=false;this.callbacks.crashed(false);return}
    this.callbacks.crashed(true)
    const delay=RESTART_DELAYS[Math.min(this.crashes.length-1,RESTART_DELAYS.length-1)]
    this.restartTimer=this.timers.setTimeout(()=>{
      this.restartTimer=null
      if(!this.wanted || this.child)return
      this.launch()
      if(this.lastStart)this.send(this.lastStart)
    },delay)
  }
}
