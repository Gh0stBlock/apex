// Jarvis: types shared by the main process, the preload bridge and the main window.

export type JarvisEngine='parakeet'|'apple'
export type JarvisSound='ack'|'pending'|'error'
export type JarvisStatus='off'|'starting'|'listening'|'heard'|'speaking'|'paused'|'call'|'standby'|'error'

export interface JarvisPrefs {
  enabled:boolean
  followUpSeconds:number
  ack:'ok'|'sound'|'silent'
  announce:{done:boolean;waiting:boolean;error:boolean;limit:boolean;merged:boolean}
  autoOpen:'never'|'idle'
  countdownSeconds:0|3|5
  voice?:string
  pauseDuringCalls:boolean
  listenContinuously:boolean
  engine:JarvisEngine
}

export const DEFAULT_JARVIS_PREFS:JarvisPrefs={
  enabled:false,followUpSeconds:8,ack:'ok',
  announce:{done:true,waiting:true,error:true,limit:true,merged:true},
  autoOpen:'never',countdownSeconds:3,pauseDuringCalls:true,listenContinuously:false,engine:'parakeet'
}

/** Validated copy: wrong types fall back to defaults, ranges are clamped, unknown keys are dropped. */
export function sanitizeJarvisPrefs(value:unknown,base:JarvisPrefs=DEFAULT_JARVIS_PREFS):JarvisPrefs {
  const raw=value && typeof value==='object' && !Array.isArray(value)?value as Record<string,unknown>:{}
  const announceRaw=raw.announce && typeof raw.announce==='object' && !Array.isArray(raw.announce)?raw.announce as Record<string,unknown>:{}
  const bool=(input:unknown,fallback:boolean):boolean=>typeof input==='boolean'?input:fallback
  const follow=typeof raw.followUpSeconds==='number' && Number.isFinite(raw.followUpSeconds)?Math.round(Math.min(20,Math.max(4,raw.followUpSeconds))):base.followUpSeconds
  const out:JarvisPrefs={
    enabled:bool(raw.enabled,base.enabled),
    followUpSeconds:follow,
    ack:raw.ack==='ok' || raw.ack==='sound' || raw.ack==='silent'?raw.ack:base.ack,
    announce:Object.fromEntries((Object.keys(DEFAULT_JARVIS_PREFS.announce) as (keyof JarvisPrefs['announce'])[]).map(key=>[key,bool(announceRaw[key],base.announce[key])])) as JarvisPrefs['announce'],
    autoOpen:raw.autoOpen==='idle' || raw.autoOpen==='never'?raw.autoOpen:base.autoOpen,
    countdownSeconds:raw.countdownSeconds===0 || raw.countdownSeconds===3 || raw.countdownSeconds===5?raw.countdownSeconds:base.countdownSeconds,
    // Privacy first: Jarvis pauses while another app captures audio (calls) unless the user turned that off.
    pauseDuringCalls:bool(raw.pauseDuringCalls,base.pauseDuringCalls),
    listenContinuously:bool(raw.listenContinuously,base.listenContinuously),
    engine:raw.engine==='apple' || raw.engine==='parakeet'?raw.engine:base.engine
  }
  const voice=typeof raw.voice==='string' && /^[\w.\-:]{1,160}$/.test(raw.voice)?raw.voice:raw.voice===undefined?base.voice:undefined
  if(voice)out.voice=voice
  return out
}

export interface JarvisInstallView {state:'idle'|'downloading'|'verifying'|'failed'|'done';bytes?:number;total?:number;error?:string}

export interface JarvisView {
  status:JarvisStatus
  error?:{code:string;message:string}
  partial?:string
  engine:JarvisEngine
  engineReason?:string
  install:JarvisInstallView
  /** Parakeet models present in Application Support (verified by the helper when it loads them). */
  modelsInstalled:boolean
  naturalVoiceInstalled?:boolean
  /** On-device summary model availability, as reported by the helper. */
  model:'available'|'unavailable'
  micBusyApps?:string[]
  prefs:JarvisPrefs
}

export interface JarvisUtteranceContext {
  /** Conversation shown in the focused Apex window (main or detached); null on the new view or when unfocused. */
  focusedSessionId:string|null
  /** True when any Apex window has keyboard focus. */
  appFocused:boolean
  /** True when the focused window is the main window. */
  mainFocused:boolean
  /** Set when the utterance arrived in the follow-up window opened by an announcement. */
  announcedSessionId?:string
  /** The utterance started with the wake word. */
  wake:boolean
  /** Arrived inside a follow-up window (with or without the wake word). */
  followUp:boolean
  /** Listening is active even when the wake word and follow-up window are absent. */
  alwaysListening?:boolean
  /** Optional interpretation produced locally for an otherwise unrecognized phrase. */
  localInterpretation?:string
}

export type JarvisMessage =
  | {kind:'view';view:JarvisView}
  | {kind:'utterance';id:string;text:string;context:JarvisUtteranceContext}
  | {kind:'announced';sessionId:string}

export interface JarvisOutcome {
  say?:string
  sound?:JarvisSound
  /** Open (or keep) the follow-up window after this outcome. */
  followUp?:boolean
  /** Close the follow-up window ("merci", "c'est bon"). */
  closeFollowUp?:boolean
}
