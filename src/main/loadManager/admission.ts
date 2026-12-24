import type {LoadHeat,LoadMac,LoadPlace,LoadPressure,LoadReason,LoadSettings} from '../../shared/loadManager'
import {loadMargin} from '../../shared/loadManager'
import type {LoadCommand} from './kinds'

/** One command in the queue, from the request to its end. */
export interface QueueJob extends LoadCommand {
  id:string
  askedAt:number
  state:'waiting'|'running'
  place?:LoadPlace
  /** Places held since the answer, until the end. */
  granted?:number
  startedAt?:number
  /** Cores measured over the last reading. Null: not measured yet. */
  used?:number|null
  /** Holds nothing any more: it computed nothing for minutes. */
  idle?:boolean
  /** Why it must stay on this Mac, when its kind alone does not say so. */
  stay?:Extract<LoadReason,'project-not-allowed'|'has-secret'|'kind-stays-here'>
  /** The machine that ran this project last: its files are already there. */
  usual?:string
  /** Machines that refused or lost it, until when. */
  avoid?:Readonly<Record<string,number>>
  /** The user or the agent asked for this Mac. */
  macOnly?:boolean
}
export interface MacReading extends Omit<LoadMac,'margin'> {
  /** Part of `busy` used by the queue's own commands during the same seconds, those that ended included. */
  queued:number
  /** Percent of memory macOS calls free. */
  freeMemory:number|null
  /** What holds the cores when it is not the queue, for the view. */
  cause?:string
}
export interface QueueMachine {id:string;state:'ready'|'starting'|'silent'|'gone';places:number;free:number}
export interface AdmissionInput {
  /** Every job, waiting or running, in any order. */
  jobs:readonly QueueJob[]
  mac:MacReading
  machines:readonly QueueMachine[]
  settings?:Pick<LoadSettings,'margin'>
  now:number
}
export interface AdmissionStart {id:string;place:LoadPlace;places:number;reason?:LoadReason}
export interface AdmissionWait {reason:LoadReason;ahead:number;cause?:string}
export interface Admission {starts:AdmissionStart[];waits:Map<string,AdmissionWait>}

export const OTHER_MACHINE_AFTER=5_000,MAC_AFTER=20_000,MARGIN_AFTER=600_000
const GB=1e9,DISK_LOW=20*GB,DISK_STOP=10*GB
const FREE_FAST=0.5,FREE_MEMORY=20,JOBS_UNDER_WARNING=3
/** Room a small command leaves behind it on this Mac before it is kept away from the machines. */
const SMALL_SPARE=2
const BUILDS=new Set<string>(['web-build','solidity','other-build'])

const holds=(job:QueueJob):number=>job.idle?Math.max(0,job.used ?? 0):Math.max(job.granted ?? 0,job.used ?? 0)
interface MacRoom {free:number;reason:LoadReason}

/** What stops every start on this Mac, or only a second one, whatever the cores say. */
function held(job:QueueJob,here:readonly QueueJob[],memory:LoadPressure,heat:LoadHeat,freeMemory:number|null,disk:number|null):LoadReason|null {
  const running=here.filter(other=>!other.idle)
  if(memory==='critical')return 'memory'
  if(heat==='critical')return 'heat'
  if(BUILDS.has(job.kind) && disk!==null) {
    if(disk<DISK_STOP)return 'disk'
    if(disk<DISK_LOW && running.some(other=>BUILDS.has(other.kind)))return 'disk'
  }
  if(!running.length)return null
  if(heat==='serious')return 'heat'
  // A warning alone lasted for hours with 40 % free and left one command running and sixteen waiting.
  if((freeMemory!==null && freeMemory<FREE_MEMORY) || (memory==='warning' && running.length>=JOBS_UNDER_WARNING))return 'memory'
  return null
}
/**
 * Who starts now, where and with how many places, and why the others wait. Pure: one call decides for every waiting
 * command, oldest first, and takes the places of each start at once, so twenty requests of the same second cannot
 * pass together. A waiting command reserves one destination only: the others stay open to younger ones.
 */
export function admit({jobs,mac,machines,settings,now}:AdmissionInput):Admission {
  const starts:AdmissionStart[]=[],waits=new Map<string,AdmissionWait>()
  const here=jobs.filter(job=>job.state==='running' && job.place==='mac')
  const limit=mac.cores-loadMargin(mac.cores,settings)
  const others=mac.busy===null?null:Math.max(0,mac.busy-mac.queued)
  const free=new Map(machines.map(machine=>[machine.id,machine.state==='ready'?Math.max(0,machine.free):0]))
  const reserved=new Set<LoadPlace>()
  const waiting=jobs.filter(job=>job.state==='waiting').sort((a,b)=>a.askedAt-b.askedAt || (a.id<b.id?-1:1))

  const room=(need:number):MacRoom=>{
    const ours=here.reduce((sum,job)=>sum+holds(job),0),active=here.some(job=>!job.idle)
    // Nothing measured yet, or the reading failed: one command at a time, never "the Mac is free".
    if(others===null)return {free:active?0:need,reason:'mac-busy'}
    const left=limit-others-ours,taken=others+need>limit
    // Two kinds of cores: the Mac feels slow as soon as the fast ones are full, whatever the others do.
    const fastFull=!!mac.fast && mac.fast.cores-mac.fast.busy<FREE_FAST
    return {free:fastFull?0:Math.floor(left+1e-6),reason:taken || (fastFull && !active)?'mac-taken':'mac-busy'}
  }
  waiting.forEach((job,ahead)=>{
    const since=now-job.askedAt,stays=job.macOnly || !job.mayLeave || !!job.stay
    // On a small Mac the smallest size of a kind can be more than what the margin ever leaves: macOS alone uses a part of a core.
    const need=Math.min(job.smallest,Math.max(1,limit-1))
    const ready=machines.filter(machine=>machine.state==='ready' && !((job.avoid?.[machine.id] ?? 0)>now))
    const start=(place:LoadPlace,places:number,reason?:LoadReason):void=>{
      starts.push({id:job.id,place,places,...(reason?{reason}:{})})
      if(place==='mac')here.push({...job,state:'running',place,granted:places,used:0})
      else free.set(place.slice(8),(free.get(place.slice(8)) ?? 0)-places)
    }
    const stop=held(job,here,mac.memory,mac.heat,mac.freeMemory,mac.freeDiskBytes),space=room(need)
    const onMac=(spare=0):boolean=>{
      if(stop || reserved.has('mac') || space.free<need+spare)return false
      start('mac',Math.min(job.places,space.free-spare),stayReason)
      return true
    }
    const stayReason:LoadReason|undefined=job.stay ?? (job.mayLeave || !ready.length?undefined:'kind-stays-here')
    const wait=(place:LoadPlace,reason:LoadReason):void=>{
      // Only a full disk holds this one: what is behind it needs no disk and goes on.
      if(reason!=='disk')reserved.add(place)
      waits.set(job.id,{reason,ahead,...(reason==='mac-taken' && mac.cause?{cause:mac.cause}:{})})
    }
    const macReason=():LoadReason=>stop ?? (space.free>=need && reserved.has('mac')?'behind-others':space.reason)

    if(!stays && ready.length) {
      if(job.small && onMac(SMALL_SPARE))return
      const usual=ready.find(machine=>machine.id===job.usual)
      const freest=[...ready].sort((a,b)=>(free.get(b.id) ?? 0)-(free.get(a.id) ?? 0))
      const preferred=usual ?? freest[0]
      for(const machine of since>=OTHER_MACHINE_AFTER?[preferred,...freest.filter(other=>other!==preferred)]:[preferred]) {
        const place:LoadPlace=`machine:${machine.id}`,left=free.get(machine.id) ?? 0
        if(reserved.has(place) || left<Math.min(job.smallest,machine.places))continue
        start(place,Math.min(job.places,left))
        return
      }
      if(since>=MAC_AFTER && onMac())return
      const place:LoadPlace=`machine:${preferred.id}`
      wait(place,reserved.has(place) && (free.get(preferred.id) ?? 0)>=job.smallest?'behind-others':'machines-full')
      return
    }
    if(onMac())return
    // Something else has held this Mac for ten minutes, nothing of ours runs and there is nowhere else to go, for a
    // command that may leave as well: the oldest goes alone, at its smallest.
    if(!stop && !reserved.has('mac') && since>=MARGIN_AFTER && !here.some(other=>!other.idle)) {
      start('mac',need,'started-in-margin')
      return
    }
    // A machine has room and only a permission or a key keeps this command here: that is the useful thing to say.
    const couldLeave=!!job.stay && ready.some(machine=>(free.get(machine.id) ?? 0)>=job.smallest)
    wait('mac',couldLeave?job.stay!:macReason())
  })
  return {starts,waits}
}
