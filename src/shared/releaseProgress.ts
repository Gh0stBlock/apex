import type {ConversationActivity} from './activity'
import type {ConversationTurn} from './process'
import {workProgress,type PlanStep} from './progress'
import {UPDATE_PHASES,UPDATE_PHASE_LABELS,type UpdateView} from './updates'

export const RELEASE_PROGRESS_INSTRUCTIONS=`
Release progress in Apex: for app upgrades or deployments, maintain a native structured plan (TodoWrite, update_plan, or native tasks) with the actual applicable phases, such as preparation, checks, build, packaging/publishing, deployment and verification. Update the plan when an actual phase starts or finishes; the conversation footer uses these reports. Keep checks or a deployment in progress while waiting, and state any blocker. Do not invent percentages or durations. Only mark a deployment/verification step completed after the relevant result, not just because a merge or command was submitted. A plan never grants commit, push, merge or installation permission.
`
type ReleaseKind='upgrade'|'deployment'
type ReleaseState='running'|'waiting'|'error'|'paused'|'completed'
export interface ReleaseProgressView {kind:ReleaseKind;source:'plan'|'updater';state:ReleaseState;steps:PlanStep[];completed:number;total:number;current?:string;version?:string;error?:string}
const normalize=(value:string)=>value.normalize('NFD').replace(/\p{Diacritic}/gu,'').toLowerCase()
function releaseKind(turn:ConversationTurn,labels:string):ReleaseKind|undefined {
  const prompt=normalize(turn.user?.kind==='user'?turn.user.text:'')
  const commands=turn.process.flatMap(item=>item.kind==='tool' && item.name==='Bash' && item.input && typeof item.input==='object' && typeof (item.input as {command?:unknown}).command==='string'?[(item.input as {command:string}).command]:[]).join('\n')
  if(/\bprepare:update\b|(?:^|[\s/])(?:apply-update|install-app)\.sh\b/.test(commands))return 'upgrade'
  if(/\b(?:vercel|netlify)\s+(?:deploy|--prod)|\bgh\s+(?:workflow\s+run|run\s+watch)\b/.test(commands))return 'deployment'
  const text=`${prompt}\n${normalize(labels)}`
  if(/\bupgrades?\b|\bupdate\s+(?:l['’ ]?app|apex|the app|app)\b|\b(?:mise|mettre|mets|met)\s+a\s+jour\b/.test(text))return 'upgrade'
  if(/\bdeploy(?:ment|ments|ing|er|e|ez|ons)?\b|\bdeploi(?:e|ement|ements|er)\b|\b(?:mise|mises|mettre|mets|passe|passer)\s+(?:en\s+)?prod(?:uction)?\b|\bpromot(?:e|ion)\s+(?:to\s+)?(?:staging|production)\b/.test(text))return 'deployment'
  return undefined
}

/** Step counts are reported units of work, never elapsed-time percentages or proof of live production. */
export function releaseProgress(turn:ConversationTurn|undefined,activity:ConversationActivity):ReleaseProgressView|undefined {
  if(!turn || (turn.user?.kind==='user' && ['queued','unconfirmed'].includes(turn.user.delivery ?? '')))return undefined
  const progress=workProgress(turn.process),kind=releaseKind(turn,progress?.steps.map(step=>step.label).join('\n') ?? '')
  if(!kind)return undefined
  // Idle historical questions with no structured plan should not leave a phantom release bar.
  if(!progress && !activity.running && !activity.attention)return undefined
  const complete=!!progress && progress.completed===progress.total
  const state:ReleaseState=activity.kind==='error' || activity.kind==='unconfirmed'?'error':activity.kind==='waiting' || activity.kind==='limited'?'waiting':complete?'completed':activity.running?'running':'paused'
  return {kind,source:'plan',state,steps:progress?.steps ?? [],completed:progress?.completed ?? 0,total:progress?.total ?? 0,current:progress?.current ?? progress?.steps.find(step=>step.status==='pending')?.label}
}

/** Native verification phases take precedence while the global Update button is being applied. */
export function updaterProgress(updates:UpdateView|undefined,language:'fr'|'en'):ReleaseProgressView|undefined {
  if(!updates?.phase || (!updates.installing && !updates.error))return undefined
  const index=UPDATE_PHASES.indexOf(updates.phase)
  if(index<0)return undefined
  return {kind:'upgrade',source:'updater',state:updates.error?'error':updates.phase==='consent'?'waiting':'running',version:updates.availableVersion,error:updates.error,
    completed:index,total:UPDATE_PHASES.length,current:UPDATE_PHASE_LABELS[updates.phase][language==='en'?1:0],
    steps:UPDATE_PHASES.map((phase,at)=>({label:UPDATE_PHASE_LABELS[phase][language==='en'?1:0],status:at<index?'completed':at===index?'in_progress':'pending'}))}
}
