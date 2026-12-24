import {execFile} from 'node:child_process'
import {statfs} from 'node:fs/promises'
import {cpus,homedir} from 'node:os'
import {basename} from 'node:path'
import type {LoadOutside,LoadPressure} from '../../shared/loadManager'

export type Run=(bin:string,args:string[],timeout?:number)=>Promise<string|null>
/** Null when the program fails: a reading that failed is never a zero. */
/** Always in UTC: a process is known by its start, that must read the same after a journey or a change of clocks. */
export const run:Run=(bin,args,timeout=4000)=>new Promise(resolve=>execFile(bin,args,{timeout,maxBuffer:8*1024*1024,env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LC_ALL:'C',TZ:'UTC'}},(error,stdout)=>resolve(error?null:stdout)))

/** Idle and total time of each core since the start of the Mac. */
export type Ticks=readonly {idle:number;total:number}[]
export const readTicks=():Ticks=>cpus().map(({times})=>({idle:times.idle,total:times.idle+times.user+times.sys+times.nice+times.irq}))
export interface Busy {busy:number;fast?:{busy:number;cores:number}}
/** `fast`: number of performance cores, which macOS numbers last on Apple chips. */
export function busyBetween(before:Ticks,after:Ticks,fast=0):Busy|null {
  if(!before.length || before.length!==after.length)return null
  const each=after.map((core,i)=>{const total=core.total-before[i].total;return total>0?Math.min(1,Math.max(0,1-(core.idle-before[i].idle)/total)):null})
  if(each.some(value=>value===null))return null
  const sum=(values:(number|null)[]):number=>values.reduce<number>((all,value)=>all+(value ?? 0),0)
  return {busy:sum(each),...(fast>0 && fast<each.length?{fast:{busy:sum(each.slice(-fast)),cores:fast}}:{})}
}
/** Busy cores over about ten seconds. The first answer comes after one second, null before. */
export class CoreMeter {
  private samples:{at:number;ticks:Ticks}[]=[]
  constructor(private read:()=>Ticks=readTicks,private window=10_000) {}
  sample(now:number,fast=0):Busy|null {
    let ticks:Ticks
    try{ticks=this.read()}catch{return null}
    const last=this.samples.at(-1)
    // The Mac slept, or its cores changed: what was measured before says nothing about now.
    if(last && (now-last.at>this.window*3 || now<last.at || last.ticks.length!==ticks.length))this.samples=[]
    this.samples.push({at:now,ticks})
    while(this.samples.length>2 && now-this.samples[1].at>=this.window)this.samples.shift()
    const first=this.samples[0]
    return now-first.at<900?null:busyBetween(first.ticks,ticks,fast)
  }
}

/** Performance cores, or 0 on a Mac with one kind of core. */
export async function fastCores(read:Run=run):Promise<number> {
  const count=Number((await read('/usr/sbin/sysctl',['-n','hw.perflevel0.logicalcpu']))?.trim()),slow=Number((await read('/usr/sbin/sysctl',['-n','hw.perflevel1.logicalcpu']))?.trim())
  return count>0 && slow>0?count:0
}
export async function readMemory(read:Run=run):Promise<{memory:LoadPressure;freeMemory:number|null}> {
  const lines=(await read('/usr/sbin/sysctl',['-n','kern.memorystatus_vm_pressure_level','kern.memorystatus_level']))?.trim().split('\n') ?? []
  const free=lines.length===2 && /^\d{1,3}$/.test(lines[1])?Number(lines[1]):null
  return {memory:lines[0]==='1'?'normal':lines[0]==='2'?'warning':lines[0]==='4'?'critical':'unknown',freeMemory:free}
}
const AVAILABLE=`ObjC.import('Foundation');const r=$();$.NSURL.fileURLWithPath($.NSHomeDirectory()).getResourceValueForKeyError(r,'NSURLVolumeAvailableCapacityForImportantUsageKey',null);r.js`
/** What macOS can really give, caches and old snapshots included: `df` said 12 GB on a day it could free 33. */
export async function readFreeDisk(read:Run=run,home=homedir()):Promise<number|null> {
  const wide=(await read('/usr/bin/osascript',['-l','JavaScript','-e',AVAILABLE]))?.trim()
  if(wide && /^\d+$/.test(wide) && Number(wide)>0)return Number(wide)
  try{const disk=await statfs(home);return disk.bavail*disk.bsize}catch{return null}
}

export interface LoadProcess {
  pid:number;ppid:number
  /** Text of `ps`: with the pid, it names one process for ever. */
  started:string
  /** Processor seconds since its start. */
  cpu:number
  path:string
}
/** `12:34.56` or `1:02:03`. */
function seconds(text:string):number {return text.split(':').reduce((all,part)=>all*60+Number(part),0)}
export function processList(text:string):Map<number,LoadProcess> {
  const found=new Map<number,LoadProcess>()
  for(const line of text.split('\n')) {
    const match=/^\s*(\d+)\s+(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+([\d:.]+)\s+(.+)$/.exec(line)
    if(match)found.set(Number(match[1]),{pid:Number(match[1]),ppid:Number(match[2]),started:match[3].replace(/\s+/g,' '),cpu:seconds(match[4]),path:match[5].trim()})
  }
  return found
}
export async function readProcesses(read:Run=run):Promise<Map<number,LoadProcess>|null> {
  const text=await read('/bin/ps',['-A','-o','pid=,ppid=,lstart=,time=,comm='])
  const found=text?processList(text):null
  return found?.size?found:null
}
/** The first process of `wanted` met while climbing from `pid`, itself included. */
export function ancestor(pid:number,processes:ReadonlyMap<number,LoadProcess>,wanted:{has(pid:number):boolean}):number|undefined {
  let current:number|undefined=pid
  for(let depth=0;current && current>1 && depth<64;depth++) {
    if(wanted.has(current))return current
    current=processes.get(current)?.ppid
  }
  return undefined
}
/** Cores used by each process between two lists. A process born in between counts from its start. */
export function usedBetween(before:ReadonlyMap<number,LoadProcess>,after:ReadonlyMap<number,LoadProcess>,elapsedMs:number):Map<number,number> {
  const used=new Map<number,number>()
  if(elapsedMs<=0)return used
  for(const [pid,process] of after) {
    const old=before.get(pid),from=old?.started===process.started?old.cpu:0
    const cores=Math.max(0,process.cpu-from)*1000/elapsedMs
    if(cores>0)used.set(pid,cores)
  }
  return used
}
const SYSTEM=/^\/(?:System|usr\/(?:libexec|sbin|bin)|sbin|bin|Library\/Apple)\//
/**
 * Splits the use of the Mac by job (process trees of `roots`) and names what is left, heaviest first.
 * `owners`: engine process to conversation. A process that belongs to nobody known keeps its own name.
 */
export function shareUse(processes:ReadonlyMap<number,LoadProcess>,used:ReadonlyMap<number,number>,roots:ReadonlySet<number>,owners:ReadonlyMap<number,string>):{jobs:Map<number,number>;outside:LoadOutside[]} {
  const jobs=new Map<number,number>([...roots].map(root=>[root,0])),groups=new Map<string,LoadOutside>()
  for(const [pid,cores] of used) {
    const root=ancestor(pid,processes,roots)
    if(root!==undefined){jobs.set(root,(jobs.get(root) ?? 0)+cores);continue}
    const path=processes.get(pid)!.path,engine=ancestor(pid,processes,owners),conversationId=engine===undefined?undefined:owners.get(engine) || undefined
    const app=/\/([^/]+)\.app\//.exec(path)?.[1],system=conversationId===undefined && SYSTEM.test(path)
    const name=(conversationId===undefined && app?app:basename(path)).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,'').slice(0,60) || 'process'
    const key=`${conversationId ?? ''}\n${name}`,group=groups.get(key)
    if(group)group.cores+=cores
    else groups.set(key,{name,cores,system,...(conversationId===undefined?{}:{conversationId})})
  }
  return {jobs,outside:[...groups.values()].sort((a,b)=>b.cores-a.cores)}
}
