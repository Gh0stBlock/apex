import {LOAD_MAX_CONVERSATIONS,type LoadConversations} from './loadManager'

export const CONVERSATION_CORE_COST=0.25
export const MIN_ACTIVE_CONVERSATIONS=4
export const CONVERSATION_RECENT_MS=60_000
export const CONVERSATION_PACING_MS=5_000

export interface WorkerRoom {
  max:number
  busy:number|null
  cores:number
  margin:number
}

export type ConversationHoldReason='max'|'mac-busy'|'pacing'

export interface ConversationRoomInput {
  active:number
  waiting:number
  recentStarts:readonly number[]
  now:number
  room?:WorkerRoom
  defaultMax?:number
}

export interface ConversationRoomDecision extends LoadConversations {
  allowLaunch:boolean
  holdReason:ConversationHoldReason|null
}

export function conversationRoom(input:ConversationRoomInput):ConversationRoomDecision {
  const active=Math.max(0,Math.floor(input.active))
  const waiting=Math.max(0,Math.floor(input.waiting))
  const fallbackMax=input.defaultMax ?? LOAD_MAX_CONVERSATIONS
  const room=input.room
  const max=room && Number.isFinite(room.max) && room.max>=0?Math.floor(room.max):fallbackMax
  if(!room || room.busy===null || !Number.isFinite(room.busy) || !Number.isFinite(room.cores) || room.cores<=0) {
    const allowLaunch=active<max
    return {active,waiting,limit:max,max,reason:'unknown',allowLaunch,holdReason:allowLaunch?null:'max'}
  }
  const margin=Number.isFinite(room.margin)?Math.max(0,room.margin):0
  const floor=Math.min(MIN_ACTIVE_CONVERSATIONS,max)
  let recentCount=0
  let lastStart=-Infinity
  for(const startedAt of input.recentStarts) {
    if(!Number.isFinite(startedAt) || startedAt>input.now || input.now-startedAt>=CONVERSATION_RECENT_MS)continue
    recentCount++
    if(startedAt>lastStart)lastStart=startedAt
  }
  const headroom=(room.cores-margin)-(room.busy+CONVERSATION_CORE_COST*recentCount)
  const fitsOne=headroom+1e-9>=CONVERSATION_CORE_COST
  const extra=fitsOne?Math.floor((headroom+1e-9)/CONVERSATION_CORE_COST):0
  const limit=Math.min(max,Math.max(floor,active+extra))
  const reason:LoadConversations['reason']=limit<max?'mac-busy':'max'
  if(active>=max)return {active,waiting,limit,max,reason,allowLaunch:false,holdReason:'max'}
  if(input.now-lastStart<CONVERSATION_PACING_MS)return {active,waiting,limit,max,reason,allowLaunch:false,holdReason:'pacing'}
  if(active<floor || fitsOne)return {active,waiting,limit,max,reason,allowLaunch:true,holdReason:null}
  return {active,waiting,limit,max,reason,allowLaunch:false,holdReason:'mac-busy'}
}

export function conversationWaitText(
  decision:Pick<ConversationRoomDecision,'active'|'max'|'reason'|'holdReason'>,
  english:boolean
):{notice:string;note:string} {
  const why=decision.holdReason ?? (decision.reason==='mac-busy'?'mac-busy':'max')
  if(why==='mac-busy') {
    return english
      ? {
          notice:'waiting for a slot (this Mac is busy). It will start by itself.',
          note:'Waiting because this Mac is busy. Apex starts this mission by itself when room opens up: do not retry or replace it. Call again with the same arguments and cancel:true to withdraw it.'
        }
      : {
          notice:'en attente d’une place (ce Mac est occupé). Elle démarrera toute seule.',
          note:'En attente : ce Mac est occupé. Apex démarre cette mission tout seul dès qu’une place se libère : ne relance pas et ne crée pas de doublon. Rappelle avec les mêmes arguments et cancel:true pour l’annuler.'
        }
  }
  if(why==='pacing') {
    return english
      ? {
          notice:'waiting for a slot (this Mac is busy: one launch every 5 s). It will start by itself.',
          note:'Waiting because this Mac is busy (one launch every 5 s). Apex starts this mission by itself when room opens up: do not retry or replace it. Call again with the same arguments and cancel:true to withdraw it.'
        }
      : {
          notice:'en attente d’une place (ce Mac est occupé : un lancement toutes les 5 s). Elle démarrera toute seule.',
          note:'En attente : ce Mac est occupé (un lancement toutes les 5 s). Apex démarre cette mission tout seul dès qu’une place se libère : ne relance pas et ne crée pas de doublon. Rappelle avec les mêmes arguments et cancel:true pour l’annuler.'
        }
  }
  const count=Math.max(decision.active,decision.max)
  return english
    ? {
        notice:`waiting for a slot (${count} conversations already active). It will start by itself.`,
        note:`Waiting: ${count} conversations already active. Apex starts this mission by itself when one frees up: do not retry or replace it. Call again with the same arguments and cancel:true to withdraw it.`
      }
    : {
        notice:`en attente d’une place (${count} conversations déjà actives). Elle démarrera toute seule.`,
        note:`En attente : ${count} conversations déjà actives. Apex démarre cette mission tout seul dès qu’une place se libère : ne relance pas et ne crée pas de doublon. Rappelle avec les mêmes arguments et cancel:true pour l’annuler.`
      }
}
