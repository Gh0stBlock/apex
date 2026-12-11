export const DELIVERY_STAGES=['local','pr','validated','dev','staging','production'] as const
export type DeliveryStage=typeof DELIVERY_STAGES[number]
export type DeliveryProof='confirmed'|'pending'|'blocked'|'unknown'|'na'
export interface DeliveryRepository {id:string;name:string;roots:string[]}
export interface DeliveryHistory {sha:string;commits:string[];complete:boolean}
export interface DeliveryBranch extends DeliveryHistory {name:string}
export interface DeliveryDeployment {sha:string;state:string;url?:string;at:number;environment:string}
export interface DeliveryEnvironment {branch?:string;head?:string;latest?:DeliveryDeployment;active?:DeliveryDeployment;history?:DeliveryHistory;unavailable?:boolean}
export interface AutofixNote {grade?:'A'|'B'|'C';binding:'matched'|'older'|'unverified'|'conflict';source:'body'|'label'}
export interface DeliveryPullRequest {
  number:number;title:string;url:string;branch:string;head:string;base:string;merged:boolean;mergeSha?:string
  draft:boolean;author:string;assignees:string[];updatedAt:number;mergedAt?:number
  checks:'SUCCESS'|'FAILURE'|'PENDING'|'UNKNOWN';checkHead?:string;review:string;mergeState:string;autofix?:AutofixNote
}
export interface DeliveryLocal {path:string;branch:string;head:string;changed:number;untracked:number;ahead?:number;at:number;unavailable?:boolean}
export interface DeliveryItem {
  id:string;title:string;branch:string;stage:DeliveryStage;proofs:Record<DeliveryStage,DeliveryProof>
  mine:boolean;mineReasons:('author'|'assigned'|'conversation'|'local')[];author:string;assignees:string[]
  updatedAt:number;number?:number;url?:string;draft?:boolean;merged?:boolean;checks?:DeliveryPullRequest['checks']
  blocked?:boolean;autofix?:AutofixNote;local?:DeliveryLocal;conversationId?:string
}
export interface DeliveryRemote {
  viewer:string;prs:DeliveryPullRequest[];branches:{dev?:DeliveryBranch;staging?:DeliveryBranch;production?:DeliveryBranch}
  environments:{staging:DeliveryEnvironment;production:DeliveryEnvironment};partial:boolean;unavailable?:boolean
  publishedHeads?:string[];publishedBranches?:string[];headsComplete?:boolean
}
export interface DeliverySnapshot {
  repository:DeliveryRepository;viewer?:string;checkedAt:number;remoteCheckedAt?:number;stale:boolean;partial:boolean
  warnings:string[];items:DeliveryItem[];environments:DeliveryRemote['environments'];remoteUnavailable:boolean
}
export const deliverySha=(value:unknown):value is string=>typeof value==='string' && /^[a-f\d]{40,64}$/i.test(value)
export function deliveryRepository(value:string):string|undefined {
  const match=/^(?:git@github\.com:|https:\/\/(?:[^/@\s]+@)?github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(value.trim())
  return match && !match[1].split('/').some(part=>part==='.' || part==='..')?match[1]:undefined
}
export function deliveryContains(history:DeliveryHistory|undefined,sha:string|undefined):DeliveryProof {
  if(!history || !sha)return 'unknown'
  return history.sha===sha || history.commits.includes(sha)?'confirmed':history.complete?'pending':'unknown'
}
export function shouldShowAutofix(enabled:boolean,note:AutofixNote|undefined):note is AutofixNote {
  return enabled && !!note
}
export function autofixNote(body:string,labels:string[],head:string):AutofixNote|undefined {
  const markers=[...body.matchAll(/<!--\s*autofix-grade:\s*([ABC])\s*-->/g)].map(match=>match[1])
  const labelled=labels.flatMap(label=>/^autofix:([ABC])$/i.exec(label)?.[1].toUpperCase() ?? [])
  if(!markers.length && !labelled.length && !labels.some(label=>label.toLowerCase()==='autofix'))return undefined
  const grades=new Set([...markers,...labelled])
  if(grades.size>1)return {binding:'conflict',source:markers.length?'body':'label'}
  const grade=[...grades][0] as AutofixNote['grade'],bound=/<!--\s*autofix-head:\s*([a-f\d]{40,64})\s*-->/i.exec(body)?.[1]
  return {grade,binding:bound?(bound===head?'matched':'older'):'unverified',source:markers.length?'body':'label'}
}
function deployed(environment:DeliveryEnvironment,sha:string|undefined,branch:DeliveryBranch|undefined):DeliveryProof {
  if(environment.active?.state==='success' && deliveryContains(environment.history,sha)==='confirmed')return 'confirmed'
  if(deliveryContains(branch,sha)==='confirmed') {
    if(environment.latest && ['failure','error'].includes(environment.latest.state))return 'blocked'
    return 'pending'
  }
  return branch?'unknown':'na'
}
/** Highest evidenced step, never promotion by date, CI alone, or a merge into the production branch alone. */
export function deliveryPrItem(pr:DeliveryPullRequest,remote:DeliveryRemote,conversationId?:string):DeliveryItem {
  const checks=pr.checkHead===pr.head?pr.checks:'UNKNOWN'
  const blocked=checks==='FAILURE' || pr.review==='CHANGES_REQUESTED' || ['DIRTY','BLOCKED'].includes(pr.mergeState)
  const validated=!pr.draft && pr.review==='APPROVED' && checks==='SUCCESS' && pr.mergeState==='CLEAN'
  const proofs:Record<DeliveryStage,DeliveryProof>={local:'na',pr:'confirmed',validated:validated?'confirmed':blocked?'blocked':'pending',dev:'pending',staging:'pending',production:'pending'}
  const sha=pr.merged?pr.mergeSha:undefined
  proofs.dev=pr.merged && remote.branches.dev?.name===pr.base?'confirmed':deliveryContains(remote.branches.dev,sha)
  if(!remote.branches.dev)proofs.dev='na'
  proofs.staging=deployed(remote.environments.staging,sha,remote.branches.staging)
  proofs.production=deployed(remote.environments.production,sha,remote.branches.production)
  const stage=[...DELIVERY_STAGES].reverse().find(step=>proofs[step]==='confirmed') ?? 'pr'
  const login=remote.viewer.toLowerCase(),mineReasons:DeliveryItem['mineReasons']=[]
  if(login && pr.author.toLowerCase()===login)mineReasons.push('author')
  if(login && pr.assignees.some(assignee=>assignee.toLowerCase()===login))mineReasons.push('assigned')
  if(conversationId)mineReasons.push('conversation')
  return {id:`pr:${pr.number}`,title:pr.title,branch:pr.branch,stage,proofs,mine:!!mineReasons.length,mineReasons,author:pr.author,assignees:pr.assignees,updatedAt:pr.mergedAt ?? pr.updatedAt,number:pr.number,url:pr.url,draft:pr.draft,merged:pr.merged,checks,blocked:!pr.merged && blocked,autofix:pr.autofix,conversationId}
}
export function deliveryLocalItem(local:DeliveryLocal,title?:string,conversationId?:string):DeliveryItem {
  return {id:`local:${local.path}`,title:title || local.branch,branch:local.branch,stage:'local',proofs:{local:local.unavailable?'unknown':'confirmed',pr:'pending',validated:'pending',dev:'pending',staging:'pending',production:'pending'},mine:true,mineReasons:['local'],author:'',assignees:[],updatedAt:local.at,local,conversationId}
}
export function deliveryCounts(items:readonly DeliveryItem[],mine=false):Record<DeliveryStage,number> {
  const counts:Record<DeliveryStage,number>={local:0,pr:0,validated:0,dev:0,staging:0,production:0}
  for(const item of items)if(!mine || item.mine)counts[item.stage]++
  return counts
}
