import type {PullRequestRef,PullRequestState} from './pullRequests'
import type {PlanStep} from './progress'
import type {ConversationActivity} from './activity'

export interface ShipState {
  /** Highest round number recorded by round, report or ledger evidence. */
  round:number
  running:boolean
  /** A round file whose report never arrived and is too old to still be running. */
  interrupted:boolean
  /** Round files from the earlier protocol, which wrote no report or ledger line: the verdict cannot be read. */
  legacy:boolean
  /** grade.md lists Blocking items: the protocol says the branch is not ready. */
  blocking:boolean
  verdict?:'vide'|'non-vide'
  important?:number
  gates?:'pass'|'fail'
  /** Risk grade published by the latest ledger line, or the final grade.md. */
  grade?:'A'|'B'|'C'
  /** grade.md written after the latest report: the protocol's "ready for dev" step ran. */
  final:boolean
  /** Six rounds and the last one still not empty: the protocol asks the user to decide. */
  stopped:boolean
  /** The branch has commits newer than the last round report. */
  commitsAfter:boolean
  /** Local files under the run's shots/ folder, not evidence of the user's approval. */
  captures?:{count:number;at:number;stale:boolean}
  at?:number
}
export interface MemberPullRequest {
  number:number;url:string;state:'open'|'draft'|'merged'|'closed';base:string
  checks:'SUCCESS'|'FAILURE'|'PENDING'|'UNKNOWN';review:string;mergeState:string;mergedAt?:number
  /** The local worktree head differs from the PR head: commits not yet pushed, or an older checkout. */
  localDiffers:boolean
}
export type GroupPullRequest = PullRequestRef & {state?:PullRequestState;base?:string;stale?:boolean}
export interface GroupMemberEvidence {
  latestReply?:string
  pullRequests?:GroupPullRequest[]
  plan?:PlanStep[]
  id:string;branch?:string;changed?:number;pr?:MemberPullRequest;prUnavailable?:boolean
  ship?:ShipState;shipRequested?:boolean;gitUnavailable?:boolean
}
/** Warnings travel as [French, English] pairs so the card follows the interface language. */
export interface GroupStatusSnapshot {pullRequests?:GroupPullRequest[];organizerId:string;checkedAt:number;members:GroupMemberEvidence[];truncated:boolean;warnings:[string,string][]}

export const WORK_STEPS=['started','work','ship','validate','dev'] as const
type WorkStep=typeof WORK_STEPS[number]
type StepState='done'|'current'|'blocked'|'pending'
type MemberTone='attention'|'ready'|'active'|'done'|'idle'
export interface MemberState {tone:MemberTone;label:[string,string];detail?:[string,string];needsYou:boolean;steps:Record<WorkStep,StepState>;rank:number}

const DEV=new Set(['dev','develop'])
/**
 * One conservative reading per grouped conversation. Live engine activity comes from the renderer; Git,
 * PR and SHIP evidence come from the main process. Missing evidence is never turned into a success.
 */
export function memberState(activity:ConversationActivity,evidence:GroupMemberEvidence|undefined,context:{unread?:boolean;started?:boolean}={}):MemberState {
  const pr=evidence?.pr,ship=evidence?.ship,running=activity.running
  const steps:Record<WorkStep,StepState>={started:'pending',work:'pending',ship:'pending',validate:'pending',dev:'pending'}
  const started=!!context.started || running || !!pr || !!ship || activity.kind!=='idle'
  if(started)steps.started='done'
  if(running && !ship)steps.work='current'
  else if(ship || pr)steps.work='done'
  if(ship) {
    steps.ship=ship.running || (running && ship.verdict!=='vide')?'current':ship.stopped || ship.interrupted || ship.blocking?'blocked':ship.verdict==='vide'?'done':'current'
  } else if(evidence?.shipRequested && running)steps.ship='current'
  // Blockers first, then work awaiting the user's review, then live work; merged work sinks to the bottom.
  const result=(tone:MemberTone,label:[string,string],detail?:[string,string],needsYou=false):MemberState=>({tone,label,detail,needsYou,steps,rank:needsYou?(tone==='ready'?1:0):tone==='active'?2:tone==='done'?4:3})
  const round=(fr:string,en:string):[string,string]=>[`${fr}${ship?` · round ${ship.round}`:''}`,`${en}${ship?` · round ${ship.round}`:''}`]
  const grade=ship?.grade?[` · risque ${ship.grade}`,` · risk ${ship.grade}`]:['','']

  if(activity.kind==='waiting'){
    const step=WORK_STEPS.find(step=>steps[step]==='current') ?? 'work'
    steps[step]='blocked'
    return result('attention',['Attend ta réponse','Waiting for your answer'],['Question ou autorisation en attente','Question or approval pending'],true)
  }
  if(pr?.state==='merged') {
    for(const step of WORK_STEPS)steps[step]='done'
    if(!ship)steps.ship='pending'
    return DEV.has(pr.base)?result('done',['Mergé sur dev','Merged into dev'],[`PR #${pr.number}`,`PR #${pr.number}`]):result('done',[`Mergée dans ${pr.base}`,`Merged into ${pr.base}`],[`PR #${pr.number}`,`PR #${pr.number}`])
  }
  if(pr?.state==='closed')return result('idle',['PR fermée sans merge','PR closed without merging'],[`PR #${pr.number}`,`PR #${pr.number}`])
  const block=(step:WorkStep)=>{steps[step]='blocked'}
  const currentStep=():WorkStep=>WORK_STEPS.find(step=>steps[step]==='current') ?? (steps.work==='done'?(steps.ship==='done'?'validate':'ship'):'work')
  if(activity.kind==='limited'){block(currentStep());return result('attention',['Compte à sa limite','Account limit reached'],undefined,true)}
  if(activity.kind==='error'){block(currentStep());return result('attention',['Erreur à vérifier','Error to review'],undefined,true)}
  if(activity.kind==='unconfirmed'){block(currentStep());return result('attention',['État à vérifier','Status to verify'],['Envoi ou suivi non confirmé','Unconfirmed send or tracking'],true)}
  if(ship?.stopped && !running)return result('attention',['SHIP arrêté après 6 rounds','SHIP stopped after 6 rounds'],['Ta décision est requise','Your decision is needed'],true)
  if(pr && !running) {
    const why:[string,string]|undefined=pr.checks==='FAILURE'?['Checks rouges sur la PR','PR checks failing']:pr.mergeState==='DIRTY'?['Conflit avec la base','Conflicts with the base branch']:pr.review==='CHANGES_REQUESTED'?['Changements demandés','Changes requested']:undefined
    if(why){block(steps.ship==='done'?'validate':currentStep());return result('attention',why,[`PR #${pr.number}`,`PR #${pr.number}`],true)}
  }
  if(running) {
    if(ship?.running)return result('active',['SHIP en cours','SHIP running'],round('Vérifs dans le cloud','Cloud checks'))
    if(ship?.verdict==='non-vide')return result('active',['Corrige les retours SHIP','Fixing SHIP findings'],[`${ship.important ?? '?'} point(s) important(s) · round ${ship.round}`,`${ship.important ?? '?'} important finding(s) · round ${ship.round}`])
    if(ship?.verdict==='vide'){steps.validate='current';return result('active',['Finalise après SHIP','Finishing after SHIP'],round('Dernier round vide','Last round empty'))}
    if(evidence?.shipRequested)return result('active',['Prépare SHIP','Preparing SHIP'])
    return result('active',['Travail en cours','Working'],activity.background?[`${activity.background} tâche(s) en arrière-plan`,`${activity.background} background task(s)`]:undefined)
  }
  if(ship?.interrupted)return result('attention',['Round SHIP sans rapport','SHIP round without report'],[`Round ${ship.round} lancé, rapport absent`,`Round ${ship.round} launched, no report`],true)
  if(ship?.verdict==='vide' && ship.final && ship.blocking)return result('attention',['Note de risque bloquante','Risk grade blocks the branch'],[`grade.md liste des points bloquants${grade[0]}`,`grade.md lists blocking items${grade[1]}`],true)
  if(ship?.verdict==='vide') {
    steps.validate='current'
    if(ship.commitsAfter || pr?.localDiffers || evidence?.changed)return result('attention',['Revue à actualiser','Review needs updating'],round('Modifications locales ou postérieures à la revue','Local or post-review changes'),true)
    return result('ready',['À valider par toi','Ready for your review'],[`SHIP vert, round ${ship.round}${grade[0]}`,`SHIP passed, round ${ship.round}${grade[1]}`],true)
  }
  if(ship?.verdict==='non-vide')return result('attention',['SHIP : points ouverts','SHIP: open findings'],[`Le fil s’est arrêté après le round ${ship.round}`,`The conversation stopped after round ${ship.round}`],true)
  if(context.unread)return result('attention',['Compte rendu à lire','Report to read'],undefined,true)
  if(activity.kind==='queued')return result('active',['Message en attente du moteur','Message waiting for the engine'])
  if(activity.kind==='external')return result('idle',['Ouverte ailleurs','Open elsewhere'])
  if(ship?.legacy)return result('idle',['SHIP lancé, verdict illisible','SHIP run, verdict unreadable'],[`Ancien format, round ${ship.round}`,`Earlier format, round ${ship.round}`])
  if(pr)return result('idle',[pr.state==='draft'?'PR brouillon, SHIP non lancé':'PR ouverte, SHIP non lancé',pr.state==='draft'?'Draft PR, SHIP not run':'PR open, SHIP not run'],pr.localDiffers?['Commits locaux non poussés','Local commits not pushed']:[`PR #${pr.number}`,`PR #${pr.number}`])
  if(!started)return result('idle',['Pas encore démarré','Not started'])
  if(evidence?.changed)return result('idle',['Travail local en pause','Local work paused'],[`${evidence.changed} fichier(s) modifié(s)`,`${evidence.changed} changed file(s)`])
  return result('idle',['Au repos','Idle'])
}
export function groupSummary(states:readonly MemberState[]):{needsYou:number;active:number;ready:number;merged:number} {
  return {needsYou:states.filter(state=>state.needsYou && state.tone!=='ready').length,ready:states.filter(state=>state.tone==='ready').length,active:states.filter(state=>state.tone==='active').length,merged:states.filter(state=>state.tone==='done').length}
}
