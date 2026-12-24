// Jarvis main-process controller (spec 4, 5.1, 5.8, 7): state machine, privacy gate, follow-up
// window, continuation merge, speech queue, announcements, call holds, window delivery.
// Transcripts are not stored or logged. Understanding is delegated to the configured voice runner.
import {randomUUID} from 'node:crypto'
import {echoOverlap,filterSpeech,fold,speechTitle,stripWake} from '../../shared/jarvis/fold'
import {parse} from '../../shared/jarvis/grammar'
import type {HelperEvent,HelperRequest} from '../../shared/jarvis/protocol'
import {sanitizeJarvisPrefs,type JarvisEngine,type JarvisInstallView,type JarvisMessage,type JarvisOutcome,type JarvisPrefs,type JarvisSound,type JarvisStatus,type JarvisView} from '../../shared/jarvis/types'
import type {RelaisEvent} from '../../shared/types'
import type {PullRequestSnapshot} from '../../shared/pullRequests'
import {realTimers,type Timers} from './helper'

export interface HelperLike {
  readonly running:boolean
  start(request:Extract<HelperRequest,{type:'start'}>):void
  stop():void
  send(request:HelperRequest):boolean
  request(request:Extract<HelperRequest,{type:'summarize'|'interpret'}>,timeoutMs:number):Promise<HelperEvent|null>
}
export interface InstallerLike {
  start(onEvent:(event:HelperEvent)=>void,onExit:(ok:boolean)=>void,mode?:'--install-models'|'--install-voice'):void
  cancel():void
  readonly running:boolean
}
export interface FocusState {focusedSessionId:string|null;appFocused:boolean;mainFocused:boolean}

export interface ControllerDeps {
  helper:HelperLike
  installer:InstallerLike
  timers?:Timers
  prefs():JarvisPrefs
  savePrefs(prefs:JarvisPrefs):void
  modelsDir:string
  modelsInstalled():boolean
  naturalVoiceInstalled?():boolean
  /** The helper binary exists in this installation. */
  helperAvailable?():boolean
  removeModels():void
  focus():FocusState
  /** True when the conversation is shown in a focused Apex window (announcements are then silent). */
  visibleFocused(sessionId:string):boolean
  /** Delivers to the main window if it exists and its renderer said ready; false otherwise. */
  deliver(message:JarvisMessage):boolean
  /** Creates the main window when it is missing (pendingOpen path). */
  ensureMainWindow():void
  bringToFront():void
  broadcastView(view:JarvisView):void
  title(sessionId:string):string|undefined
  exists(sessionId:string):boolean
  lastFinalText(sessionId:string):Promise<string|undefined>
  /** Conversations active in the last 24 h (PR watcher). */
  recentSessions():string[]
  pullRequests(sessionId:string):Promise<PullRequestSnapshot>
}

type Announce = {kind:'done'|'question'|'waiting'|'error'|'limit'|'merged';sessionId:string;title:string;at:number}
interface Line {id:string;text:string;announce?:Announce;utteranceId?:string}

const STOP=/^(?:stop|chut|tais toi|silence|ferme la|arrete|stop jarvis|be quiet|shut up|quiet|stop talking)$/
/** Stops Jarvis's speech but still reaches the runner, so a pending card or question is cancelled too. */
const CANCEL_STOP=/^(?:cancel|annule)$/
const ERROR_MESSAGES:Record<string,string>={
  microphoneDenied:'Micro refusé. Réglages Système > Confidentialité et sécurité > Micro : autorise Apex.',
  speechDenied:'Reconnaissance vocale refusée. Réglages Système > Confidentialité et sécurité > Reconnaissance vocale : autorise Apex.',
  speechUnavailable:'Reconnaissance vocale indisponible sur ce Mac.',
  localeMissing:'Langue française de reconnaissance absente. Réglages Système > Clavier > Dictée : ajoute le français.',
  modelMissing:'Moteur vocal incomplet. Réglages > Jarvis : télécharge le moteur vocal.',
  audioFailed:'Micro indisponible. Vérifie le périphérique d’entrée, puis réactive Jarvis.',
  crashed:'Voix indisponible. Réactive Jarvis pour réessayer.',
  starting:'Jarvis n’a pas démarré à temps. Réactive Jarvis pour réessayer.',
  missingHelper:'Composant vocal absent de cette installation.'
}
const NUMBERS=['zéro','Une','Deux','Trois','Quatre','Cinq','Six','Sept','Huit','Neuf','Dix']

export class JarvisController {
  private status:JarvisStatus='off'
  private error:{code:string;message:string}|undefined
  private engine:JarvisEngine='parakeet'
  private engineReason:string|undefined
  private model:'available'|'unavailable'='unavailable'
  private install:JarvisInstallView={state:'idle'}
  private installCancelled=false
  private micBusyApps:string[]|undefined
  private paused=false
  private inCall=false
  private startTimer:unknown=null
  private readonly timers:Timers
  // Follow-up window (epoch ms of speech start) and the conversation it is about.
  private followFrom=0
  private followUntil=0
  private followSession:string|undefined
  private segmentOpenSince:number|undefined
  private segmentTimer:unknown=null
  private heardTimer:unknown=null
  // Echo gate: intervals of Jarvis's own speech.
  private spoken:{start:number;end:number}[]=[]
  private lastSpokenText=''
  private lastLine:string|undefined
  // Speech queue.
  private queue:Line[]=[]
  private held:Announce[]=[]
  private speaking:Line|undefined
  private lastAnnounceEnd=0
  private userSpeakingUntil=0
  private drainTimer:unknown=null
  private announcedTurns=new Map<string,number>()
  private announcedRequests=new Set<string>()
  private limited=new Set<string>()
  // Continuation merge.
  private continuation:{text:string;wake:boolean;endedAt:number;timer:unknown;segmentAt?:number}|undefined
  /** Recent speech starts (epoch ms): a continuation may start before the first half's text arrives. */
  private recentStarts:number[]=[]
  private disposed=false
  private interpretationEpoch=0
  // Delivery to a recreated window.
  private undelivered:{message:Extract<JarvisMessage,{kind:'utterance'}>;timer:unknown}[]=[]
  private rendererReady=false
  // PR watcher.
  private prStates=new Map<string,string>()
  private prTimer:unknown=null

  constructor(private readonly deps:ControllerDeps) {this.timers=deps.timers ?? realTimers}

  view():JarvisView {
    const prefs=this.deps.prefs()
    return {status:this.status,...(this.error?{error:this.error}:{}),engine:this.engine,...(this.engineReason?{engineReason:this.engineReason}:{}),
      install:this.install,modelsInstalled:this.deps.modelsInstalled(),naturalVoiceInstalled:this.deps.naturalVoiceInstalled?.() ?? false,model:this.model,...(this.micBusyApps?.length?{micBusyApps:this.micBusyApps}:{}),prefs}
  }
  private changed():void {this.deps.broadcastView(this.view())}

  // ---- lifecycle ----

  /** Restores the last state at launch (spec Q7 A). */
  restore():void {if(this.deps.prefs().enabled)this.enable()}

  setEnabled(on:boolean):JarvisView {
    if(this.disposed)return this.view()
    this.deps.savePrefs({...this.deps.prefs(),enabled:on})
    if(on)this.enable();else this.disable()
    return this.view()
  }

  updatePrefs(patch:unknown):JarvisView {
    if(this.disposed)return this.view()
    const before=this.deps.prefs()
    const raw=patch && typeof patch==='object' && !Array.isArray(patch)?{...before,...(patch as Record<string,unknown>),enabled:before.enabled}:before
    const next=sanitizeJarvisPrefs(raw,before)
    this.deps.savePrefs(next)
    const restart=next.engine!==before.engine || next.pauseDuringCalls!==before.pauseDuringCalls
    if(restart && this.status!=='off' && !this.paused)this.startHelper()
    this.changed()
    return this.view()
  }

  private enable():void {
    this.paused=false
    this.error=undefined
    this.startHelper()
    this.startPrWatcher()
  }

  private startHelper():void {
    if(this.disposed)return
    if(this.deps.helperAvailable && !this.deps.helperAvailable()){this.fail('missingHelper');return}
    const prefs=this.deps.prefs()
    let engine:JarvisEngine=prefs.engine
    this.engineReason=undefined
    if(engine==='parakeet' && !this.deps.modelsInstalled()){engine='apple';this.engineReason='Moteur vocal non téléchargé, moteur Apple utilisé'}
    this.engine=engine
    this.status='starting'
    this.inCall=false
    this.micBusyApps=undefined
    this.clearStartTimer()
    this.startTimer=this.timers.setTimeout(()=>{if(this.status==='starting')this.fail('starting')},engine==='parakeet'?30_000:10_000)
    try {
      this.deps.helper.start({type:'start',engine,locale:'fr-FR',pauseDuringCalls:prefs.pauseDuringCalls,modelsDir:this.deps.modelsDir})
    } catch {this.fail('missingHelper');return}
    this.changed()
  }

  /** The helper is gone: no "finished" will come, so close open speech intervals and the queue. */
  private resetSpeech(keepAnnouncements:boolean):void {
    const now=this.timers.now()
    for(const interval of this.spoken)if(!Number.isFinite(interval.end))interval.end=now
    this.speaking=undefined
    this.queue=keepAnnouncements?this.queue.filter(line=>!!line.announce):[]
    this.userSpeakingUntil=0
    this.cancelContinuation()
  }

  /** Releases the microphone: pending interpretations are dropped and the speech state is reset. */
  private halt():void {
    this.interpretationEpoch++
    this.clearStartTimer()
    this.deps.helper.stop()
    this.resetSpeech(false)
    this.closeFollowUp()
  }

  private disable():void {
    this.halt()
    this.status='off'
    this.paused=false
    this.inCall=false
    this.micBusyApps=undefined
    this.held=[]
    for(const pending of this.undelivered)this.timers.clearTimeout(pending.timer)
    this.undelivered=[]
    this.stopPrWatcher()
    this.changed()
  }

  /** "Pause": releases the microphone; only the button or ⌥⌘J resumes. */
  pause():void {
    if(this.status==='off')return
    this.paused=true
    this.halt()
    this.status='paused'
    this.changed()
  }

  /** The button while paused or in error: resume listening. */
  resume():JarvisView {if(this.status==='paused' || this.status==='error')this.enable();return this.view()}

  /** Called once the quit is confirmed (never before the busy-quit dialog). */
  dispose():void {
    this.disposed=true
    this.clearStartTimer()
    this.deps.helper.stop()
    this.deps.installer.cancel()
    this.stopPrWatcher()
    this.status='off'
  }

  private fail(code:string,detail?:string):void {
    this.halt()
    this.status='error'
    this.error={code,message:ERROR_MESSAGES[code] ?? (detail ?? 'Jarvis indisponible.')}
    this.changed()
  }
  private clearStartTimer():void {if(this.startTimer!==null){this.timers.clearTimeout(this.startTimer);this.startTimer=null}}

  // ---- helper events ----

  helperCrashed(restarting:boolean):void {
    if(this.status==='off' || this.paused)return
    if(!restarting){this.fail('crashed');return}
    this.resetSpeech(true)
    this.status='starting'
    this.changed()
  }

  helperEvent(event:HelperEvent):void {
    if(this.status==='off' || this.paused)return
    switch(event.type) {
      case 'ready':this.model=event.model;this.changed();return
      case 'listening':
        if(event.on){this.clearStartTimer();if(!this.inCall || !this.deps.prefs().pauseDuringCalls){this.status=this.speaking?'speaking':'listening';this.error=undefined}}
        else if(!this.inCall && this.status!=='error')this.status='starting'
        this.changed();return
      case 'speechStart':this.onSpeechStart(event.at);return
      case 'speechEnd':
        // A segment with no text (a cough, a cut at a call) must not hold announcements forever.
        if(!Number.isFinite(this.userSpeakingUntil))this.userSpeakingUntil=this.timers.now()+1500
        this.scheduleDrain(1500)
        return
      case 'partial':return
      case 'utterance':this.onUtterance(event);return
      case 'speaking':this.onSpeaking(event);return
      case 'micBusy':this.onMicBusy(event.busy,event.apps);return
      case 'error':
        if(event.code==='modelMissing' && this.engine==='parakeet'){
          // Fall back to Apple's recognizer with the reason shown in settings.
          this.engine='apple'
          this.engineReason='Moteur vocal incomplet, moteur Apple utilisé'
          const prefs=this.deps.prefs()
          this.deps.helper.start({type:'start',engine:'apple',locale:'fr-FR',pauseDuringCalls:prefs.pauseDuringCalls,modelsDir:this.deps.modelsDir})
          this.changed();return
        }
        if(event.code==='badRequest')return
        this.fail(event.code,event.detail);return
      default:return
    }
  }

  private onSpeechStart(at:number):void {
    this.userSpeakingUntil=Number.POSITIVE_INFINITY
    // A segment starting inside the window keeps it (and "heard") open until its text arrives (<= 20 s).
    if(this.inFollowUp(at)) {
      this.segmentOpenSince=at
      if(this.segmentTimer!==null)this.timers.clearTimeout(this.segmentTimer)
      this.segmentTimer=this.timers.setTimeout(()=>{this.segmentOpenSince=undefined;this.segmentTimer=null},20_000)
    }
    this.recentStarts=[...this.recentStarts.filter(start=>at-start<30_000),at].slice(-6)
    if(this.continuation && this.continuation.segmentAt===undefined)this.awaitSegment(at)
  }

  /** The next segment, if it starts within 1.2 s of the incomplete command's end, completes it (<= 20 s). */
  private awaitSegment(at:number):void {
    const pending=this.continuation
    if(!pending || at<=pending.endedAt-300 || at-pending.endedAt>1200)return
    this.timers.clearTimeout(pending.timer)
    pending.segmentAt=at
    pending.timer=this.timers.setTimeout(()=>this.continuationExpired(),20_000)
  }

  private inFollowUp(startedAt:number):boolean {return this.followUntil>0 && startedAt>=this.followFrom && startedAt<this.followUntil}

  private onUtterance(event:Extract<HelperEvent,{type:'utterance'}>):void {
    ++this.interpretationEpoch
    const now=this.timers.now()
    this.userSpeakingUntil=now+600
    const openSegment=this.segmentOpenSince!==undefined && Math.abs(this.segmentOpenSince-event.startedAt)<2000
    this.segmentOpenSince=undefined
    if(this.status==='call')return
    const text=event.text.trim()
    const folded=fold(text)
    // The helper flags any overlapping audio, including the user speaking over Jarvis.
    // Compare the recognized text with Jarvis's own line before treating it as echo.
    const overlapsSpeech=event.echo || this.spoken.some(interval=>event.startedAt<=interval.end+400 && event.endedAt>=interval.start) || (!!this.speaking && event.endedAt>=now-400)
    const bare=folded.replace(/^(?:jarvis|jarvi)\s+/,'')
    if(STOP.test(bare)){this.stopSpeaking();this.scheduleDrain();return}
    if(CANCEL_STOP.test(bare) && this.speaking)this.stopSpeaking()
    if(overlapsSpeech && (!this.lastSpokenText || echoOverlap(text,this.lastSpokenText)>=0.6))return
    if(this.lastSpokenText && echoOverlap(text,this.lastSpokenText)>=0.6 && event.startedAt-(this.spoken.at(-1)?.end ?? 0)<5000)return
    let stripped=stripWake(text)
    let wake=stripped!==null
    let merged:string|undefined
    const followUp=this.inFollowUp(event.startedAt) || openSegment
    const continuous=this.deps.prefs().listenContinuously
    if(this.continuation) {
      const previous=this.continuation
      this.cancelContinuation()
      // Only the awaited segment completes the command; anything else is judged on its own.
      if(previous.segmentAt!==undefined && Math.abs(event.startedAt-previous.segmentAt)<1000) {
        merged=`${previous.text} ${wake?stripped:text}`.trim()
        wake=previous.wake || wake
      } else this.say('Pas compris.')
    }
    const body=merged ?? (wake?stripped!:text)
    if(!wake && !followUp && !continuous)return
    if(wake && !body) {
      // "Jarvis" alone: acknowledgement sound and the follow-up window.
      this.sound('ack')
      // Keeps an announcement's conversation only while that window is still open.
      this.openFollowUp(this.inFollowUp(event.startedAt)?this.followSession:undefined)
      return
    }
    // With Jarvis enabled, commands do not require a wake word.
    const parsed=parse(body,{wake:wake || continuous})
    if(overlapsSpeech && parsed.kind!=='unknown' && parsed.kind!=='empty')this.stopSpeaking()
    if(!wake && !followUp && (parsed.kind==='empty' || parsed.kind==='choice'))return
    if(parsed.kind==='compound' && parsed.incomplete && (wake || continuous) && !this.continuation) {
      // "Jarvis mets en..." then a pause: wait 1.2 s for the next segment to start.
      this.continuation={text:body,wake,endedAt:event.endedAt,timer:this.timers.setTimeout(()=>this.continuationExpired(),1200)}
      // the user may already have resumed while the first half was being transcribed.
      const started=this.recentStarts.find(start=>start>event.startedAt+100)
      if(started!==undefined)this.awaitSegment(started)
      return
    }
    if(parsed.kind==='control') {
      if(parsed.control==='stopSpeaking'){this.stopSpeaking();return}
      if(!wake && !followUp && (parsed.control==='repeat' || (parsed.control==='pause' && folded==='pause') || (parsed.control==='off' && /(?:^| )au revoir$/.test(folded))))return
      if(parsed.control==='repeat'){if(this.lastLine)this.say(this.lastLine,true);return}
      if(parsed.control==='pause'){this.say('En pause.');this.timers.setTimeout(()=>this.pause(),1500);return}
      if(parsed.control==='off'){this.setEnabled(false);return}
    }
    this.status='heard'
    this.changed()
    if(this.heardTimer!==null)this.timers.clearTimeout(this.heardTimer)
    this.heardTimer=this.timers.setTimeout(()=>{this.heardTimer=null;if(this.status==='heard'){this.status='listening';this.changed()}},6000)
    const focus=this.deps.focus()
    const message:Extract<JarvisMessage,{kind:'utterance'}>={kind:'utterance',id:event.id.slice(0,64) || randomUUID(),text:body.slice(0,2000),context:{
      focusedSessionId:focus.focusedSessionId,appFocused:focus.appFocused,mainFocused:focus.mainFocused,wake,followUp,alwaysListening:continuous,
      ...(followUp && this.followSession?{announcedSessionId:this.followSession}:{})
    }}
    this.forward(message)
  }

  private continuationExpired():void {
    const pending=this.continuation
    this.continuation=undefined
    if(pending)this.say('Pas compris.')
  }
  private cancelContinuation():void {if(this.continuation){this.timers.clearTimeout(this.continuation.timer);this.continuation=undefined}}

  private forward(message:Extract<JarvisMessage,{kind:'utterance'}>):void {
    if(this.rendererReady && this.deps.deliver(message))return
    this.deps.ensureMainWindow()
    const pending={message,timer:this.timers.setTimeout(()=>{
      this.undelivered=this.undelivered.filter(item=>item!==pending)
      this.say('Apex n’est pas prêt.')
    },5000)}
    this.undelivered.push(pending)
  }

  /** The main window's renderer finished boot(). Pending utterances are delivered in order. */
  rendererBooted():void {
    this.rendererReady=true
    const pending=this.undelivered
    this.undelivered=[]
    for(const item of pending){this.timers.clearTimeout(item.timer);if(!this.deps.deliver(item.message))this.say('Apex n’est pas prêt.')}
    this.changed()
  }
  /** The main window was closed or reloaded: its pending card is gone with it. */
  rendererGone():void {this.rendererReady=false}

  // ---- outcomes from the renderer ----

  outcome(outcome:JarvisOutcome):void {
    if(this.status==='off')return
    if(outcome.closeFollowUp)this.closeFollowUp()
    const ack=this.deps.prefs().ack
    if(outcome.say) {
      if(outcome.say==='OK' && ack!=='ok'){if(ack==='sound')this.sound('ack')}
      else this.say(outcome.say)
    }
    if(outcome.sound)this.sound(outcome.sound)
    // After Jarvis acts, the window is about what was just done, not a previous announcement.
    if(outcome.followUp)this.openFollowUp(undefined)
    if(this.status==='heard'){this.status=this.speaking?'speaking':'listening';this.changed()}
  }

  /** A spoken line requested by the renderer (status, digest). */
  speak(text:string):void {if(this.status!=='off')this.say(text)}

  /** Local language model suggestions are validated and always require user confirmation. */
  async interpret(text:string):Promise<string|null> {
    if(this.status==='off' || this.status==='error' || this.model!=='available' || !text.trim() || text.length>2000)return null
    const epoch=this.interpretationEpoch
    const event=await this.deps.helper.request({type:'interpret',id:randomUUID(),text},5000)
    const status:JarvisStatus=this.view().status
    if(epoch!==this.interpretationEpoch || this.paused || (this.inCall && this.deps.prefs().pauseDuringCalls) || status==='off' || status==='error')return null
    if(event?.type!=='interpretation' || !event.command.trim())return null
    // The local model can return a plausible command with a contradictory false flag.
    // Only retain that uncertainty when the original phrase explicitly asks for help;
    // the renderer still validates the command and requires confirmation.
    const explicit=/\b(?:tu peux|tu pourrais|peux tu|pourrais tu|on peut|on pourrait|je veux|je voudrais|j aimerais|est ce que tu peux)\b/.test(fold(text))
    if(!event.isCommand && !explicit)return null
    return event.command.trim()
  }

  private openFollowUp(sessionId:string|undefined):void {
    const now=this.timers.now()
    this.followFrom=now
    this.followUntil=now+this.deps.prefs().followUpSeconds*1000
    this.followSession=sessionId
  }
  private closeFollowUp():void {this.followFrom=0;this.followUntil=0;this.followSession=undefined;this.segmentOpenSince=undefined}

  /** Typing in Apex closes the follow-up window (spec 5.1). */
  userTyped():void {this.closeFollowUp()}

  // ---- speech queue ----

  private say(text:string,repeat=false):void {
    const line=filterSpeech(text,'')
    if(!line)return
    if(!repeat)this.lastLine=line
    this.queue.push({id:randomUUID(),text:line})
    this.scheduleDrain()
  }
  private sound(name:JarvisSound):void {if(this.deps.helper.running)this.deps.helper.send({type:'sound',name})}
  private stopSpeaking():void {
    // "Stop" cuts replies and the digest; pending announcements stay queued.
    this.queue=this.queue.filter(line=>!!line.announce)
    if(this.speaking)this.deps.helper.send({type:'cancelSpeech'})
  }

  private scheduleDrain(delay=0):void {
    if(this.drainTimer!==null)return
    this.drainTimer=this.timers.setTimeout(()=>{this.drainTimer=null;this.drain()},delay)
  }

  private drain():void {
    if(this.speaking || this.status==='off' || this.paused || !this.deps.helper.running)return
    const now=this.timers.now()
    // Replies first; announcements wait for the user to stop talking and keep 4 s between lines.
    let index=this.queue.findIndex(line=>!line.announce)
    if(index<0 && this.queue.length) {
      if(this.inCall)return
      if(now<this.userSpeakingUntil){this.scheduleDrain(Number.isFinite(this.userSpeakingUntil)?this.userSpeakingUntil-now:500);return}
      if(now-this.lastAnnounceEnd<4000){this.scheduleDrain(4000-(now-this.lastAnnounceEnd));return}
      index=0
      const first=this.queue[0]
      if(first.announce?.kind==='done') {
        const done=this.queue.filter(line=>line.announce?.kind==='done')
        if(done.length>1) {
          this.queue=this.queue.filter(line=>line.announce?.kind!=='done')
          const titles=done.map(line=>line.announce!.title)
          const names=titles.length>3?`${titles.slice(0,3).join(', ')} et ${titles.length-3} autres`:titles.join(', ')
          const merged:Line={id:randomUUID(),text:filterSpeech(`${NUMBERS[Math.min(done.length,10)]} terminées : ${names}.`),announce:{...done[done.length-1].announce!}}
          this.queue.unshift(merged)
        }
      }
    }
    if(index<0)return
    const [line]=this.queue.splice(index,1)
    this.speaking=line
    this.lastSpokenText=line.text
    const prefs=this.deps.prefs()
    if(!this.deps.helper.send({type:'speak',id:line.id,text:line.text,...(prefs.voice?{voice:prefs.voice}:{})})) {this.speaking=undefined;return}
    // Safety: a lost "finished" must not block the queue forever.
    const id=line.id
    this.timers.setTimeout(()=>{if(this.speaking?.id===id){this.speaking=undefined;this.drain()}},30_000)
  }

  private onSpeaking(event:Extract<HelperEvent,{type:'speaking'}>):void {
    if(event.state==='started') {
      this.spoken.push({start:event.startedAt,end:Number.POSITIVE_INFINITY})
      if(this.spoken.length>8)this.spoken.shift()
      if(this.status==='listening' || this.status==='heard'){this.status='speaking';this.changed()}
      return
    }
    const last=this.spoken.at(-1)
    if(last && last.end===Number.POSITIVE_INFINITY)last.end=event.endedAt ?? this.timers.now()
    const line=this.speaking?.id===event.id?this.speaking:undefined
    this.speaking=undefined
    if(this.status==='speaking'){this.status='listening';this.changed()}
    if(line?.announce) {
      this.lastAnnounceEnd=this.timers.now()
      if(event.state==='finished') {
        // After an announcement, a reply without the wake word goes to that conversation.
        this.openFollowUp(line.announce.sessionId)
        this.deps.deliver({kind:'announced',sessionId:line.announce.sessionId})
      }
    }
    this.scheduleDrain(line?.announce?4000:0)
  }

  private onMicBusy(busy:boolean,apps:string[]):void {
    if(busy && !this.inCall) {
      this.inCall=true
      this.userSpeakingUntil=0
      this.micBusyApps=apps
      if(this.deps.prefs().pauseDuringCalls)this.status='call'
      if(this.speaking)this.deps.helper.send({type:'cancelSpeech'})
      // Pending announcements are held during the call.
      for(const line of this.queue)if(line.announce)this.hold(line.announce)
      this.queue=this.queue.filter(line=>!line.announce)
      this.closeFollowUp()
      this.changed()
    } else if(!busy && this.inCall) {
      this.inCall=false
      this.micBusyApps=undefined
      if(this.status==='call')this.status='listening'
      const held=this.held
      this.held=[]
      if(held.length) {
        const done=held.filter(item=>item.kind==='done').length,waiting=held.filter(item=>item.kind==='waiting' || item.kind==='question').length
        const other=held.length-done-waiting
        const parts=[done?`${done} terminée${done>1?'s':''}`:'',waiting?`${waiting} attend${waiting>1?'ent':''}`:'',other?`${other} autre${other>1?'s':''}`:''].filter(Boolean)
        this.queue.push({id:randomUUID(),text:`Pendant ton appel : ${parts.join(', ')}.`,announce:{...held[held.length-1]}})
        this.scheduleDrain()
      }
      this.changed()
    }
  }

  private hold(item:Announce):void {
    this.held.push(item)
    while(this.held.length>5) {
      const index=this.held.findIndex(entry=>entry.kind==='done')
      this.held.splice(index>=0?index:0,1)
    }
  }

  // ---- announcements (observes emit(), read only) ----

  observe(event:RelaisEvent):void {
    if(event.type!=='session' || this.status==='off' || this.paused || this.status==='error')return
    const id=event.sessionId
    const announce=this.deps.prefs().announce
    const inner=event.event
    if(inner.type==='turn-done') {
      const sequence=event.sequence ?? 0
      if(this.announcedTurns.get(id)===sequence)return
      this.announcedTurns.set(id,sequence)
      if(this.announcedTurns.size>500)this.announcedTurns.delete(this.announcedTurns.keys().next().value!)
      if(inner.isError?announce.error:announce.done && !inner.underWay)this.announce(inner.isError?'error':'done',id)
    } else if(inner.type==='permission') {
      const key=`${id}:${inner.request.requestId}`
      if(this.announcedRequests.has(key))return
      this.announcedRequests.add(key)
      if(this.announcedRequests.size>500)this.announcedRequests.delete(this.announcedRequests.values().next().value!)
      if(announce.waiting)this.announce(inner.request.toolName==='AskUserQuestion'?'question':'waiting',id)
    } else if(inner.type==='limit') {
      if(!inner.limit){this.limited.delete(id);return}
      if(this.limited.has(id))return
      this.limited.add(id)
      if(announce.limit)this.announce('limit',id)
    }
  }

  private announce(kind:Announce['kind'],sessionId:string):void {
    if(this.deps.visibleFocused(sessionId))return
    const title=speechTitle(this.deps.title(sessionId) ?? 'Conversation')
    const item:Announce={kind,sessionId,title,at:this.timers.now()}
    if(this.inCall){this.hold(item);return}
    const text=kind==='done'?`${title} : terminé.`:kind==='question'?`${title} te pose une question.`:kind==='waiting'?`${title} attend ton accord.`:kind==='error'?`${title} : erreur.`:kind==='limit'?`${title} : limite du compte.`:`${title} : PR mergée.`
    // At most five held announcements: the oldest "done" goes first.
    const announcements=this.queue.filter(line=>line.announce)
    if(announcements.length>=5) {
      const drop=announcements.find(line=>line.announce!.kind==='done') ?? announcements[0]
      this.queue=this.queue.filter(line=>line!==drop)
    }
    this.queue.push({id:randomUUID(),text:filterSpeech(text),announce:item})
    this.scheduleDrain()
  }

  // ---- PR watcher (spec 5.8): reads states through the existing read-only check ----

  private startPrWatcher():void {
    if(this.prTimer!==null)return
    const tick=():void=>{
      this.prTimer=this.timers.setTimeout(tick,120_000)
      void this.pollPullRequests().catch(()=>undefined)
    }
    this.prTimer=this.timers.setTimeout(tick,5_000)
  }
  private stopPrWatcher():void {if(this.prTimer!==null){this.timers.clearTimeout(this.prTimer);this.prTimer=null}}
  async pollPullRequests():Promise<void> {
    if(!this.deps.prefs().announce.merged || this.status==='off')return
    const ids=this.deps.recentSessions().slice(0,30)
    for(let index=0;index<ids.length;index+=3) {
      await Promise.all(ids.slice(index,index+3).map(async id=>{
        let snapshot:PullRequestSnapshot
        try{snapshot=await this.deps.pullRequests(id)}catch{return}
        for(const pr of snapshot.pullRequests) {
          const key=`${id}|${pr.url}`,previous=this.prStates.get(key)
          this.prStates.set(key,pr.state)
          if(pr.state==='merged' && (previous==='open' || previous==='draft'))this.announce('merged',id)
        }
      }))
    }
  }

  // ---- summaries (digest) ----

  async summary(sessionId:string):Promise<string|null> {
    if(!this.deps.exists(sessionId))return null
    const source=(await this.deps.lastFinalText(sessionId))?.slice(-4000)
    if(!source)return null
    let text:string|null=null
    if(this.deps.helper.running && this.model==='available') {
      const reply=await this.deps.helper.request({type:'summarize',id:randomUUID(),text:source},4000)
      if(reply?.type==='summary')text=reply.text
    }
    return validSummary(text,source)
  }

  // ---- speech model install ----

  installModels():JarvisView {return this.installAsset('--install-models')}
  installVoice():JarvisView {return this.installAsset('--install-voice')}
  private installAsset(mode:'--install-models'|'--install-voice'):JarvisView {
    if(this.disposed || this.deps.installer.running)return this.view()
    this.installCancelled=false
    this.install={state:'downloading',bytes:0,total:0}
    this.deps.installer.start(event=>{
      if(event.type==='installProgress'){this.install={state:event.total && event.bytes>=event.total?'verifying':'downloading',bytes:event.bytes,total:event.total};this.changed()}
      else if(event.type==='installDone'){this.install=event.ok?{state:'done'}:{state:'failed',error:'Téléchargement interrompu ou fichier invalide. Rien n’a été gardé.'};this.changed()}
    },ok=>{
      if(this.installCancelled){this.installCancelled=false;this.install={state:'idle'};this.changed();return}
      if(!ok && this.install.state!=='failed')this.install={state:'failed',error:'Téléchargement interrompu. Rien n’a été gardé.'}
      if(ok && this.install.state==='done' && this.status!=='off' && !this.paused && (mode==='--install-voice' || (this.engine==='apple' && this.deps.prefs().engine==='parakeet')))this.startHelper()
      this.changed()
    },mode)
    this.changed()
    return this.view()
  }
  cancelInstall():JarvisView {this.installCancelled=this.deps.installer.running;this.deps.installer.cancel();this.install={state:'idle'};this.changed();return this.view()}
  deleteModels():JarvisView {
    if(this.disposed)return this.view()
    if(this.deps.installer.running)this.deps.installer.cancel()
    this.deps.removeModels()
    this.install={state:'idle'}
    if(this.status!=='off' && !this.paused && this.engine==='parakeet')this.startHelper()
    this.changed()
    return this.view()
  }

  testVoice():void {this.say('Jarvis est prêt.')}
}

const FRENCH=/\b(?:le|la|les|un|une|des|du|de|est|et|en|pour|sur|dans|avec|pas|il|elle|a|au|aux|ce|cette|qui|que)\b/i
/** Summary validation (spec 5.8): empty, over 14 words or not French -> first sentence cut at 12 words. */
export function validSummary(text:string|null,source:string):string|null {
  const clean=(value:string)=>filterSpeech(value,'')
  if(text) {
    const candidate=clean(text.trim())
    const count=candidate.split(/\s+/).filter(Boolean).length
    if(candidate && count<=14 && FRENCH.test(candidate))return candidate
  }
  const sentence=clean(source).split(/(?<=[.!?])\s+/)[0] ?? ''
  const words=sentence.split(/\s+/).filter(Boolean).slice(0,12).join(' ')
  return words || null
}
