// The one clock for routines: Apex sends each prompt itself, so an engine restart, an update or a sleep never loses one.
import {randomBytes,randomUUID} from 'node:crypto'
import {copyFileSync,existsSync,readFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {writeJsonAtomic} from './atomicFile'
import {
  MAX_ROUTINE_PROMPT,MAX_ROUTINE_RUNS,MAX_ROUTINES,ROUTINE_LONG_MS,dueSlot,nextSlot,parseSchedule,routineHealth,routineOpen,routinePrompt,
  routineVerdict,savedRoutine,savedServices,type LaunchView,type LocalRoutine,type RoutineRun,type RoutinesView,type RoutineView,type ServiceName
} from '../shared/localRoutines'
import {RECOVERY_REASON_LABELS,type RecoveryReasonCode,type RecoveryRecord} from '../shared/recovery'
import type {Item,SessionSummary} from '../shared/types'

const TICK_MS=30_000
const MINUTE=60_000
/** Idle this long without the last line: the run ended without a verdict. Longer while background work may still report it. */
const SILENT_MS=15*MINUTE
const SILENT_BACKGROUND_MS=60*MINUTE
const LATE_VERDICT_MS=12*60*MINUTE
const MAX_TRIES=3
const DAY_MS=24*60*MINUTE

interface Deps {
  path:string
  english:()=>boolean
  summary:(id:string)=>SessionSummary|undefined
  deleted:(id:string)=>boolean
  /** Agent Chat or locked conversations are never driven by another one, nor by a routine. */
  locked:(id:string)=>boolean
  apiBilled:(id:string)=>boolean
  rank:(summary:SessionSummary)=>number
  /** Permission prompt, prepared mission: something only the user can release. */
  held:(id:string)=>boolean
  unavailable:(id:string)=>{code:RecoveryReasonCode}|undefined
  online:()=>boolean
  /** True when Apex would only park a prompt until the quota reserve reopens. A routine waits here instead, where it is checked again before it goes out. */
  reserved:(id:string)=>boolean
  /** The conversation's newest items, as many as Apex keeps. */
  items:(id:string)=>Promise<readonly Item[]>
  send:(id:string,text:string,valid:()=>boolean)=>Promise<void>
  recoveryPhase:(id:string)=>RecoveryRecord['phase']|undefined
  recoveryBusy:()=>boolean
  resumeRecovery:(id:string)=>Promise<unknown>
  launch:()=>LaunchView[]
  notify:(id:string,title:string,body:string)=>void
  changed:(view:RoutinesView)=>void
  /** False once Apex is quitting. */
  alive:()=>boolean
  now?:()=>number
}

export interface RoutineInput {name:string;targetId:string;prompt:string;cron?:string;at?:number;until?:number;enabled?:boolean}
interface Waiting {slot:number;since:number;note:string;queued?:boolean;refused?:boolean;told?:boolean}
type Words=[fr:string,en:string]
const FIRST:Words=['Le travail interrompu de cette conversation reprend d’abord.','This conversation’s interrupted work resumes first.']

const busy=(summary:SessionSummary)=>summary.status==='running' || summary.status==='starting' || summary.status==='waiting' || summary.transition==='switching'

export class LocalRoutines {
  private routines:LocalRoutine[]=[]
  private problem?:string
  private timer?:NodeJS.Timeout
  private ticking=false
  private published=''
  /** One send at a time per conversation. */
  private readonly inflight=new Map<string,Promise<void>>()
  private readonly waiting=new Map<string,Waiting>()
  private readonly tries=new Map<string,number>()
  private readonly errors=new Map<string,string>()
  /** Run code: since when its conversation has been idle. */
  private readonly idle=new Map<string,number>()
  /** Run code: conversation activity already read without finding a verdict. */
  private readonly read=new Map<string,number>()
  private readonly told=new Set<string>()
  /** Run code: its routine was switched off before the prompt left. */
  private readonly stopped=new Set<string>()
  /** Run code: its normal result was already kept out of notifications. */
  private readonly quieted=new Set<string>()
  /** Conversations whose interrupted work this process already asked Recovery to continue. */
  private readonly recovered=new Set<string>()
  constructor(private readonly deps:Deps) {this.load()}

  private now():number {return this.deps.now?.() ?? Date.now()}
  private say([fr,en]:Words):string {return this.deps.english()?en:fr}

  /** An unreadable file or entry is kept aside and reported, never dropped in silence. */
  private load():void {
    if(!existsSync(this.deps.path))return
    let entries:unknown[]|undefined
    try {
      const raw=JSON.parse(readFileSync(this.deps.path,'utf8')) as {routines?:unknown}
      if(Array.isArray(raw?.routines))entries=raw.routines
    } catch {/* reported below */}
    const ids=new Set<string>()
    for(const entry of entries ?? []) {
      const routine=savedRoutine(entry)
      if(!routine || ids.has(routine.id) || this.routines.length>=MAX_ROUTINES)continue
      ids.add(routine.id)
      // Never armed yet, or the clock moved back: start from now instead of firing an old slot or staying silent.
      if(!routine.after || routine.after>this.now())routine.after=this.now()
      this.routines.push(routine)
    }
    const lost=entries?entries.length-this.routines.length:0
    if(entries && !lost)return
    try {copyFileSync(this.deps.path,`${this.deps.path}.unreadable-${this.now()}`)} catch {/* the message below still shows */}
    this.problem=entries?this.say([`${lost} routine(s) illisible(s), gardée(s) à part. Recrée-les.`,`${lost} unreadable routine(s), kept aside. Set them again.`])
      :this.say(['Le fichier des routines est illisible, il est gardé à part. Recrée-les.','The routines file is unreadable and kept aside. Set them again.'])
  }

  /** Read each time, so an edit shows without a restart. Only labels: a missing or broken file changes nothing else. */
  private names():ServiceName[] {
    try {return savedServices(JSON.parse(readFileSync(join(dirname(this.deps.path),'services.json'),'utf8')))} catch {return []}
  }

  /** Saved before anything is sent. A failed write restores memory and throws, so nothing goes out unrecorded. */
  private commit(change:()=>void):void {
    const before=structuredClone(this.routines)
    try {change();writeJsonAtomic(this.deps.path,{version:1,routines:this.routines},{durable:true,mkdir:true})}
    catch(error) {this.routines=before;throw error}
  }
  /** False when the routine or the run was removed or replaced while the caller was awaiting. */
  private current(routine:LocalRoutine,run:RoutineRun):boolean {return this.routines.includes(routine) && routine.runs.includes(run)}

  /** Called once launch relaunch has settled: interrupted work and startup prompts always go first. */
  start():void {
    if(this.timer || !this.deps.alive())return
    if(this.problem)this.deps.notify('',this.say(['Routines','Routines']),this.problem)
    this.timer=setInterval(()=>{void this.tick()},TICK_MS)
    this.timer.unref?.()
    void this.tick()
  }
  dispose():void {clearInterval(this.timer);this.timer=undefined}
  /** Sends still in progress. */
  async settled():Promise<void> {await Promise.all(this.inflight.values())}

  async tick():Promise<void> {
    if(this.ticking || !this.deps.alive())return
    this.ticking=true
    try {
      for(const routine of [...this.routines])try {await this.check(routine)} catch {/* read again at the next tick */}
      if(this.deps.alive())this.dispatch()
    } finally {this.ticking=false;this.publish()}
  }

  /** Closes the last run from the conversation itself. `turn-done` is not used: other turns emit it too. */
  private async check(routine:LocalRoutine):Promise<void> {
    const run=routine.runs.at(-1),id=routine.targetId
    if(!run)return
    const summary=this.deps.summary(id)
    if(!routineOpen(run)) {
      if(!run.noVerdict || !summary || this.inflight.has(id) || busy(summary) || this.now()-(run.endedAt ?? 0)>LATE_VERDICT_MS || this.read.get(run.code)===summary.lastActivityAt)return
      const activity=summary.lastActivityAt,late=routineVerdict(await this.deps.items(id),run.code)
      if(late && this.current(routine,run))this.finish(routine,run,late.ok,late.note)
      this.read.set(run.code,activity)
      return
    }
    const paused=!!summary && this.paused(summary)
    if(this.now()-run.at>=ROUTINE_LONG_MS)this.tell(run.code,routine,this.say(paused?RECOVERY_REASON_LABELS.account_limited:['Toujours en cours après 6 h.','Still running after 6 h.']))
    if(this.inflight.has(id))return
    if(summary && (busy(summary) || paused || this.deps.held(id))){this.idle.delete(run.code);return}
    await this.settle(routine,run,summary)
  }

  private async settle(routine:LocalRoutine,run:RoutineRun,summary:SessionSummary|undefined):Promise<void> {
    const id=routine.targetId,activity=summary?.lastActivityAt,since=this.idle.get(run.code) ?? this.now()
    const expired=this.now()-since>=(summary?.background?.count?SILENT_BACKGROUND_MS:SILENT_MS)
    let items:readonly Item[]|undefined
    // Nothing new since the last read: no need to load a long history again, except once more before giving up.
    if(run.state==='sending' || expired || activity===undefined || this.read.get(run.code)!==activity) {
      try {items=await this.deps.items(id)} catch {/* read again at the next tick */}
      if(!this.deps.alive() || !this.current(routine,run))return
      if(items && activity!==undefined)this.read.set(run.code,activity)
    }
    const verdict=items && routineVerdict(items,run.code)
    if(verdict){this.arrived(routine);return this.finish(routine,run,verdict.ok,verdict.note)}
    if(run.state==='sending') {
      // Unknown is neither sent nor lost: only the conversation itself can tell.
      if(!items) {
        if(this.now()-run.at>=ROUTINE_LONG_MS)this.finish(routine,run,false,this.say(['Envoi impossible à vérifier : conversation illisible.','Could not check the send: the conversation is unreadable.']))
        return
      }
      if(!items.some(item=>item.kind==='user' && item.text.includes(run.code)))return this.unsent(routine,run)
      this.arrived(routine)
      this.commit(()=>{run.state='running'})
    }
    if(!run.resumed && !this.gate(routine)?.refused && this.recovering(id)) {
      this.idle.delete(run.code)
      if(this.recovered.has(id))this.commit(()=>{run.resumed=true})
      return
    }
    this.idle.set(run.code,since)
    if(expired)this.finish(routine,run,false,this.say(['Terminée sans verdict.','Ended without a verdict.']),true)
  }

  /**
   * Work a crash cut short in this conversation goes first, through Recovery, once: it resumes by itself only after an
   * update. True while the routine has to wait for it. If Recovery cannot continue it, the routine goes out anyway.
   */
  private recovering(id:string):boolean {
    const phase=this.deps.recoveryPhase(id)
    if(phase!=='pending' && phase!=='resuming'){this.recovered.delete(id);return false}
    if(this.deps.recoveryBusy())return true
    if(phase!=='pending' || this.recovered.has(id) || this.deps.unavailable(id))return false
    this.recovered.add(id)
    void this.deps.resumeRecovery(id).catch(()=>undefined)
    return true
  }

  private finish(routine:LocalRoutine,run:RoutineRun,ok:boolean,note?:string,noVerdict=false,key=`${run.code}:${noVerdict}`):void {
    this.commit(()=>{
      run.state=ok?'ok':'ko';run.endedAt=this.now()
      if(note)run.note=note;else delete run.note
      if(noVerdict)run.noVerdict=true;else delete run.noVerdict
    })
    this.idle.delete(run.code);this.errors.delete(run.code);this.tries.delete(routine.id);this.waiting.delete(routine.id)
    if(ok)this.read.delete(run.code)
    else if(!noVerdict || routine.runs.at(-2)?.noVerdict)this.tell(key,routine,note || this.say(['Échec sans raison donnée.','Failed, no reason given.']))
  }

  /** The conversation proves the prompt never arrived: the slot becomes due again, a few times. */
  private unsent(routine:LocalRoutine,run:RoutineRun):void {
    if(this.stopped.has(run.code)){this.errors.delete(run.code);return this.commit(()=>{routine.runs=routine.runs.filter(item=>item!==run)})}
    const tries=(this.tries.get(routine.id) ?? 0)+1,reason=this.errors.get(run.code) ?? this.say(['Apex a fermé pendant l’envoi.','Apex closed during the send.'])
    if(tries>=MAX_TRIES || dueSlot({...routine,after:run.slot-1},this.now())===undefined) {
      return this.finish(routine,run,false,this.say([`Non envoyée : ${reason}`,`Not sent: ${reason}`]).slice(0,200),false,`${routine.id}:wait`)
    }
    this.tries.set(routine.id,tries);this.errors.delete(run.code)
    this.commit(()=>{routine.runs=routine.runs.filter(item=>item!==run);routine.after=run.slot-1})
  }

  /** Apex holds a prompt until the quota reopens, or the limit has not reset yet. A past limit does not count: the next send clears it. */
  private paused(summary:SessionSummary):boolean {return !!summary.limit && (summary.limit.autoResume===true || (summary.limit.resetsAt ?? 0)*1000>this.now())}

  /** Why this routine cannot be sent now. Background work and engine timers do not count: a desk keeps some all day. */
  private gate(routine:LocalRoutine):{note:Words;refused?:boolean}|undefined {
    const id=routine.targetId,summary=this.deps.summary(id)
    if(this.deps.deleted(id))return {note:['Conversation supprimée.','Conversation deleted.'],refused:true}
    if(!summary)return {note:RECOVERY_REASON_LABELS.missing_session}
    if(summary.archived)return {note:RECOVERY_REASON_LABELS.archived,refused:true}
    if(this.deps.locked(id))return {note:['Conversation verrouillée.','Conversation locked.'],refused:true}
    if(this.deps.apiBilled(id))return {note:['Compte facturé à l’usage : jamais utilisé par une routine.','API-billed account: never used by a routine.'],refused:true}
    if(this.deps.rank(summary)>routine.rank)return {note:['Les permissions de la conversation ont été élargies depuis. Réactive la routine pour confirmer.','The conversation was given wider permissions since. Switch the routine back on to confirm.'],refused:true}
    if(!this.deps.online())return {note:['Pas de réseau.','No network.']}
    if(this.paused(summary) || this.deps.reserved(id))return {note:RECOVERY_REASON_LABELS.account_limited}
    const reason=this.deps.unavailable(id)
    if(reason && reason.code!=='already_active')return {note:RECOVERY_REASON_LABELS[reason.code]}
    if(busy(summary) || summary.scheduledAccountId || summary.pendingMessages?.queued || this.deps.held(id))return {note:RECOVERY_REASON_LABELS.already_active}
    return undefined
  }

  private dispatch():void {
    const now=this.now()
    // One-shots first (a desk's own next step), then the oldest slot.
    const due=this.routines.flatMap(routine=>{const slot=routine.enabled?dueSlot(routine,now):undefined;return slot===undefined?[]:[{id:routine.id,once:routine.at!==undefined,slot}]})
      .sort((a,b)=>Number(b.once)-Number(a.once) || a.slot-b.slot)
    // Kept during its own send: if the prompt does not leave, it has been late since the first attempt.
    for(const id of this.waiting.keys())if(!due.some(item=>item.id===id) && !this.routines.some(item=>item.id===id && routineOpen(item.runs.at(-1))))this.waiting.delete(id)
    for(const {id,slot} of due) {
      // Looked up each time: a failed write replaces the objects.
      const routine=this.routines.find(item=>item.id===id),since=this.waiting.get(id)?.since ?? now
      if(routine)try {this.sendOrWait(routine,slot,now)} catch {/* nothing sent: the slot is still due at the next tick */
        const note=this.say(['Impossible d’enregistrer la routine. Rien n’a été envoyé.','Could not save the routine. Nothing was sent.'])
        this.waiting.set(id,{slot,since,note})
        this.tell(`${id}:save`,routine,note)
      }
    }
  }

  private sendOrWait(routine:LocalRoutine,slot:number,now:number):void {
    const wait=this.waiting.get(routine.id),target=routine.targetId
    if(wait && wait.slot!==slot && !routine.runs.some(item=>item.slot===wait.slot)) {
      // Its next slot arrived first: this one is recorded as missed, so the history never hides it.
      const missed:RoutineRun={slot:wait.slot,code:this.code(),state:'ko',at:now,endedAt:now,note:this.say([`Non envoyée : ${wait.note}`,`Not sent: ${wait.note}`]).slice(0,200)}
      // An open run stays last: it is the one still to be read.
      const at=routine.runs.length-(routineOpen(routine.runs.at(-1))?1:0)
      this.commit(()=>{routine.after=wait.slot;routine.runs=[...routine.runs.slice(0,at),missed,...routine.runs.slice(at)].slice(-MAX_ROUTINE_RUNS)})
    }
    const open=this.running(target),gate=open?undefined:this.gate(routine) ?? (this.recovering(target)?{note:FIRST}:undefined)
    if(!open && !gate)return this.launch(routine,slot)
    // Late since the first slot it missed, whatever the number of slots since. Queueing behind another routine is not late.
    const since=wait && !!wait.queued===open?wait.since:now
    const next:Waiting={slot,since,note:open?this.say(['Une autre routine tourne dans cette conversation.','Another routine is running in this conversation.']):this.say(gate!.note),
      ...(open?{queued:true}:{}),...(gate?.refused?{refused:true}:{})}
    this.waiting.set(routine.id,next)
    if(!routineOpen(routine.runs.at(-1)) && routineHealth(routine,now,next)==='bad')this.tell(`${routine.id}:wait`,routine,next.note)
  }

  private code():string {return randomBytes(3).toString('hex')}
  private launch(routine:LocalRoutine,slot:number):void {
    const run:RoutineRun={slot,code:this.code(),state:'sending',at:this.now()},target=routine.targetId
    this.commit(()=>{routine.after=slot;routine.runs=[...routine.runs,run].slice(-MAX_ROUTINE_RUNS)})
    const task=this.deliver(routine,run).catch(()=>undefined).finally(()=>{this.inflight.delete(target);this.publish()})
    this.inflight.set(target,task)
  }
  private async deliver(routine:LocalRoutine,run:RoutineRun):Promise<void> {
    const valid=()=>this.deps.alive() && this.current(routine,run) && !this.stopped.has(run.code) && !this.gate(routine)?.refused
    try {await this.deps.send(routine.targetId,routinePrompt(routine,run,this.deps.english()),valid)}
    catch(error) {
      this.errors.set(run.code,(error instanceof Error?error.message:String(error)).slice(0,160))
      if(this.deps.alive() && this.current(routine,run))await this.settle(routine,run,this.deps.summary(routine.targetId))
      return
    }
    this.arrived(routine)
    if(this.current(routine,run))this.commit(()=>{run.state='running'})
  }

  /** The prompt is in the conversation: the next problem is a new one, and notifies again. */
  private arrived({id}:LocalRoutine):void {this.waiting.delete(id);this.tries.delete(id);this.told.delete(`${id}:wait`);this.told.delete(`${id}:save`)}

  /** Once per key: a run, a due slot, or a write failure. */
  private tell(key:string,routine:LocalRoutine,body:string):void {
    if(this.told.has(key))return
    this.told.add(key)
    try {this.deps.notify(routine.targetId,`Routine : ${routine.name}`,body)} catch {/* it stays red in the panel */}
  }

  /** True while a routine run is open in this conversation. */
  running(targetId:string):boolean {return this.inflight.has(targetId) || this.routines.some(routine=>routine.targetId===targetId && routineOpen(routine.runs.at(-1)))}
  /** True once per run of a routine that runs several times a day: its normal result stays in the panel. Anything else notifies. */
  quiet(targetId:string):boolean {
    const routine=this.routines.find(item=>item.targetId===targetId && routineOpen(item.runs.at(-1))),run=routine?.runs.at(-1)
    const next=routine && run?nextSlot({...routine,after:0},run.slot):undefined
    if(!run || this.quieted.has(run.code) || next===undefined || next-run.slot>=DAY_MS/2)return false
    this.quieted.add(run.code)
    return true
  }
  find(targetId:string,name:string):LocalRoutine|undefined {return this.routines.find(routine=>routine.targetId===targetId && routine.name===name)}
  list():readonly LocalRoutine[] {return this.routines}
  private must(id:string):LocalRoutine {
    const routine=this.routines.find(item=>item.id===id)
    if(!routine)throw Error(this.say(['Routine introuvable.','Routine not found.']))
    return routine
  }

  /** Switched off: a prompt still being prepared does not leave. One already in the conversation runs to its end. */
  private stop(routine:LocalRoutine):void {
    const run=routine.runs.at(-1)
    if(run?.state==='sending')this.stopped.add(run.code)
  }

  /** Creates or updates by conversation and name. The same values again change nothing, so a pending catch-up survives. */
  set(input:RoutineInput,rank:number):LocalRoutine {
    const now=this.now(),known=this.find(input.targetId,input.name)
    if(!input.prompt.trim() || input.prompt.length>MAX_ROUTINE_PROMPT)throw Error(`Prompt de 1 à ${MAX_ROUTINE_PROMPT} caractères.`)
    if((input.cron===undefined)===(input.at===undefined))throw Error('Donne soit un horaire récurrent (cron), soit une date unique (at).')
    const cron=input.cron?.trim().replace(/\s+/g,' ')
    if(cron!==undefined)parseSchedule(cron)
    const same=!!known && known.cron===cron && known.at===input.at
    if(!same && input.at!==undefined && input.at<=now)throw Error('La date « at » est déjà passée.')
    const enabled=input.enabled ?? known?.enabled ?? true,off=!!known?.enabled && !enabled
    const next:LocalRoutine={id:known?.id ?? randomUUID(),name:input.name,targetId:input.targetId,prompt:input.prompt.trim(),...(cron!==undefined?{cron}:{at:input.at}),
      ...(input.until!==undefined?{until:input.until}:{}),enabled,after:same && known!.enabled===enabled?known!.after:now,rank,runs:known?.runs ?? []}
    if(cron!==undefined && nextSlot(next,now)===undefined)throw Error('Aucun passage avant la date de fin « until ».')
    // Finished one-shots leave the list by themselves after a day.
    const done=(item:LocalRoutine)=>item!==known && item.at!==undefined && item.at<=item.after && item.runs.at(-1)?.state==='ok' && now-(item.runs.at(-1)!.endedAt ?? now)>DAY_MS
    if(!known && this.routines.filter(item=>!done(item)).length>=MAX_ROUTINES)throw Error(`${MAX_ROUTINES} routines au maximum.`)
    this.commit(()=>{
      this.routines=this.routines.filter(item=>!done(item))
      if(known){for(const key of ['cron','at','until'] as const)delete known[key];Object.assign(known,next)}
      else this.routines.push(next)
    })
    if(off)this.stop(known!)
    if(!same)this.waiting.delete(next.id)
    this.publish()
    return known ?? next
  }
  remove(id:string):void {
    const routine=this.must(id)
    this.commit(()=>{this.routines=this.routines.filter(item=>item!==routine)})
    this.waiting.delete(id);this.publish()
  }
  /** The user's own switch. Switching on confirms the conversation's current permissions and starts from the next slot. */
  toggle(id:string,on:boolean):void {
    const routine=this.must(id),summary=this.deps.summary(routine.targetId),rank=Math.max(routine.rank,summary?this.deps.rank(summary):0),off=routine.enabled && !on
    this.commit(()=>{if(on && !routine.enabled)routine.after=this.now();if(on)routine.rank=rank;routine.enabled=on})
    if(off)this.stop(routine)
    this.waiting.delete(id);this.told.delete(`${id}:wait`);this.publish()
  }
  /** The conversation was deleted from Apex: nothing is left to send to. */
  forget(targetId:string):void {
    if(!this.routines.some(item=>item.targetId===targetId))return
    try {this.commit(()=>{this.routines=this.routines.filter(item=>item.targetId!==targetId)})} catch {/* they stay, refused and red */}
    this.publish()
  }
  /** Sends it now, and counts as the due slot if one was waiting. */
  runNow(id:string):void {
    const routine=this.must(id)
    if(this.running(routine.targetId))throw Error(this.say(['Une routine tourne déjà dans cette conversation.','A routine is already running in this conversation.']))
    const gate=this.gate(routine)
    if(gate)throw Error(this.say(gate.note))
    if(this.recovering(routine.targetId))throw Error(this.say(FIRST))
    this.launch(routine,this.now())
    this.publish()
  }

  view():RoutinesView {
    const now=this.now()
    const routines=this.routines.map((routine):RoutineView=>{
      const wait=this.waiting.get(routine.id),health=routineHealth(routine,now,wait),last=routine.runs.at(-1),next=routine.enabled?nextSlot(routine,now):undefined
      const note=routineOpen(last)?undefined:wait?.note ?? last?.note
      return {id:routine.id,name:routine.name,targetId:routine.targetId,...(routine.cron!==undefined?{cron:routine.cron}:{at:routine.at}),enabled:routine.enabled,health,
        ...(next!==undefined?{next}:{}),...(note && health!=='off'?{note}:{}),runs:routine.runs.map(({slot,state,at,endedAt,note:text,noVerdict,resumed})=>({slot,state,at,...(endedAt?{endedAt}:{}),...(text?{note:text}:{}),...(noVerdict?{noVerdict}:{}),...(resumed?{resumed}:{})}))}
    })
    const names=this.names()
    return {routines,launch:this.deps.launch(),...(names.length?{names}:{}),...(this.problem?{problem:this.problem}:{})}
  }
  publish():void {
    if(!this.deps.alive())return
    const view=this.view(),text=JSON.stringify(view)
    if(text===this.published)return
    this.published=text
    this.deps.changed(view)
  }
}
