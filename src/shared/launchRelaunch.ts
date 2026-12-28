import {RECOVERY_REASON_LABELS,isRecoveryReasonCode,type RecoveryReasonCode} from './recovery'

/** Conversations Apex restarts by itself on each app launch, at most. */
export const MAX_LAUNCH_RELAUNCH = 20
export const MAX_LAUNCH_RELAUNCH_PROMPT = 4000
/** A conversation already sent a launch prompt this recently is not sent another one (restart loops). */
export const LAUNCH_RELAUNCH_COOLDOWN_MS = 2 * 60_000
/** Delay after launch before the first send, then between conversations. */
export const LAUNCH_RELAUNCH_DELAY_MS = 4000
export const LAUNCH_RELAUNCH_STAGGER_MS = 1500

export const LAUNCH_RELAUNCH_PROMPT = 'Apex vient d’être rouvert. Reprends la tâche permanente de cette conversation là où elle en était : vérifie d’abord l’état actuel des commandes, fichiers et tâches distantes déjà lancés, sans refaire ce qui est terminé, puis continue. S’il ne reste rien à faire, réponds en une ligne et arrête-toi.\n\nApex was just reopened. Resume this conversation’s standing task where it left off: first check the current state of any commands, files and remote jobs already started, without repeating completed work, then continue. If nothing is left to do, reply in one line and stop.'

/** First line of a custom prompt. The thread recognises exactly this. */
export const LAUNCH_HEADER = '[Apex relaunch: sent automatically when Apex opened]\n'
/** The prompt as it is sent. One the user or an agent wrote says where it comes from, so it never passes for a new message. */
export function launchPrompt(custom:string | undefined):string {
  return custom ? LAUNCH_HEADER + custom : LAUNCH_RELAUNCH_PROMPT
}

/** Per conversation: present means relaunched on each Apex launch. `rank`: permission rank of who set it (absent in older saves). */
export interface LaunchRelaunchConfig {prompt?:string; addedAt:number; rank?:number}

export const LAUNCH_RELAUNCH_CODES = ['recovery_active','closed_during_send','sent_recently','api_billed','permissions_widened','save_failed'] as const
export type LaunchRelaunchCode = RecoveryReasonCode | (typeof LAUNCH_RELAUNCH_CODES)[number]
const OWN_CODES = new Set<string>(LAUNCH_RELAUNCH_CODES)
export function isLaunchRelaunchCode(value:unknown):value is LaunchRelaunchCode {
  return isRecoveryReasonCode(value) || (typeof value==='string' && OWN_CODES.has(value))
}

export const LAUNCH_RELAUNCH_LABELS: Record<(typeof LAUNCH_RELAUNCH_CODES)[number], [string, string]> = {
  recovery_active: ['Une reprise après interruption est déjà en cours ou à vérifier dans ce fil.', 'An interrupted-work resume is already running or needs checking in this thread.'],
  closed_during_send: ['Apex s’est fermé pendant la relance précédente. Vérifie le fil : aucune relance automatique cette fois.', 'Apex closed during the previous relaunch. Check the thread: no automatic relaunch this time.'],
  sent_recently: ['Relancée il y a moins de 2 minutes : pas de nouvelle relance.', 'Relaunched less than 2 minutes ago: not relaunched again.'],
  api_billed: ['Compte facturé à l’usage : Apex ne relance pas automatiquement.', 'API-billed account: Apex does not relaunch it automatically.'],
  permissions_widened: ['Les permissions de la conversation ont été élargies depuis. Pour confirmer, redonne la consigne de relance, ou désactive puis réactive la relance (elle reprend alors la consigne par défaut).', 'The conversation was given wider permissions since. To confirm, give the relaunch prompt again, or switch relaunch off and on (it then uses the default prompt).'],
  save_failed: ['Impossible d’enregistrer la relance. Aucun message envoyé.', 'Could not save the relaunch marker. No message was sent.']
}
export function launchRelaunchLabel(code:LaunchRelaunchCode, english:boolean):string {
  const pair = isRecoveryReasonCode(code) ? RECOVERY_REASON_LABELS[code] : LAUNCH_RELAUNCH_LABELS[code as (typeof LAUNCH_RELAUNCH_CODES)[number]]
  return pair[english ? 1 : 0]
}

/**
 * Latest launch outcome per conversation. `sending` is written and flushed before the send: found at the next launch,
 * it means Apex closed mid-send, so that launch skips the conversation instead of sending again blindly.
 */
export interface LaunchRelaunchOutcome {launchId:string; phase:'sending' | 'sent' | 'resumed' | 'skipped' | 'uncertain'; at:number; reason?:LaunchRelaunchCode; detail?:string}
const PHASES = ['sending','sent','resumed','skipped','uncertain']

export function savedLaunchRelaunchConfig(value:unknown):LaunchRelaunchConfig | undefined {
  if(!value || typeof value!=='object') return undefined
  const raw = value as {prompt?:unknown; addedAt?:unknown; rank?:unknown}
  if(!Number.isFinite(raw.addedAt) || (raw.addedAt as number)<=0) return undefined
  const prompt = typeof raw.prompt==='string' ? raw.prompt.trim().slice(0, MAX_LAUNCH_RELAUNCH_PROMPT) : ''
  return {addedAt:raw.addedAt as number, ...(prompt ? {prompt} : {}), ...(Number.isInteger(raw.rank) ? {rank:raw.rank as number} : {})}
}

export function savedLaunchRelaunchOutcomes(value:unknown):Record<string, LaunchRelaunchOutcome> {
  const rows:Record<string, LaunchRelaunchOutcome> = {}
  if(!value || typeof value!=='object' || Array.isArray(value)) return rows
  for(const [id, raw] of Object.entries(value as Record<string, Partial<LaunchRelaunchOutcome>>)) {
    if(!id || id.length>256 || !raw || typeof raw.launchId!=='string' || !raw.launchId || raw.launchId.length>64 || !PHASES.includes(raw.phase as string) || !Number.isFinite(raw.at)) continue
    rows[id] = {launchId:raw.launchId, phase:raw.phase!, at:raw.at!, ...(isLaunchRelaunchCode(raw.reason) ? {reason:raw.reason} : {}), ...(typeof raw.detail==='string' && raw.detail ? {detail:raw.detail.slice(0, 300)} : {})}
  }
  return rows
}
