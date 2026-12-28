// Conversations the user asked Apex to restart every time it opens: one prompt each, once per process start.
import {randomUUID} from 'node:crypto'
import {
  LAUNCH_RELAUNCH_COOLDOWN_MS,LAUNCH_RELAUNCH_DELAY_MS,LAUNCH_RELAUNCH_STAGGER_MS,MAX_LAUNCH_RELAUNCH,MAX_LAUNCH_RELAUNCH_PROMPT,
  launchPrompt,launchRelaunchLabel,type LaunchRelaunchCode,type LaunchRelaunchConfig,type LaunchRelaunchOutcome
} from '../shared/launchRelaunch'
import type {LaunchView} from '../shared/localRoutines'
import type {RecoveryReasonCode,RecoveryRecord,RecoveryResult} from '../shared/recovery'
import {QuotaHeldError} from './limitManager'
import type {Store} from './store'

/** Reasons that clear by themselves or once the user signs in: tried again every 5 minutes, for a day at most. */
const RETRY_CODES=new Set<LaunchRelaunchCode>(['account_limited','account_signed_out','held_elsewhere','missing_session'])
const RETRY_MS=5*60_000
const MAX_RETRIES=288
/** Skipped because the conversation was already at work: nothing for the user to do. */
const HARMLESS_CODES=new Set<LaunchRelaunchCode>(['already_active','recovery_active','sent_recently'])

interface Deps {
  store:Store
  /** Same reasons Recovery uses: missing, signed out, limited, held elsewhere, archived, already active. */
  unavailable:(id:string)=>{code:RecoveryReasonCode;detail?:string}|undefined
  /** Never spend API credits unattended. */
  apiBilled:(id:string)=>boolean
  /** Permission rank of the conversation now. Undefined: not listed yet. */
  rank:(id:string)=>number|undefined
  recoveryPhase:(id:string)=>RecoveryRecord['phase']|undefined
  /** Recovery's queue: it waits for a batch started by the user or Agent Chat. */
  resumeRecovery:(ids:string[])=>Promise<RecoveryResult>
  send:(id:string,prompt:string,valid:()=>boolean)=>Promise<void>
  notice:(id:string,text:string)=>void
  unread:(id:string)=>void
  /** Last turn in the conversation: a relaunch the user already replaced by hand is not sent hours later. */
  lastActivity?:(id:string)=>number|undefined
  changed:()=>void
  /** False once Apex is quitting. */
  alive:()=>boolean
  now?:()=>number
  sleep?:(ms:number)=>Promise<void>
}

/** Conversations set to relaunch, oldest request first, capped. */
export function launchRelaunchTargets(store:Store):{id:string;config:LaunchRelaunchConfig}[] {
  return Object.entries(store.state.sessions)
    .flatMap(([id,rec])=>rec && !rec.deleted && rec.launchRelaunch?[{id,config:rec.launchRelaunch}]:[])
    .sort((a,b)=>a.config.addedAt-b.config.addedAt)
    .slice(0,MAX_LAUNCH_RELAUNCH)
}

/** How the last opening went for each of them, for the routines panel. */
export function launchViews(store:Store,title:(id:string)=>string|undefined):LaunchView[] {
  const english=store.state.prefs.language==='en'
  return launchRelaunchTargets(store).map(({id})=>{
    const last=store.state.launchRelaunch?.[id],reason=last && (last.phase==='skipped' || last.phase==='uncertain')?last.reason ?? 'send_unconfirmed':undefined
    const bad=!!reason && !HARMLESS_CODES.has(reason)
    return {id,title:title(id) ?? id,...(last?{at:last.at}:{}),health:!last?'new':bad?'bad':'ok',...(bad?{note:launchRelaunchLabel(reason,english)}:{})}
  })
}

/**
 * Turns relaunch on or off for conversations the caller already validated. Saved before returning, or rolled back.
 * An omitted prompt keeps the current one, with the lower rank of the two; an empty prompt restores the default.
 */
export function setLaunchRelaunch(store:Store,ids:readonly string[],enabled:boolean,rank:number,prompt?:string,now=Date.now()):void {
  if(prompt!==undefined && prompt.length>MAX_LAUNCH_RELAUNCH_PROMPT)throw Error(`Prompt de relance limité à ${MAX_LAUNCH_RELAUNCH_PROMPT} caractères.`)
  const unique=[...new Set(ids)]
  if(enabled) {
    const others=launchRelaunchTargets(store).filter(item=>!unique.includes(item.id)).length
    if(others+unique.length>MAX_LAUNCH_RELAUNCH)throw Error(`${MAX_LAUNCH_RELAUNCH} conversations relancées au maximum.`)
  }
  const before=new Map(unique.map(id=>[id,store.session(id).launchRelaunch]))
  const outcomes=store.state.launchRelaunch ? {...store.state.launchRelaunch} : undefined
  for(const id of unique) {
    const current=store.session(id).launchRelaunch,text=prompt===undefined?current?.prompt:prompt.trim()
    const kept=prompt===undefined && text?Math.min(current?.rank ?? rank,rank):rank
    store.patchSession(id,{launchRelaunch:enabled?{addedAt:current?.addedAt ?? now,...(text?{prompt:text}:{}),rank:kept}:undefined})
    if(!enabled && store.state.launchRelaunch?.[id]){const next={...store.state.launchRelaunch};delete next[id];store.state.launchRelaunch=next}
  }
  try {store.flush()}
  catch(error) {
    for(const [id,config] of before)store.patchSession(id,{launchRelaunch:config})
    store.state.launchRelaunch=outcomes
    throw error
  }
}

/**
 * Exactly once per process: a renderer reload or a second window never sends again, and a `sending` marker is
 * flushed before each send so a crash mid-send is never followed by a blind resend at the next launch.
 * Recovery owns interrupted work: a conversation it tracks is resumed through it, never sent a second prompt.
 */
export class LaunchRelaunch {
  private run?:Promise<void>
  constructor(private deps:Deps,readonly launchId:string=randomUUID()) {}
  private now():number {return this.deps.now?.() ?? Date.now()}
  private sleep(ms:number):Promise<void> {return this.deps.sleep?.(ms) ?? new Promise(resolve=>setTimeout(resolve,ms))}
  private get outcomes():Record<string,LaunchRelaunchOutcome> {return this.deps.store.state.launchRelaunch ??= {}}

  /** Idempotent: one dispatch per process start, whatever the number of boots, windows or reloads. */
  start():Promise<void> {
    return this.run ??= this.dispatch().catch(()=>undefined).then(()=>{void this.retry().catch(()=>undefined)})
  }

  /** A quota or sign-in problem at launch must not cost the whole session: still once per launch, only later. */
  private async retry():Promise<void> {
    for(let left=MAX_RETRIES;left>0 && this.deps.alive();left--) {
      await this.sleep(RETRY_MS)
      const waiting=launchRelaunchTargets(this.deps.store).filter(({id})=>{
        const last=this.outcomes[id]
        return last?.launchId===this.launchId && last.phase==='skipped' && !!last.reason && RETRY_CODES.has(last.reason)
          // The minute covers the skip notice itself.
          && (this.deps.lastActivity?.(id) ?? 0)<=last.at+60_000
      })
      if(!waiting.length)return
      for(const {id} of waiting) {
        const config=this.deps.store.session(id).launchRelaunch
        // Checked first: a conversation still blocked keeps its single notice.
        if(this.deps.alive() && config && !this.deps.unavailable(id))await this.relaunch(id,config)
      }
    }
  }

  private async dispatch():Promise<void> {
    // Set before ranks were kept: taken as set with today's permissions, once.
    for(const {id,config} of launchRelaunchTargets(this.deps.store)) {
      const rank=this.deps.rank(id)
      if(config.rank===undefined && rank!==undefined)this.deps.store.patchSession(id,{launchRelaunch:{...config,rank}})
    }
    const configured=new Set(launchRelaunchTargets(this.deps.store).map(item=>item.id))
    const stale=Object.keys(this.outcomes).filter(id=>!configured.has(id))
    for(const id of stale)delete this.outcomes[id]
    if(stale.length)this.deps.store.save()
    if(!configured.size)return
    await this.sleep(LAUNCH_RELAUNCH_DELAY_MS)
    const interrupted:Promise<unknown>[]=[]
    // Re-read after the delay: the user may have turned one off meanwhile.
    for(const {id} of launchRelaunchTargets(this.deps.store)) {
      if(!this.deps.alive())return
      const config=this.deps.store.session(id).launchRelaunch
      if(!config || this.deps.store.session(id).deleted || this.outcomes[id]?.launchId===this.launchId)continue
      // Recovery has its own queue: the others do not wait for it.
      if(this.deps.recoveryPhase(id)==='pending')interrupted.push(this.relaunch(id,config))
      else if(await this.relaunch(id,config))await this.sleep(LAUNCH_RELAUNCH_STAGGER_MS)
    }
    await Promise.all(interrupted)
  }

  private async relaunch(id:string,config:LaunchRelaunchConfig):Promise<boolean> {
    const previous=this.outcomes[id],now=this.now()
    // Restart loops: a conversation dispatched moments ago, by this feature or Recovery, is not dispatched again.
    const recent=!!previous && previous.phase!=='skipped' && now>=previous.at && now-previous.at<LAUNCH_RELAUNCH_COOLDOWN_MS
    const phase=this.deps.recoveryPhase(id)
    // Interrupted while working (even mid-relaunch: the turn did start): Recovery continues it, never a second prompt.
    if(phase==='pending')return recent?this.skip(id,'sent_recently'):this.resumeInterrupted(id)
    if(phase==='working')return this.skip(id,'already_active')
    if(phase)return this.skip(id,'recovery_active')
    if(previous?.phase==='sending')return this.skip(id,'closed_during_send')
    if(recent)return this.skip(id,'sent_recently')
    const blocked=this.deps.unavailable(id)
    if(blocked)return this.skip(id,blocked.code,blocked.detail)
    if(this.deps.apiBilled(id))return this.skip(id,'api_billed')
    // Same rule as routines: a text set with fewer rights never runs with more.
    if(config.rank!==undefined && (this.deps.rank(id) ?? 0)>config.rank)return this.skip(id,'permissions_widened')
    if(!this.save(id,{launchId:this.launchId,phase:'sending',at:now}))return this.skip(id,'save_failed')
    this.deps.changed()
    try {
      await this.deps.send(id,launchPrompt(config.prompt),()=>this.deps.alive())
    } catch(error) {
      if(error instanceof QuotaHeldError)return this.skip(id,'account_limited')
      this.save(id,{launchId:this.launchId,phase:'uncertain',at:this.now(),reason:'send_unconfirmed',detail:error instanceof Error?error.message.slice(0,300):String(error).slice(0,300)})
      this.surface(id,'send_unconfirmed')
      return false
    }
    this.save(id,{launchId:this.launchId,phase:'sent',at:this.now()})
    this.deps.changed()
    return true
  }

  /** The conversation was interrupted when Apex closed: continue it through Recovery, which records the result. */
  private async resumeInterrupted(id:string):Promise<boolean> {
    let result:RecoveryResult|undefined
    try {result=await this.deps.resumeRecovery([id])} catch {result=undefined}
    if(!this.deps.alive())return false
    if(!result || (!result.started && !result.awaiting))return this.skip(id,'recovery_active')
    this.save(id,{launchId:this.launchId,phase:'resumed',at:this.now()})
    this.deps.changed()
    return true
  }

  private skip(id:string,reason:LaunchRelaunchCode,detail?:string):false {
    this.save(id,{launchId:this.launchId,phase:'skipped',at:this.now(),reason,...(detail?{detail:detail.slice(0,300)}:{})})
    this.surface(id,reason)
    return false
  }

  /** Never silent: a notice in the conversation, unread when the user should look, and the saved outcome. */
  private surface(id:string,reason:LaunchRelaunchCode):void {
    const english=this.deps.store.state.prefs.language==='en'
    try {this.deps.notice(id,`${english?'Not relaunched at Apex launch: ':'Pas relancée au lancement d’Apex : '}${launchRelaunchLabel(reason,english)}`)} catch {/* the outcome stays readable */}
    if(reason!=='missing_session' && reason!=='archived' && reason!=='sent_recently')try {this.deps.unread(id)} catch {/* best effort */}
    this.deps.changed()
  }

  private save(id:string,outcome:LaunchRelaunchOutcome):boolean {
    const previous=this.outcomes[id]
    this.outcomes[id]=outcome
    try {this.deps.store.flush();return true}
    catch {
      if(previous)this.outcomes[id]=previous;else delete this.outcomes[id]
      return false
    }
  }
}
