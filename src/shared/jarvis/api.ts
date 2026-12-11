// The preload bridge for Jarvis (window.apexJarvis). Separate from window.relais on purpose.
import type {JarvisMessage,JarvisOutcome,JarvisPrefs,JarvisView} from './types'
import type {VoiceDecision} from './cloud'

export interface JarvisApi {
  view():Promise<JarvisView>
  setEnabled(on:boolean):Promise<JarvisView>
  setPrefs(patch:Partial<JarvisPrefs>):Promise<JarvisView>
  ready():Promise<JarvisView>
  outcome(outcome:JarvisOutcome):Promise<void>
  speak(text:string):Promise<void>
  summary(sessionId:string):Promise<string|null>
  interpret(text:string):Promise<string|null>
  understand(request:{text:string;shownId:string|null;announcedId:string|null;lastId:string|null}):Promise<VoiceDecision|null>
  focusWindow():Promise<void>
  /** Main-process truth: the conversation waits on a permission request (blocks "Sans permission"). */
  sessionWaiting(sessionId:string):Promise<boolean>
  typed():Promise<void>
  testVoice():Promise<void>
  installModels():Promise<JarvisView>
  installVoice():Promise<JarvisView>
  cancelInstall():Promise<JarvisView>
  deleteModels():Promise<JarvisView>
  onMessage(cb:(message:JarvisMessage)=>void):()=>void
}
