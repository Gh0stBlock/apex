// How often an account's usage is read. A read by a starting engine costs seconds of processor time, so an account far
// from its limit is read less often; within reach of the reserve, or when anything is unknown, the pace stays full.

import {FIVE_HOUR_RESERVE_PERCENT,OTHER_WINDOW_RESERVE_PERCENT,quotaWindows} from '../shared/quota'
import type {Account} from '../shared/types'

/** Between two reads of an account at work, and of one at rest. */
export const WORKING_PACE_MS=40_000,RESTING_PACE_MS=60_000
const SLOWEST_WORKING_MS=180_000,SLOWEST_RESTING_MS=10*60_000
/** Points before the reserve under which the pace is always full. */
const NEAR_POINTS=15
const RESET_RETRY_MS=30_000,SLOWEST_RESET_RETRY_MS=5*60_000

/** Points of quota left before Apex pauses or moves work off this account. Zero when that is not known. */
export function reserveMargin(account:Account,now:number):number {
  const usage=account.usage
  if(!usage?.updatedAt || (usage.status!=='allowed' && usage.status!=='observed') || usage.modelRejections?.length)return 0
  const windows=quotaWindows(account,now)
  if(!windows.length || windows.some(window=>window.remainingPercent===null || window.usedPercent===null))return 0
  return Math.max(0,Math.min(...windows.map(window=>(window.label==='5h'?FIVE_HOUR_RESERVE_PERCENT:OTHER_WINDOW_RESERVE_PERCENT)-window.usedPercent!)))
}

export class UsagePace {
  private seen=new Map<string,{at:number;margin:number;pointsPerMinute:number}>()
  private resets=new Map<string,{updatedAt:number;attempts:number;at:number}>()

  /** `cheap`: an engine already running answers, so there is nothing to spare. */
  due(account:Account,{working,cheap}:{working:boolean;cheap:boolean},now=Date.now()):boolean {
    const updatedAt=account.usage?.updatedAt
    return !updatedAt || now-updatedAt>=this.interval(account,working,cheap,now)
  }

  private interval(account:Account,working:boolean,cheap:boolean,now:number):number {
    const full=working?WORKING_PACE_MS:RESTING_PACE_MS,margin=reserveMargin(account,now),speed=this.speed(account,margin)
    if(cheap || margin<=NEAR_POINTS)return full
    if(!working)return Math.max(full,Math.min(SLOWEST_RESTING_MS,margin*12_000))
    // A quarter of the time left at the speed last seen, and never more than four seconds per point left.
    return Math.max(full,Math.min(SLOWEST_WORKING_MS,margin*4_000,margin/speed*60_000/4))
  }

  /** Points used per minute between the last two different reads, at least one. */
  private speed(account:Account,margin:number):number {
    const at=account.usage?.updatedAt ?? 0,last=this.seen.get(account.id)
    if(last?.at===at)return last.pointsPerMinute
    const pointsPerMinute=last && at>last.at?Math.max(1,(last.margin-margin)/((at-last.at)/60_000)):1
    this.seen.set(account.id,{at,margin,pointsPerMinute})
    return pointsPerMinute
  }

  /** A window reopened since the last read: read again soon, but a read that keeps failing is not repeated for ever. */
  resetDue(account:Account,now=Date.now()):boolean {
    const usage=account.usage
    if(!usage)return false
    const times=[usage.fiveHour?.resetsAt,usage.sevenDay?.resetsAt,...(usage.scoped?.map(window=>window.resetsAt) ?? []),usage.resetsAt]
    if(!times.some(time=>typeof time==='number' && Number.isFinite(time) && time>0 && time*1000<=now && time*1000>usage.updatedAt))return false
    const last=this.resets.get(account.id),same=last?.updatedAt===usage.updatedAt?last:undefined
    if(same && now-same.at<Math.min(SLOWEST_RESET_RETRY_MS,RESET_RETRY_MS*2**(same.attempts-1))-1000)return false
    this.resets.set(account.id,{updatedAt:usage.updatedAt,attempts:(same?.attempts ?? 0)+1,at:now})
    return true
  }
}
