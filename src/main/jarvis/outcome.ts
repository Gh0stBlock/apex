// Pure helpers of the Jarvis main wiring (kept free of Electron imports for tests).
import {filterSpeech} from '../../shared/jarvis/fold'
import type {JarvisOutcome} from '../../shared/jarvis/types'
import type {ConversationSnapshot} from '../../shared/types'

/** Last final assistant text of the last turn (spec 5.8). */
export function lastFinalText(snapshot:ConversationSnapshot):string|undefined {
  for(let index=snapshot.items.length-1;index>=0;index--) {
    const item=snapshot.items[index]
    if(item.kind==='user')return undefined
    if(item.kind==='text' && item.phase!=='progress' && item.text.trim())return item.text
  }
  return undefined
}

/** Renderer outcomes are validated and capped; spoken text passes the speech filter in the controller. */
export function sanitizeOutcome(raw:unknown):JarvisOutcome {
  const value=raw && typeof raw==='object' && !Array.isArray(raw)?raw as Record<string,unknown>:{}
  const out:JarvisOutcome={}
  if(typeof value.say==='string' && value.say.trim())out.say=filterSpeech(value.say.slice(0,600),'')
  if(value.sound==='ack' || value.sound==='pending' || value.sound==='error')out.sound=value.sound
  if(value.followUp===true)out.followUp=true
  if(value.closeFollowUp===true)out.closeFollowUp=true
  if(out.say==='')delete out.say
  return out
}
