import type {BackgroundWorkState,SessionStatus,SessionSummary} from './types'

type ActivityKind='starting'|'running'|'waiting'|'background'|'queued'|'switching'|'limited'|'unconfirmed'|'error'|'external'|'idle'
export interface ConversationActivity {kind:ActivityKind;running:boolean;attention:boolean;canStopForeground:boolean;canStopLocal:boolean;background:number;queued:number;unconfirmed:number;lastSignalAt?:number}
export const ACTIVITY_LABELS:Record<ActivityKind,[string,string]>={starting:['Démarrage','Starting'],running:['Réponse en cours','Responding'],waiting:['Action requise','Action needed'],background:['En arrière-plan','In background'],queued:['Messages en attente','Messages queued'],switching:['Changement de moteur','Switching engine'],limited:['Limite du compte','Account limit'],unconfirmed:['État à vérifier','Status unconfirmed'],error:['Erreur à vérifier','Error to review'],external:['Ouverte ailleurs','Open elsewhere'],idle:['Au repos','Idle']}

/** One interpretation for navigation, activity overview and conversation status. Never infers cloud execution. */
export function conversationActivity(summary:SessionSummary,options:{status?:SessionStatus;background?:BackgroundWorkState;error?:boolean}={}):ConversationActivity {
  const status=options.status ?? summary.status,bg=options.background ?? summary.background
  const background=bg && !bg.unconfirmed?bg.count:0,queued=summary.pendingMessages?.queued ?? 0
  const unconfirmed=(summary.pendingMessages?.unconfirmed ?? 0)+(bg?.unconfirmed?bg.count:0)
  const kind:ActivityKind=status==='waiting'?'waiting':summary.transition==='switching'?'switching':status==='starting'?'starting':status==='running'?'running':summary.limit?'limited':unconfirmed>0?'unconfirmed':status==='error' || options.error?'error':background>0?'background':queued>0?'queued':summary.heldElsewhere?'external':'idle'
  const canStopForeground=['starting','running','waiting'].includes(status)
  // Apex's own background/queued work, distinct from the response Stop. Another app holding the
  // native session does not own these tasks; an engine handover owns its own transition.
  const canStopLocal=summary.transition!=='switching' && (background>0 || queued>0)
  return {kind,running:['starting','running'].includes(status) || summary.transition==='switching' || background>0,attention:status==='waiting' || !!summary.limit || unconfirmed>0 || status==='error' || options.error===true,canStopForeground,canStopLocal,background,queued,unconfirmed,lastSignalAt:Math.max(summary.lastSignalAt ?? 0,bg?.lastSignalAt ?? 0) || undefined}
}
/** Activity keeps a conversation listed for an hour after its work ends, so a turn that just finished stays easy to find. */
export const RECENTLY_FINISHED_MS=60*60_000
export function recentlyFinished(summary:Pick<SessionSummary,'lastActivityAt'|'hasTranscript'>,activity:ConversationActivity,now:number):boolean {
  // A clock read before the turn ended can be slightly older than lastActivityAt: still recent.
  return activity.kind==='idle' && !activity.attention && summary.hasTranscript!==false && summary.lastActivityAt>0 && now-summary.lastActivityAt<RECENTLY_FINISHED_MS
}
export function activityCounts(activities:ConversationActivity[]):{running:number;waiting:number;review:number} {
  return {running:activities.filter(activity=>activity.running).length,waiting:activities.filter(activity=>activity.queued>0 || ['waiting','limited'].includes(activity.kind)).length,review:activities.filter(activity=>(activity.attention && !['waiting','limited'].includes(activity.kind)) || activity.kind==='external').length}
}
