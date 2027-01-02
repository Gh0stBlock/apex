import {execFile} from 'node:child_process'
import {mkdirSync,rmSync} from 'node:fs'
import {cpus} from 'node:os'
import {join} from 'node:path'
import type {LoadConversations,LoadHeat,LoadSettings,LoadView} from '../../shared/loadManager'
import {emptyLoadView} from '../../shared/loadManager'
import {writeFileAtomic} from '../atomicFile'
import {loginShellPath} from '../env'
import {FrontendPulse,terminate,type Killable} from '../frontendPulse'
import type {FromDispatcher,ToDispatcher} from './dispatcher-entry'
import type {DispatcherState} from './dispatcher'
import {claudeEnvFile,writeWrappers} from './wrappers'

export interface LoadEngine {env:Record<string,string>;pathPrefix:string;args:string[]}
export interface DispatcherChild extends Killable {
  postMessage(message:ToDispatcher):void
  on(event:'message',listener:(message:FromDispatcher)=>void):unknown
  on(event:'exit',listener:()=>void):unknown
}
export interface LoadManagerOptions {
  /** `dataDir()/runtime/load-manager`. */
  dir:string
  settings:()=>LoadSettings
  /** Engine processes and the conversation each one serves, empty for one that serves several. */
  owners:()=>ReadonlyMap<number,string>
  heat:()=>LoadHeat
  conversations:()=>Pick<LoadConversations,'active'|'waiting'>
  changed:(view:LoadView)=>void
  /** Codex runs every conversation of an account in one process: its thread id gives the conversation. */
  thread?:(id:string)=>string|undefined
  /** Replaced by the tests. */
  fork?:()=>DispatcherChild|Promise<DispatcherChild>
  path?:()=>Promise<string>
  names?:()=>Promise<string[]>
  environment?:NodeJS.ProcessEnv
  pulse?:{every:number;misses:number;kill:number;restart:number}
}
/** Ping every 5 s, killed after three without answer: a hung queue is replaced before the wrappers stop waiting (45 s). */
const PULSE={every:5_000,misses:3,kill:1_000,restart:5_000},STATE_EVERY=5_000,FOLDER_LIMIT=5_000
const EMPTY:LoadEngine={env:{},pathPrefix:'',args:[]}

const fork=async():Promise<DispatcherChild>=>{
  const {utilityProcess}=await import('electron')
  return utilityProcess.fork(join(__dirname,'load-dispatcher.js'),[],{serviceName:'Apex Load Manager',stdio:'ignore'}) as unknown as DispatcherChild
}
/** Names of the variables the user's shell always sets, never a value: a key among them says nothing about one command. */
const shellNames=():Promise<string[]>=>new Promise(resolve=>{
  const script="/usr/bin/env | /usr/bin/sed -n 's/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/__APEX__\\1/p'"
  const child=execFile(process.env.SHELL || '/bin/zsh',['-l','-i','-c',script],{timeout:8000,killSignal:'SIGKILL',maxBuffer:1024*1024},(_error,stdout)=>
    resolve(String(stdout ?? '').split('\n').filter(line=>line.startsWith('__APEX__')).map(line=>line.slice(8))))
  child.stdin?.end()
})
/**
 * One queue for the heavy commands of every conversation. This side starts and watches the process that decides, writes
 * the wrappers and says to each engine where they are. Conversations never depend on it: off or broken, commands run.
 */
export class LoadManager {
  private child:DispatcherChild|null=null
  private pulse:FrontendPulse|null=null
  private on=false
  private life=0
  private restarts=0
  private path=''
  private names:string[]=[]
  private current:LoadView
  private timer?:ReturnType<typeof setInterval>
  private restart?:ReturnType<typeof setTimeout>
  private sent=''
  private asked=0
  private asking=new Map<number,(folder:string|null)=>void>()
  private counted?:{at:number;value:Pick<LoadConversations,'active'|'waiting'>}

  constructor(private options:LoadManagerOptions) {this.current=emptyLoadView(Math.max(1,cpus().length),options.settings())}

  async start():Promise<void> {
    if(this.on)return
    this.on=true
    const life=++this.life,{dir}=this.options
    this.restarts=0;this.show({...emptyLoadView(this.current.mac.cores,this.options.settings()),status:'starting'})
    try {
      const [path,names]=await Promise.all([(this.options.path ?? loginShellPath)(),(this.options.names ?? shellNames)().catch(()=>[])])
      this.path=path;this.names=names
      if(life!==this.life)return
      mkdirSync(dir,{recursive:true,mode:0o700})
      writeWrappers(dir,this.path)
      rmSync(join(dir,'off'),{force:true})
      await this.launch(life)
    } catch(error) {
      if(life!==this.life)return
      await this.stop()
      throw error
    }
    if(life!==this.life)return
    // Owners, heat and active conversations change without telling anyone.
    this.timer=setInterval(()=>this.send(),STATE_EVERY)
    this.timer.unref?.()
  }
  async stop():Promise<void> {
    if(!this.on)return
    this.on=false;this.life++
    clearInterval(this.timer);clearTimeout(this.restart)
    // First the file: wrappers already in the PATH of an engine run their command at once from now on.
    try{writeFileAtomic(join(this.options.dir,'off'),'',{mkdir:true})}catch{/* They wait 45 s, then run alone. */}
    const child=this.child
    this.child=null;this.pulse?.dispose();this.pulse=null
    if(child) {
      const gone=new Promise<void>(resolve=>{child.once('exit',resolve);setTimeout(resolve,this.limits.kill+500).unref?.()})
      try{child.postMessage({kind:'stop'})}catch{/* Already gone. */}
      terminate(child,undefined,this.limits.kill)
      await gone
    }
    if(!this.on)this.show(emptyLoadView(this.current.mac.cores,this.options.settings()))
  }
  view():LoadView {return this.current}
  settingsChanged():void {
    this.send()
    if(!this.on)this.show(emptyLoadView(this.current.mac.cores,this.options.settings()))
  }
  /** Where that command was started, null once it left the queue. The view never carries it. */
  async folder(job:string):Promise<string|null> {
    const child=this.child,nonce=++this.asked,silent='La file ne répond pas. Réessaie dans un instant.'
    if(!child)throw Error(silent)
    return new Promise((resolve,reject)=>{
      const late=setTimeout(()=>{this.asking.delete(nonce);reject(Error(silent))},FOLDER_LIMIT)
      this.asking.set(nonce,folder=>{clearTimeout(late);this.asking.delete(nonce);resolve(folder)})
      try{child.postMessage({kind:'folder',nonce,job})}catch{/* Its exit is handled below, the limit answers. */}
    })
  }
  /** What an engine needs so that its commands meet the queue. Empty when off. */
  engine(kind:'claude'|'codex'|'antigravity'|'grok',conversationId?:string):LoadEngine {
    if(!this.on || !this.path)return {...EMPTY,env:{},args:[]}
    const bin=join(this.options.dir,'bin'),path=`${bin}:${this.path}`
    const env:Record<string,string>=conversationId?{APEX_CONVERSATION:conversationId}:{}
    if(kind==='antigravity' || kind==='grok')return {env,pathPrefix:bin,args:[]}
    // Codex builds the PATH of its commands itself: the variable alone never reached them.
    if(kind==='codex')return {env,pathPrefix:bin,args:['-c',`shell_environment_policy.set.PATH=${JSON.stringify(path)}`]}
    const own=(this.options.environment ?? process.env).CLAUDE_ENV_FILE,file=claudeEnvFile(this.options.dir)
    return {env:{...env,PATH:path,CLAUDE_ENV_FILE:file,...(own && own!==file?{APEX_USER_ENV_FILE:own}:{})},pathPrefix:bin,args:[]}
  }

  private get limits():typeof PULSE {return this.options.pulse ?? PULSE}
  private state():DispatcherState {
    return {settings:this.options.settings(),owners:[...this.options.owners()],heat:this.options.heat(),active:this.conversations().active}
  }
  /** Counting reads the whole list of conversations: thousands of them must not be read at each view. */
  private conversations():Pick<LoadConversations,'active'|'waiting'> {
    const now=Date.now()
    if(!this.counted || now-this.counted.at>=STATE_EVERY || now<this.counted.at)this.counted={at:now,value:this.options.conversations()}
    return this.counted.value
  }
  private send():void {
    if(!this.child)return
    try {
      const state=this.state(),text=JSON.stringify(state)
      if(text===this.sent)return
      this.child.postMessage({kind:'state',state});this.sent=text
    } catch{/* Its exit is handled below. */}
  }
  private show(view:LoadView):void {this.current=view;this.options.changed(view)}
  private received(view:LoadView):LoadView {
    const {thread}=this.options
    const named=<T extends {conversationId?:string}>(item:T):T=>{
      if(!item.conversationId?.startsWith('codex:'))return item
      const {conversationId,...rest}=item,found=thread?.(conversationId.slice(6))
      return (found?{...rest,conversationId:found}:rest) as T
    }
    return {...view,jobs:view.jobs.map(named),finished:view.finished.map(named),conversations:{...view.conversations,...this.conversations()}}
  }
  private async launch(life:number):Promise<void> {
    const child=await (this.options.fork ?? fork)()
    if(life!==this.life){terminate(child,undefined,this.limits.kill);return}
    this.child=child
    // A hung queue never exits by itself: the exit handler starts the next one.
    const pulse=this.pulse=new FrontendPulse({ping:nonce=>child.postMessage({kind:'ping',nonce}),stop:()=>terminate(child,undefined,this.limits.kill)},this.limits.every,this.limits.misses)
    child.on('message',message=>{
      if(message?.kind==='pong'){pulse.pong(message.nonce,message.listening);return}
      if(this.child!==child)return
      if(message?.kind==='folder')this.asking.get(message.nonce)?.(message.folder)
      else if(message?.kind==='view')this.show(this.received(message.view))
      else if(message?.kind==='ready')this.restarts=0
      else if(message?.kind==='failed')terminate(child,undefined,this.limits.kill)
    })
    child.on('exit',()=>{
      pulse.dispose()
      if(this.child!==child)return
      this.child=null
      if(life!==this.life)return
      // Nothing is known any more: running commands go on, but none is shown as if it had been read now.
      this.show({...this.current,status:'stopped',mac:{...this.current.mac,busy:null,measuredAt:null}})
      const delay=Math.min(this.limits.restart,200*2**this.restarts++)
      this.restart=setTimeout(()=>{if(life===this.life)void this.launch(life).catch(()=>undefined)},delay)
    })
    pulse.start()
    const state=this.state()
    this.sent=JSON.stringify(state)
    const usual=[...new Set([...Object.keys(this.options.environment ?? process.env),...this.names])]
    child.postMessage({kind:'start',dir:this.options.dir,path:this.path,usual,state})
  }
}
