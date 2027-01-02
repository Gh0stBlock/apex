import type {Provider} from './types'

export type RecoveryStatus = 'pending' | 'resuming' | 'confirming' | 'uncertain' | 'blocked'
export const RECOVERY_REASON_CODES = [
  'closed_preparing',
  'unconfirmed_before_quit',
  'google_unconfirmed',
  'google_disconnected',
  'missing_session',
  'missing_google_session',
  'route_changed',
  'account_signed_out',
  'account_limited',
  'held_elsewhere',
  'archived',
  'already_active',
  'send_unconfirmed',
  'save_failed'
] as const
export type RecoveryReasonCode = (typeof RECOVERY_REASON_CODES)[number]
export type RecoveryDismissScope = 'all' | 'stale' | 'blocked'

export const RECOVERY_STALE_MS = 24 * 3600_000
/** Conversations an update interrupted resume by themselves if Apex restarts on that version within this window. */
export const RECOVERY_AFTER_UPDATE_MS = 30 * 60_000
export interface RecoveryAfterUpdate {version:string; ids:string[]; at:number}
export function recoveryAfterUpdate(value:unknown):RecoveryAfterUpdate | undefined {
  const marker=value as RecoveryAfterUpdate
  if(!marker || typeof marker!=='object' || typeof marker.version!=='string' || marker.version.length>64 || !Number.isFinite(marker.at) || !Array.isArray(marker.ids)) return undefined
  const ids=marker.ids.filter(id=>typeof id==='string' && id.length>0 && id.length<=256).slice(0,512)
  return ids.length?{version:marker.version,ids,at:marker.at}:undefined
}
export const RECOVERY_EXPIRE_MS = 7 * 86_400_000

export const RECOVERY_REASON_LABELS: Record<RecoveryReasonCode, [string, string]> = {
  closed_preparing: ['Apex a fermé pendant le démarrage de Google. Vérifie le dernier message du fil.', 'Apex closed while Google was starting. Check the latest message in the thread.'],
  unconfirmed_before_quit: ['Reprise non confirmée avant la fermeture. Vérifie le fil.', 'Resume was not confirmed before closing. Check the thread.'],
  google_unconfirmed: ['Google n’a pas confirmé la reprise. Vérifie le dernier message dans le fil.', 'Google did not confirm the resume. Check the latest message in the thread.'],
  google_disconnected: ['La connexion Google a été interrompue.', 'The Google connection was interrupted.'],
  missing_session: ['Conversation introuvable ou supprimée.', 'Conversation not found or deleted.'],
  missing_google_session: ['La session Google d’origine est introuvable.', 'The original Google session could not be found.'],
  route_changed: ['Le compte ou le moteur a changé. Ouvre le fil pour continuer.', 'Account or engine changed. Open the thread to continue.'],
  account_signed_out: ['Reconnecte le compte de cette conversation.', 'Sign back in to this conversation’s account.'],
  account_limited: ['Le compte a atteint sa limite d’utilisation.', 'This account has reached its usage limit.'],
  held_elsewhere: ['Cette conversation est ouverte dans une autre app.', 'This conversation is open in another app.'],
  archived: ['Cette conversation est archivée.', 'This conversation is archived.'],
  already_active: ['Cette conversation est déjà active ou attend une réponse.', 'This conversation is already active or awaiting a response.'],
  send_unconfirmed: ['Reprise non confirmée. Vérifie le fil avant de continuer.', 'Resume unconfirmed. Check the thread before continuing.'],
  save_failed: ['Impossible d’enregistrer la reprise. Aucun message envoyé.', 'Could not save the resume marker. No message was sent.']
}

export interface RecoveryContext {id:string; title:string; accountId:string | null; provider:Provider; nativeId?:string; preparing?:boolean; archived?:boolean}
export type GoogleResumeReceipt = 'submitted' | 'started' | 'uncertain'
export interface RecoveryRecord extends RecoveryContext {phase:'working' | 'pending' | 'resuming' | 'submitted' | 'uncertain'; at:number; error?:string; reasonCode?:RecoveryReasonCode; receiptId?:string}
export interface InterruptedConversation {
  id:string
  title:string
  provider:Provider
  accountId:string | null
  at:number
  status:RecoveryStatus
  stale:boolean
  reasonCode?:RecoveryReasonCode
  errorDetail?:string
  uncertain:boolean
  confirming?:boolean
  error?:string
}
export interface RecoveryBatchProgress {total:number; done:number; activeIds:string[]}
export interface RecoveryView {conversations:InterruptedConversation[]; resuming:boolean; batchProgress?:RecoveryBatchProgress}
export interface RecoveryResult {started:number; failed:number; uncertain:number; awaiting?:number; cancelled?:number}

export const RESUME_INTERRUPTED_PROMPT = 'Continue the unfinished task in this conversation from its latest interruption, using this conversation history. First check the current state of any commands, files, remote jobs and external actions already started. Reuse their existing results or identifiers; do not repeat completed actions. Ask for any missing user answer or authorization instead of inventing one. Continue only the work that remains.'

const REASON_SET = new Set<string>(RECOVERY_REASON_CODES)
export function isRecoveryReasonCode(value:unknown):value is RecoveryReasonCode {
  return typeof value==='string' && REASON_SET.has(value)
}

export function recoveryRecords(value:unknown):Record<string,RecoveryRecord> {
  if(!value || typeof value!=='object' || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).slice(-512).flatMap(([id,entry])=>{
    const record=entry as RecoveryRecord
    if(!record || record.id!==id || !id || id.length>256 || typeof record.title!=='string' || record.title.length>300 || (record.accountId!==null && typeof record.accountId!=='string') || !['claude','codex','abliteration','experiential','antigravity','grok','grok-api'].includes(record.provider) || !['working','pending','resuming','submitted','uncertain'].includes(record.phase) || !Number.isFinite(record.at)) return []
    return [[id,{id,title:record.title,accountId:record.accountId,provider:record.provider,phase:record.phase,at:record.at,...(record.preparing===true?{preparing:true}:{}),...(typeof record.nativeId==='string'?{nativeId:record.nativeId}:{}),...(typeof record.receiptId==='string' && record.receiptId.length<=128?{receiptId:record.receiptId}:{}),...(isRecoveryReasonCode(record.reasonCode)?{reasonCode:record.reasonCode}:{}),...(typeof record.error==='string'?{error:record.error.slice(0,300)}:{})}]]
  }))
}
