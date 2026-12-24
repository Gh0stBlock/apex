// The Load Manager for real, without Electron: the wrappers it writes, its queue in a process of its own, git, and
// programs that stand in for tsc, eslint, vitest and a connector. Only the readings of the Mac are given by the test
// (ten cores, `busy` of them taken), so the same cases run on Linux.
import {execFileSync,fork,spawn,type ChildProcess} from 'node:child_process'
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {dirname,join,resolve} from 'node:path'
import {build} from 'vite'
import type {LoadSettings,LoadView} from '../src/shared/loadManager'
import {LoadManager,type DispatcherChild} from '../src/main/loadManager'
import {loadProject} from '../src/main/loadManager/project'
import {LoadManagerHost} from '../src/main/loadManagerHost'

export const pause=(ms:number):Promise<void>=>new Promise(resolve=>setTimeout(resolve,ms))
export async function until<T>(what:string,read:()=>T|undefined|null|false,ms=15_000):Promise<T> {
  for(const end=Date.now()+ms;;) {
    const value=read()
    if(value)return value
    if(Date.now()>end)throw Error(`Never happened: ${what}`)
    await pause(40)
  }
}
export const alive=(pid:number):boolean=>{try{process.kill(pid,0);return true}catch{return false}}

/** What a fake tool does, read from the `plan-<name>.json` named in its arguments. */
export interface Plan {
  ms?:number;exit?:number;out?:string;err?:string
  /** Copies its input to its output. */
  echo?:boolean
  /** A command it starts and waits for. `bare`: with nothing but PATH in the environment. */
  nested?:string[];bare?:boolean
  /** Leaves a process behind it, as a build server does. */
  leaves?:boolean
}
export interface Line {
  ev:'start'|'end'|'left';name:string;at:number;pid:number;where:string
  argv:string[];cwd:string;env:Record<string,string>;sockets:number[];child:number
}
export interface Call {verb:string;args:string[];cwd:string;at:number;pid:number}
type Ending='ok'|'refused'|'lost-before'|'lost-143'|'lost-255'|'no-answer'
export interface FakeMachines {
  machines:{id:string;state:'ready'|'starting'|'silent'|'gone';places:number;perHour?:number}[]
  /** How each next run ends, by machine, the last one for ever. */
  runs?:Record<string,Ending[]>
}

const TOOL=`#!/usr/bin/env node
const fs=require('node:fs'),cp=require('node:child_process')
const name=process.argv.slice(2).map(arg=>(/plan-([\\w-]+)\\.json$/.exec(arg)||[])[1]).find(Boolean)
const home=require('node:path').resolve(__dirname,'../../..'),plan=JSON.parse(fs.readFileSync(home+'/plan-'+name+'.json','utf8'))
const sockets=[];for(let fd=3;fd<64;fd++)try{if(fs.fstatSync(fd).isSocket())sockets.push(fd)}catch{}
const log=(ev,more)=>fs.appendFileSync(home+'/log.jsonl',JSON.stringify({ev,name,at:Date.now(),pid:process.pid,where:process.env.FAKE_MACHINE||'mac',...more})+'\\n')
log('start',{argv:process.argv.slice(2),cwd:process.cwd(),env:process.env,sockets})
if(plan.out)process.stdout.write(plan.out)
if(plan.err)process.stderr.write(plan.err)
if(plan.leaves){const child=cp.spawn('sleep',['60'],{stdio:'ignore',detached:true});child.unref();log('left',{child:child.pid})}
if(plan.nested){const got=cp.spawnSync(plan.nested[0],plan.nested.slice(1),{stdio:'inherit',env:plan.bare?{PATH:plan.path}:process.env});if(got.status)process.exitCode=got.status}
const end=()=>{log('end');process.exitCode=process.exitCode||plan.exit||0}
if(plan.echo)process.stdin.on('data',chunk=>process.stdout.write(chunk)).on('end',end)
else setTimeout(end,plan.ms||0)
`
// Behaves as the contract asks: reports what really happened in the result file, whatever its own exit code.
const CONNECTOR=`#!/usr/bin/env node
const fs=require('node:fs'),cp=require('node:child_process'),home=__dirname,[verb,...args]=process.argv.slice(2)
fs.appendFileSync(home+'/calls.jsonl',JSON.stringify({verb,args,cwd:process.cwd(),at:Date.now(),pid:process.pid})+'\\n')
const setup=JSON.parse(fs.readFileSync(home+'/machines.json','utf8')),file=id=>home+'/held-'+id
const held=id=>{try{return fs.readFileSync(file(id),'utf8').split('\\n').filter(Boolean).map(line=>line.split(' ')).filter(([pid])=>{try{process.kill(+pid,0);return true}catch{return false}}).reduce((sum,[,places])=>sum+ +places,0)}catch{return 0}}
if(verb==='info')return void console.log(JSON.stringify({name:'fake',unit:'units',left:100,machines:setup.machines.map(item=>({...item,free:item.state==='ready'?Math.max(0,item.places-held(item.id)):0}))}))
if(verb!=='run')return void console.log(JSON.stringify({ok:true}))
const cut=args.indexOf('--'),own=args.slice(0,cut),argv=args.slice(cut+1),option=name=>own[own.indexOf(name)+1]
const id=option('--machine'),places=+option('--places'),result=option('--result'),report=value=>fs.writeFileSync(result,JSON.stringify({started:false,finished:false,exit:null,...value}))
const turns=fs.readFileSync(home+'/calls.jsonl','utf8').split('\\n').filter(Boolean).map(line=>JSON.parse(line)).filter(call=>call.verb==='run' && call.args.includes(id)).length
const endings=(setup.runs||{})[id]||['ok'],ending=endings[Math.min(turns,endings.length)-1]
report({})
if(ending==='refused' || held(id)+places>(setup.machines.find(item=>item.id===id)||{places:0}).places)process.exit(75)
if(ending==='lost-before')process.exit(255)
fs.appendFileSync(file(id),process.pid+' '+places+'\\n')
report({started:true})
const child=cp.spawn(argv[0],argv.slice(1),{stdio:'inherit',env:{...process.env,FAKE_MACHINE:id}})
for(const name of ['SIGTERM','SIGINT','SIGHUP'])process.on(name,()=>child.kill(name))
if(ending.startsWith('lost-'))setTimeout(()=>{child.kill('SIGKILL');process.exit(+ending.slice(5))},500)
child.on('exit',(code,signal)=>{
  if(ending.startsWith('lost-'))return
  if(signal)process.exit(128+require('node:os').constants.signals[signal])
  // It ended there, and the line broke before the report came back.
  if(ending==='no-answer')process.exit(code)
  report({started:true,finished:true,exit:code});process.exit(code)
})
`
/** Loaded before the queue in its process: the Mac it reads is the one described in `mac.json`. */
const SHIM=`
const os=require('node:os'),cp=require('node:child_process'),fs=require('node:fs'),dir=process.argv[2]
const mac=()=>JSON.parse(fs.readFileSync(dir+'/mac.json','utf8')),cores=Array.from({length:10},()=>({idle:0,total:0}))
let last=Date.now()
os.cpus=()=>{const now=Date.now(),spent=now-last,{busy}=mac();last=now
  return cores.map((core,i)=>{core.total+=spent;core.idle+=spent*(1-Math.min(1,Math.max(0,busy-i)));return {model:'fake',speed:1,times:{user:core.total-core.idle,nice:0,sys:0,irq:0,idle:core.idle}}})}
const real=cp.execFile
const processes=()=>fs.readdirSync('/proc').filter(pid=>+pid).map(pid=>{
  try{const text=fs.readFileSync('/proc/'+pid+'/stat','utf8'),name=text.slice(text.indexOf('(')+1,text.lastIndexOf(')')),field=text.slice(text.lastIndexOf(')')+2).split(' ')
    const [,day,month,year,clock]=new Date(1.7e12+field[19]*10).toUTCString().split(' '),cpu=(+field[11]+ +field[12])/100
    return [pid,field[1],'Mon',month,+day,clock,year,Math.floor(cpu/60)+':'+(cpu%60).toFixed(2).padStart(5,'0'),name].join(' ')}catch{return ''}
}).join('\\n')
cp.execFile=(bin,args,options,done)=>{
  const {disk,free,pressure}=mac(),text=args.join(' ')
  // The start times of Linux's ps move by a second from one call to the next, those of macOS do not.
  if(/ps$/.test(bin) && process.platform==='linux')return void setImmediate(()=>done(null,processes(),''))
  const answer=/sysctl$/.test(bin)?/perflevel/.test(text)?null:pressure+'\\n'+free+'\\n':/osascript$/.test(bin)?String(disk):undefined
  if(answer===undefined)return real(bin,args,options,done)
  setImmediate(()=>answer===null?done(Error('unknown'),'',''):done(null,answer,''))
}
process.parentPort={on:(event,listener)=>process.on(event,data=>listener({data})),once:(event,listener)=>process.once(event,data=>listener({data})),postMessage:message=>process.send(message)}
process.on('disconnect',()=>process.exit(0))
require(process.argv[3])
`
/** The queue as the app ships it, one file for its own process, built once for all the cases. */
let bundle:Promise<string>|undefined
const dispatcher=():Promise<string>=>bundle??=(async()=>{
  const outDir=realpathSync(mkdtempSync('/tmp/lm-bundle-'))
  await build({configFile:false,logLevel:'error',root:resolve(__dirname,'..'),build:{ssr:'src/main/loadManager/dispatcher-entry.ts',outDir,emptyOutDir:false,rollupOptions:{output:{format:'cjs',entryFileNames:'queue.cjs'}}}})
  return join(outDir,'queue.cjs')
})()
export async function removeBundle():Promise<void> {if(bundle)rmSync(dirname(await bundle),{recursive:true,force:true})}

export interface Ended {code:number|null;signal:NodeJS.Signals|null;out:string;err:string;ms:number}
export interface Started {child:ChildProcess;pid:number;done:Promise<Ended>;err:()=>string}

export interface RigOptions {
  busy?:number;allowed?:boolean;machines?:FakeMachines
  /** Seconds a wrapper waits for a queue that does not answer, and before it says that it waits. */
  aloneAfter?:number;tellAfter?:number
  /** How soon a queue that hangs is replaced. By default never, so that a case can look at the wrappers alone. */
  pulse?:number
  /** False: the wrappers are there, no queue was ever started. */
  queue?:boolean
}
type Tool='tsc'|'lintFix'|'vitest'
const LOGIN=[dirname(process.execPath),'/usr/local/bin','/usr/bin','/bin'].join(':')
export class LoadRig {
  readonly root=realpathSync(mkdtempSync('/tmp/lm-'))
  readonly dir=join(this.root,'q')
  readonly project=join(this.root,'app')
  readonly tools=join(this.root,'c')
  private settings:LoadSettings
  private owners=new Map<number,string>()
  private manager?:LoadManager
  private queue?:ChildProcess
  private current?:LoadView
  /** Closed, nothing replaces a queue that died. */
  private gate={wait:Promise.resolve(),open:():void=>undefined}
  constructor(private options:RigOptions={}) {
    for(const folder of [this.dir,this.project,this.tools])mkdirSync(folder,{recursive:true,mode:0o700})
    this.install(this.project)
    writeFileSync(join(this.tools,'connector.cjs'),CONNECTOR);chmodSync(join(this.tools,'connector.cjs'),0o700)
    writeFileSync(join(this.dir,'shim.cjs'),SHIM)
    writeFileSync(join(this.project,'.gitignore'),'node_modules\n*.jsonl\n')
    this.git('init','-q');this.git('remote','add','origin','https://host.invalid/team/app');this.git('add','.gitignore');this.git('commit','-qm','a')
    this.mac({busy:options.busy ?? 0})
    if(options.machines)this.machines(options.machines)
    this.settings={...(options.machines?{connector:join(this.tools,'connector.cjs')}:{}),...(options.allowed?this.permission():{})}
  }
  /** The fake tools, where a package manager puts the real ones. */
  install(folder:string):void {
    for(const file of ['typescript/bin/tsc','eslint/bin/eslint.js','vitest/vitest.mjs']) {
      const path=join(folder,'node_modules',file)
      mkdirSync(dirname(path),{recursive:true})
      writeFileSync(path,file.endsWith('.mjs')?`import {createRequire} from 'node:module'\nimport {fileURLToPath} from 'node:url'\nconst require=createRequire(import.meta.url),__dirname=fileURLToPath(new URL('./bin',import.meta.url))\n${TOOL.replace(/^#!.*\n/,'')}`:TOOL)
    }
  }
  git(...args:string[]):void {execFileSync('git',['-c','user.name=t','-c','user.email=t@t.invalid',...args],{cwd:this.project,stdio:'pipe'})}
  private permission():Pick<LoadSettings,'allowedProjects'> {return {allowedProjects:[{folder:this.project,origin:'https://host.invalid/team/app'}]}}

  // The queue

  /** What Apex does when the module is switched on, or when a new Apex starts after a crash. */
  async apex():Promise<void> {
    const file=await dispatcher(),every=this.options.pulse ?? 600_000
    this.gate.open=()=>undefined;this.gate.wait=Promise.resolve()
    const manager:LoadManager=this.manager=new LoadManager({
      dir:this.dir,settings:()=>this.settings,owners:()=>this.owners,heat:()=>'nominal',conversations:()=>({active:1,waiting:0}),
      changed:view=>{if(this.manager===manager)this.current=view},path:async()=>LOGIN,environment:this.env(),pulse:{every,misses:3,kill:300,restart:300},
      fork:async()=>{
        await (this.manager===manager?this.gate.wait:new Promise(()=>undefined))
        const child=this.queue=fork(join(this.dir,'shim.cjs'),[this.dir,file],{env:{PATH:LOGIN,HOME:this.root},stdio:['ignore','ignore','inherit','ipc']})
        return Object.assign(child,{postMessage:(message:unknown)=>{child.send(message as object,()=>undefined)}}) as unknown as DispatcherChild
      }
    })
    await manager.start()
    await this.ready()
  }
  private async ready():Promise<void> {await until('the queue reads this Mac',()=>this.current?.status==='on' && this.current.mac.busy!==null)}
  /** The queue dies and nothing replaces it before `queueUp`. */
  async queueKill():Promise<void> {
    this.gate.wait=new Promise(open=>{this.gate.open=open})
    const child=this.queue!,gone=new Promise(done=>child.once('exit',done))
    child.kill('SIGKILL');await gone
  }
  async queueUp():Promise<void> {this.gate.open();await this.ready()}
  queueSignal(signal:NodeJS.Signals):void {this.queue!.kill(signal)}
  get queuePid():number {return this.queue!.pid!}
  view():LoadView {return this.current!}
  waiting():number {return this.view().jobs.filter(job=>job.state==='waiting').length}
  allow():void {this.settings={...this.settings,...this.permission()};this.manager!.settingsChanged()}
  async switchOff():Promise<void> {await this.manager!.stop()}
  /** The side of Apex that guards the settings, on this queue. The user says yes, `asked` keeps what the dialog named. */
  async host(asked:string[]):Promise<LoadManagerHost> {
    const host=new LoadManagerHost({cores:10,enabled:()=>true,settings:()=>this.settings,save:next=>{this.settings=next},create:()=>this.manager!,changed:()=>undefined,project:loadProject,confirmProject:async project=>{asked.push(project.folder);return true}})
    await host.sync()
    return host
  }

  /** The state of this Mac from now on. */
  mac(next:{busy?:number;disk?:number;free?:number;pressure?:1|2|4}):void {
    const file=join(this.dir,'mac.json'),old=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):{busy:0,disk:200e9,free:60,pressure:1}
    writeFileSync(file,JSON.stringify({...old,...next}))
  }
  machines(next:FakeMachines):void {writeFileSync(join(this.tools,'machines.json'),JSON.stringify(next))}
  env(more:Record<string,string>={}):Record<string,string> {
    const {aloneAfter=45,tellAfter=30}=this.options
    return {PATH:`${join(this.dir,'bin')}:${LOGIN}`,HOME:this.root,USER:'t',LOGNAME:'t',LANG:'C.UTF-8',APEX_CONVERSATION:'conversation-1',APEX_LOAD_ALONE_AFTER:String(aloneAfter),APEX_LOAD_TELL_AFTER:String(tellAfter),...more}
  }
  plan(name:string,plan:Plan):string {
    writeFileSync(join(this.project,`plan-${name}.json`),JSON.stringify({...plan,path:this.env().PATH}))
    return `plan-${name}.json`
  }
  /** Starts a command as an engine does: found by name in PATH, its output on pipes, no terminal. */
  start(argv:string[],{env,cwd,input}:{env?:Record<string,string>;cwd?:string;input?:string}={}):Started {
    const began=Date.now(),child=spawn(argv[0],argv.slice(1),{cwd:cwd ?? this.project,env:this.env(env),stdio:'pipe'}),out:Buffer[]=[],err:Buffer[]=[]
    child.stdout.on('data',chunk=>out.push(chunk));child.stderr.on('data',chunk=>err.push(chunk))
    child.stdin.on('error',()=>undefined).end(input ?? '')
    const text=(parts:Buffer[])=>Buffer.concat(parts).toString('utf8')
    return {child,pid:child.pid!,err:()=>text(err),done:new Promise((resolve,reject)=>{
      child.on('error',reject)
      child.on('close',(code,signal)=>{resolve({code,signal,out:text(out),err:text(err),ms:Date.now()-began})})
    })}
  }
  /** `node node_modules/typescript/bin/tsc`, what npx, pnpm and `.bin/tsc` all end up starting. */
  argv(tool:Tool,name:string,plan:Plan={}):string[] {
    const path=(file:string)=>join(this.project,'node_modules',file),file=this.plan(name,plan)
    return tool==='tsc'?['node',path('typescript/bin/tsc'),'-p',file]:tool==='lintFix'?['node',path('eslint/bin/eslint.js'),'--fix','.','--config',file]:['node',path('vitest/vitest.mjs'),'run','--config',file]
  }
  tsc(name:string,plan:Plan={},{args=[],...more}:{args?:string[];env?:Record<string,string>;cwd?:string;input?:string}={}):Started {return this.start([...this.argv('tsc',name,plan),...args],more)}
  lintFix(name:string,plan:Plan={}):Started {return this.start(this.argv('lintFix',name,plan))}
  vitest(name:string,plan:Plan={},env:Record<string,string>={}):Started {return this.start(this.argv('vitest',name,plan),{env})}
  /** A process that holds these commands, as the engine of one conversation does, or of several with `''`. */
  engine(conversation:string,...commands:string[][]):ChildProcess {
    const child=spawn(process.execPath,['-e',`for(const [bin,...args] of JSON.parse(process.argv[1]))require('node:child_process').spawn(bin,args,{stdio:'pipe'});setInterval(()=>{},1000)`,JSON.stringify(commands)],{cwd:this.project,env:this.env(),stdio:'ignore'})
    this.owners.set(child.pid!,conversation);this.manager!.settingsChanged()
    return child
  }
  /** Apex stops the engine of a conversation idle for five minutes: it is no longer among the owners. */
  async idleStop(engine:ChildProcess):Promise<void> {
    engine.kill('SIGTERM')
    await until('the engine is gone',()=>engine.exitCode!==null || engine.signalCode!==null)
    this.owners.delete(engine.pid!);this.manager!.settingsChanged()
  }
  private processes():{pid:number;parent:number;args:string}[] {
    return execFileSync('ps',['-A','-ww','-o','pid=,ppid=,args='],{encoding:'utf8',maxBuffer:64*1024*1024}).split('\n').flatMap(line=>{const found=/^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);return found?[{pid:Number(found[1]),parent:Number(found[2]),args:found[3]}]:[]})
  }
  childOf(pid:number):number|undefined {return this.processes().find(one=>one.parent===pid)?.pid}

  // What happened

  private lines<T>(file:string):T[] {return existsSync(file)?readFileSync(file,'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line) as T):[]}
  log(name?:string):Line[] {return this.lines<Line>(join(this.project,'log.jsonl')).filter(line=>!name || line.name===name)}
  starts(name?:string):Line[] {return this.log(name).filter(line=>line.ev==='start')}
  calls():Call[] {return this.lines<Call>(join(this.tools,'calls.jsonl'))}
  runs():Call[] {return this.calls().filter(call=>call.verb==='run')}
  /** For the message of a case that fails. */
  story():string {
    const began=this.log()[0]?.at ?? 0
    return [`Commands: ${this.log().map(line=>`${line.ev} ${line.name} ${line.where} +${line.at-began}`).join(', ')}`,`Machines: ${this.runs().map(call=>call.args.slice(0,8).join(' ')).join(', ')}`,`View: ${JSON.stringify(this.current)}`].join('\n')
  }
  /** Stops what the case started, recognised by the name of its folder, with the children, and removes the folder. */
  async close():Promise<void> {
    this.gate.open()
    await this.manager?.stop()
    const list=this.processes(),wanted=new Set(list.filter(one=>one.args.includes(this.root)).map(one=>one.pid)),left=new Set(this.log().filter(line=>line.ev==='left').map(line=>line.child))
    for(const one of list)if(left.has(one.pid) && one.args==='sleep 60')wanted.add(one.pid)
    for(let more=true;more;){more=false;for(const one of list)if(wanted.has(one.parent) && !wanted.has(one.pid)){wanted.add(one.pid);more=true}}
    wanted.delete(process.pid)
    for(const pid of wanted)try{process.kill(pid,'SIGKILL')}catch{/* Already gone. */}
    await pause(100)
    rmSync(this.root,{recursive:true,force:true,maxRetries:5,retryDelay:100})
  }
}
